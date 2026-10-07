import { createHash } from 'node:crypto'
import { readdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { Pool } from 'pg'
import { inTransaction } from './pool.js'

/** A migration file name: four-digit id, underscore, snake_case name, .sql. */
export const MIGRATION_FILE = /^(\d{4})_([a-z0-9_]+)\.sql$/

/** Arbitrary constant key for pg_advisory_lock, so two concurrent `npm run migrate` runs serialize. */
export const MIGRATION_LOCK_KEY = 7_340_001

/** One migration file on disk. */
export interface Migration {
  readonly id: number
  readonly file: string
  readonly sql: string
  /** SHA-256 (hex) over the file's exact bytes; any edit changes it. */
  readonly checksum: string
}

/** What one run did: the files it applied, and how many were already applied. */
export interface MigrationResult {
  readonly applied: readonly string[]
  readonly skipped: number
}

/** Thrown for every refusal; the message always names the offending file or id. */
export class MigrationError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'MigrationError'
  }
}

/**
 * The repo's migrations/ directory. Resolved from this module's own URL, not
 * the cwd: src/db/ and the compiled dist/db/ both sit two levels below the
 * package root, so `npm run migrate` works from any directory.
 */
export function defaultMigrationsDir(): string {
  return fileURLToPath(new URL('../../migrations/', import.meta.url))
}

function pad(id: number): string {
  return String(id).padStart(4, '0')
}

/**
 * Read and validate the migration set without touching a database: every .sql
 * file must match NNNN_name.sql, ids must be unique and contiguous from 0001,
 * so a duplicate or a gap is refused (named) before anything runs.
 */
export async function readMigrationSet(dir: string): Promise<Migration[]> {
  const files = (await readdir(dir)).filter((name) => name.endsWith('.sql')).sort()
  const migrations: Migration[] = []
  const seen = new Map<number, string>()
  for (const file of files) {
    const match = MIGRATION_FILE.exec(file)
    if (match === null || match[1] === undefined) {
      throw new MigrationError(`migration ${file} does not match NNNN_name.sql`)
    }
    const id = Number(match[1])
    if (id === 0) throw new MigrationError(`migration ${file} has id 0000; ids start at 0001`)
    const clash = seen.get(id)
    if (clash !== undefined) {
      throw new MigrationError(`duplicate migration id ${pad(id)}: ${clash} and ${file}`)
    }
    seen.set(id, file)
    const bytes = await readFile(join(dir, file))
    migrations.push({
      id,
      file,
      sql: bytes.toString('utf8'),
      checksum: createHash('sha256').update(bytes).digest('hex'),
    })
  }
  migrations.forEach((migration, index) => {
    const expected = index + 1
    if (migration.id !== expected) {
      throw new MigrationError(
        `migration gap: ${pad(expected)} is missing (next present is ${migration.file})`,
      )
    }
  })
  return migrations
}

interface AppliedRow {
  id: number
  name: string
  checksum: string
}

/**
 * Check every already-applied row against the files on disk. Runs to
 * completion before anything is applied, so a refusal applies nothing.
 */
export function verifyApplied(migrations: readonly Migration[], applied: readonly AppliedRow[]): void {
  const byId = new Map(migrations.map((migration) => [migration.id, migration]))
  for (const row of applied) {
    const migration = byId.get(row.id)
    if (migration === undefined) {
      throw new MigrationError(`applied migration ${row.name} is missing from disk; migrations are forward-only`)
    }
    if (migration.file !== row.name) {
      throw new MigrationError(`applied migration ${row.name} was renamed to ${migration.file}`)
    }
    if (migration.checksum !== row.checksum) {
      throw new MigrationError(`applied migration ${row.name} was edited after it was applied (checksum mismatch)`)
    }
  }
}

/**
 * Apply every pending migration in id order, each in its own transaction with
 * its schema_migrations row, so a failed file leaves no partial DDL behind.
 * The set and every applied checksum are validated first; a refusal applies nothing.
 */
export async function runMigrations(pool: Pool, dir: string = defaultMigrationsDir()): Promise<MigrationResult> {
  const migrations = await readMigrationSet(dir)
  const client = await pool.connect()
  // A session whose unlock failed still holds the lock: destroy it rather than pool it.
  let unlocked = false
  try {
    await client.query('SELECT pg_advisory_lock($1)', [MIGRATION_LOCK_KEY])
    try {
      await client.query(`CREATE TABLE IF NOT EXISTS schema_migrations (
        id integer PRIMARY KEY,
        name text NOT NULL,
        checksum text NOT NULL,
        applied_at timestamptz NOT NULL DEFAULT now()
      )`)
      const { rows } = await client.query<AppliedRow>(
        'SELECT id, name, checksum FROM schema_migrations ORDER BY id',
      )
      verifyApplied(migrations, rows)
      const done = new Set(rows.map((row) => row.id))
      const applied: string[] = []
      for (const migration of migrations) {
        if (done.has(migration.id)) continue
        await inTransaction(client, async (tx) => {
          try {
            await tx.query(migration.sql)
          } catch (err) {
            const reason = err instanceof Error ? err.message : String(err)
            throw new MigrationError(`migration ${migration.file} failed: ${reason}`)
          }
          await tx.query('INSERT INTO schema_migrations (id, name, checksum) VALUES ($1, $2, $3)', [
            migration.id,
            migration.file,
            migration.checksum,
          ])
        })
        applied.push(migration.file)
      }
      return { applied, skipped: migrations.length - applied.length }
    } finally {
      unlocked = await client
        .query('SELECT pg_advisory_unlock($1)', [MIGRATION_LOCK_KEY])
        .then(() => true, () => false)
    }
  } finally {
    client.release(!unlocked)
  }
}

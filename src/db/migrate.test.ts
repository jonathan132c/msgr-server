import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import pg from 'pg'
import type { Pool } from 'pg'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { MigrationError, defaultMigrationsDir, readMigrationSet, runMigrations } from './migrate.js'

const dbUrl = process.env['MSGR_TEST_DATABASE_URL']
const DB_SUITE = 'migrations (database: MSGR_TEST_DATABASE_URL)'

// Loud skip: the default reporter only counts skipped tests, so name the
// suite on stderr too — an unset URL must never read as a green DB run.
if (dbUrl === undefined || dbUrl === '') {
  process.stderr.write(`SKIPPED: ${DB_SUITE} — MSGR_TEST_DATABASE_URL is unset; set it to a scratch database to run it\n`)
}

let dir: string

async function write(files: Record<string, string>): Promise<void> {
  for (const [name, sql] of Object.entries(files)) await writeFile(join(dir, name), sql)
}

async function refusal(promise: Promise<unknown>): Promise<MigrationError> {
  try {
    await promise
  } catch (err) {
    if (err instanceof MigrationError) return err
    throw err
  }
  throw new Error('expected a MigrationError')
}

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'msgr-migrations-'))
})

afterEach(async () => {
  await rm(dir, { recursive: true, force: true })
})

describe('readMigrationSet', () => {
  it('returns the files in id order with a SHA-256 checksum of their bytes', async () => {
    await write({ '0002_second.sql': 'SELECT 2;', '0001_first.sql': 'SELECT 1;' })
    const set = await readMigrationSet(dir)
    expect(set.map((m) => [m.id, m.file])).toEqual([
      [1, '0001_first.sql'],
      [2, '0002_second.sql'],
    ])
    // sha256('SELECT 1;')
    expect(set[0]?.checksum).toBe('17db4fd369edb9244b9f91d9aeed145c3d04ad8ba6e95d06247f07a63527d11a')
  })

  it('changes the checksum when a single byte changes', async () => {
    await write({ '0001_first.sql': 'SELECT 1;' })
    const before = (await readMigrationSet(dir))[0]?.checksum
    await write({ '0001_first.sql': 'SELECT 1; ' })
    expect((await readMigrationSet(dir))[0]?.checksum).not.toBe(before)
  })

  it('refuses a gap, naming the missing id', async () => {
    await write({
      '0001_a.sql': 'SELECT 1;',
      '0002_b.sql': 'SELECT 2;',
      '0003_c.sql': 'SELECT 3;',
      '0005_e.sql': 'SELECT 5;',
    })
    const err = await refusal(readMigrationSet(dir))
    expect(err.message).toContain('gap')
    expect(err.message).toContain('0004')
    expect(err.message).toContain('0005_e.sql')
  })

  it('refuses a set that does not start at 0001', async () => {
    await write({ '0002_b.sql': 'SELECT 2;' })
    expect((await refusal(readMigrationSet(dir))).message).toContain('0001')
  })

  it('refuses a duplicate id, naming both files', async () => {
    await write({ '0001_a.sql': 'SELECT 1;', '0002_b.sql': 'SELECT 2;', '0002_c.sql': 'SELECT 2;' })
    const err = await refusal(readMigrationSet(dir))
    expect(err.message).toContain('duplicate')
    expect(err.message).toContain('0002_b.sql')
    expect(err.message).toContain('0002_c.sql')
  })

  it('refuses a .sql file that does not match NNNN_name.sql', async () => {
    await write({ '0001_a.sql': 'SELECT 1;', '2_b.sql': 'SELECT 2;' })
    expect((await refusal(readMigrationSet(dir))).message).toContain('2_b.sql')
  })

  it('reads the repo migrations/ dir: exactly 0001..0022, resolved independent of cwd', async () => {
    const set = await readMigrationSet(defaultMigrationsDir())
    expect(set.map((m) => m.file)).toEqual([
      '0001_accounts_devices_identity_keys.sql',
      '0002_prekeys.sql',
      '0003_messages.sql',
      '0004_registration_sessions.sql',
      '0005_registration_lock_at.sql',
      '0006_messages_client_timestamp.sql',
      '0007_username_hash_reservations.sql',
      '0008_push_tokens.sql',
      '0009_username_links.sql',
      '0010_link_codes.sql',
      '0011_blocks.sql',
      '0012_profiles.sql',
      '0013_attachments.sql',
      '0014_groups.sql',
      '0015_mailbox_lock_slots.sql',
      '0016_push_tokens_voip.sql',
      '0017_backups.sql',
      '0018_profiles_version.sql',
      '0019_push_alert_capability.sql',
      '0020_conversation_disbands.sql',
      '0021_groups_block_screenshotters.sql',
      '0022_profiles_flags_ciphertext.sql',
    ])
  })
})

// Each DB case works in its own Postgres schema (via search_path) so reruns
// and other test files sharing the scratch database never collide.
function scratchPool(schema: string): Pool {
  return new pg.Pool({ connectionString: dbUrl, options: `-c search_path=${schema}`, max: 2 })
}

async function resetSchema(schema: string): Promise<void> {
  const admin = new pg.Pool({ connectionString: dbUrl, max: 1 })
  try {
    await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`)
    await admin.query(`CREATE SCHEMA ${schema}`)
  } finally {
    await admin.end()
  }
}

describe.skipIf(dbUrl === undefined || dbUrl === '')(DB_SUITE, () => {
  const schema = 'msgr_test_migrate'
  let pool: Pool

  beforeAll(async () => {
    await resetSchema(schema)
    pool = scratchPool(schema)
  })

  afterAll(async () => {
    await pool.end()
  })

  async function appliedRows(): Promise<number> {
    const { rows } = await pool.query<{ n: string }>('SELECT count(*) AS n FROM schema_migrations')
    return Number(rows[0]?.n)
  }

  async function tableExists(name: string): Promise<boolean> {
    const { rows } = await pool.query(
      'SELECT 1 FROM information_schema.tables WHERE table_schema = $1 AND table_name = $2',
      [schema, name],
    )
    return rows.length === 1
  }

  it('applies the twenty-two repo migrations exactly once; the second run applies zero', async () => {
    const first = await runMigrations(pool)
    expect(first).toEqual({
      applied: [
        '0001_accounts_devices_identity_keys.sql',
        '0002_prekeys.sql',
        '0003_messages.sql',
        '0004_registration_sessions.sql',
        '0005_registration_lock_at.sql',
        '0006_messages_client_timestamp.sql',
        '0007_username_hash_reservations.sql',
        '0008_push_tokens.sql',
        '0009_username_links.sql',
        '0010_link_codes.sql',
        '0011_blocks.sql',
        '0012_profiles.sql',
        '0013_attachments.sql',
        '0014_groups.sql',
        '0015_mailbox_lock_slots.sql',
        '0016_push_tokens_voip.sql',
        '0017_backups.sql',
        '0018_profiles_version.sql',
        '0019_push_alert_capability.sql',
        '0020_conversation_disbands.sql',
        '0021_groups_block_screenshotters.sql',
        '0022_profiles_flags_ciphertext.sql',
      ],
      skipped: 0,
    })
    const second = await runMigrations(pool)
    expect(second).toEqual({ applied: [], skipped: 22 })
    expect(await appliedRows()).toBe(22)
    expect(await tableExists('groups')).toBe(true)
    expect(await tableExists('mailbox_lock_slots')).toBe(true)
    expect(await tableExists('backups')).toBe(true)
    expect(await tableExists('profiles')).toBe(true)
    expect(await tableExists('attachments')).toBe(true)
    expect(await tableExists('username_links')).toBe(true)
    expect(await tableExists('blocks')).toBe(true)
    expect(await tableExists('messages')).toBe(true)
    expect(await tableExists('registration_sessions')).toBe(true)
  })

  it('refuses an edited already-applied file by name and applies nothing pending', async () => {
    await resetSchema(schema)
    await write({ '0001_probe_a.sql': 'CREATE TABLE probe_a (id integer);' })
    expect((await runMigrations(pool, dir)).applied).toEqual(['0001_probe_a.sql'])

    await write({
      '0001_probe_a.sql': 'CREATE TABLE probe_a (id bigint);',
      '0002_probe_b.sql': 'CREATE TABLE probe_b (id integer);',
    })
    const err = await refusal(runMigrations(pool, dir))
    expect(err.message).toContain('0001_probe_a.sql')
    expect(await appliedRows()).toBe(1)
    expect(await tableExists('probe_b')).toBe(false)
  })

  it('rolls back a failing migration with its schema_migrations row', async () => {
    await resetSchema(schema)
    await write({
      '0001_ok.sql': 'CREATE TABLE ok (id integer);',
      '0002_bad.sql': 'CREATE TABLE half (id integer); SELECT nope;',
    })
    const err = await refusal(runMigrations(pool, dir))
    expect(err.message).toContain('0002_bad.sql')
    expect(await appliedRows()).toBe(1)
    expect(await tableExists('half')).toBe(false)
  })
})

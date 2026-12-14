import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import pg from 'pg'
import type { Pool } from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { defaultMigrationsDir, readMigrationSet, runMigrations } from './migrate.js'

const dbUrl = process.env['MSGR_TEST_DATABASE_URL']
const DB_SUITE = 'schema columns (database: MSGR_TEST_DATABASE_URL)'

// Loud skip: the default reporter only counts skipped tests, so name the
// suite on stderr too — an unset URL must never read as a green DB run.
if (dbUrl === undefined || dbUrl === '') {
  process.stderr.write(`SKIPPED: ${DB_SUITE} — MSGR_TEST_DATABASE_URL is unset; set it to a scratch database to run it\n`)
}

// A phone number is persisted only as number_hash (HMAC-SHA256, bytea). The
// ticket's schema also carries discoverable_by_number, a boolean flag that
// cannot hold a number; both are pinned to their type so neither exemption
// can quietly become a raw-number column.
const NUMBER_COLUMNS: Record<string, string> = {
  number_hash: 'bytea',
  discoverable_by_number: 'boolean',
}

// Substrings that would name a raw phone number column.
const RAW_NUMBER_WORDS = ['number', 'phone', 'e164', 'msisdn']

// Column names that would hold a profile field in the clear (MSGR-2.2-SERVER):
// the display name and about text are stored only as *_ciphertext under a
// profile key the server never receives.
const PLAINTEXT_PROFILE_COLUMNS = new Set(['name', 'display_name', 'given_name', 'family_name', 'profile_name', 'about', 'about_text', 'bio'])

// The attachments table (MSGR-5.1-SERVER) records only (id, size,
// created_at, uploader_aci). An attachment's object key is derived from its id,
// and its per-attachment key, filename and content type travel only inside the
// client's E2E envelope: a column naming any of them is a violation.
const ATTACHMENT_COLUMNS = ['id', 'size', 'created_at', 'uploader_aci']
const ATTACHMENT_FORBIDDEN = /key|file|name|content|mime|type/

// Secure backups (MSGR-9.1-SERVER AC4: "the backups table holds no column
// that could decrypt an archive"). The archive is sealed under an archiveKey
// and each media object under a media key that only the client derives from
// its recovery key; the server keeps the backupId, the auth PUBLIC key that
// checks request signatures, a random generation the object keys derive from,
// the tier, byte counts and timestamps. Pinned as exact allowlists, plus a
// name guard that fails any key, nonce, ciphertext, recovery or secret column:
// auth_public_key is the ONE column allowed to say "key", and only as bytea
// (the 33-byte CHECK keeps a 32-byte private scalar or archiveKey out of it).
const BACKUP_COLUMNS = ['backup_id', 'auth_public_key', 'generation', 'tier', 'archive_bytes', 'created_at', 'archive_updated_at', 'last_used_at']
const BACKUP_MEDIA_COLUMNS = ['backup_id', 'media_id', 'size', 'created_at']
const BACKUP_TABLES = new Set(['backups', 'backup_media', 'backup_deletions'])
const BACKUP_FORBIDDEN = /key|recovery|private|secret|seed|nonce|cipher|plain|password|kdf|salt|token/
const BACKUP_KEY_EXEMPTIONS: Record<string, string> = { 'backups.auth_public_key': 'bytea', 'backup_deletions.object_key': 'text' }

interface Column {
  table: string
  name: string
  type: string
}

const CONSTRAINT_WORDS = new Set(['primary', 'foreign', 'unique', 'constraint', 'check', 'exclude'])

// Split a CREATE TABLE body on top-level commas (a type like numeric(10, 2) must stay whole).
function topLevelItems(body: string): string[] {
  const items: string[] = []
  let depth = 0
  let current = ''
  for (const ch of body) {
    if (ch === '(') depth += 1
    if (ch === ')') depth -= 1
    if (ch === ',' && depth === 0) {
      items.push(current)
      current = ''
    } else {
      current += ch
    }
  }
  items.push(current)
  return items
}

/** Every column declared by CREATE TABLE or ALTER TABLE ... ADD COLUMN in the SQL. */
function declaredColumns(sql: string): Column[] {
  const text = sql.replace(/--[^\n]*/g, '')
  const columns: Column[] = []
  const create = /create\s+table\s+(?:if\s+not\s+exists\s+)?([a-z_][a-z0-9_]*)\s*\(/gi
  for (let match = create.exec(text); match !== null; match = create.exec(text)) {
    const table = (match[1] ?? '').toLowerCase()
    let depth = 1
    let end = create.lastIndex
    while (end < text.length && depth > 0) {
      if (text[end] === '(') depth += 1
      if (text[end] === ')') depth -= 1
      end += 1
    }
    for (const item of topLevelItems(text.slice(create.lastIndex, end - 1))) {
      const [name, type] = item.trim().split(/\s+/)
      if (name === undefined || name === '' || CONSTRAINT_WORDS.has(name.toLowerCase())) continue
      columns.push({ table, name: name.replace(/"/g, '').toLowerCase(), type: (type ?? '').toLowerCase() })
    }
  }
  const add = /alter\s+table\s+([a-z_][a-z0-9_]*)[^;]*?add\s+(?:column\s+)?(?:if\s+not\s+exists\s+)?"?([a-z_][a-z0-9_]*)"?\s+([a-z0-9_]+)/gi
  for (let match = add.exec(text); match !== null; match = add.exec(text)) {
    // ADD CONSTRAINT / ADD PRIMARY KEY (0016) declares no column.
    if (CONSTRAINT_WORDS.has((match[2] ?? '').toLowerCase())) continue
    columns.push({
      table: (match[1] ?? '').toLowerCase(),
      name: (match[2] ?? '').toLowerCase(),
      type: (match[3] ?? '').toLowerCase(),
    })
  }
  return columns
}

function rawNumberViolations(columns: readonly Column[]): string[] {
  return columns
    .filter((column) => RAW_NUMBER_WORDS.some((word) => column.name.includes(word)))
    .filter((column) => NUMBER_COLUMNS[column.name] !== column.type)
    .map((column) => `${column.table}.${column.name} (${column.type})`)
}

function plaintextProfileViolations(columns: readonly Column[]): string[] {
  return columns
    .filter((column) => PLAINTEXT_PROFILE_COLUMNS.has(column.name))
    .map((column) => `${column.table}.${column.name} (${column.type})`)
}

function attachmentMetadataViolations(columns: readonly Column[]): string[] {
  return columns
    .filter((column) => column.table === 'attachments' && ATTACHMENT_FORBIDDEN.test(column.name))
    .map((column) => `${column.table}.${column.name} (${column.type})`)
}

function backupSecretViolations(columns: readonly Column[]): string[] {
  return columns
    .filter((column) => BACKUP_TABLES.has(column.table) && BACKUP_FORBIDDEN.test(column.name))
    .filter((column) => BACKUP_KEY_EXEMPTIONS[`${column.table}.${column.name}`] !== column.type)
    .map((column) => `${column.table}.${column.name} (${column.type})`)
}

async function repoColumns(): Promise<Column[]> {
  const dir = defaultMigrationsDir()
  const columns: Column[] = []
  for (const migration of await readMigrationSet(dir)) {
    columns.push(...declaredColumns(await readFile(join(dir, migration.file), 'utf8')))
  }
  return columns
}

describe('declaredColumns', () => {
  it('finds a raw phone column the guard must reject', () => {
    const columns = declaredColumns('CREATE TABLE t (id uuid PRIMARY KEY, phone_number text, PRIMARY KEY (id));')
    expect(columns.map((c) => c.name)).toEqual(['id', 'phone_number'])
    expect(rawNumberViolations(columns)).toEqual(['t.phone_number (text)'])
  })

  it('reads ALTER TABLE ... ADD CONSTRAINT / ADD PRIMARY KEY as no column, but still sees an ADD COLUMN (0016)', () => {
    const sql = "ALTER TABLE t ADD CONSTRAINT t_check CHECK (x IN ('a'));\nALTER TABLE t ADD PRIMARY KEY (a, b);\nALTER TABLE t ADD phone text;"
    expect(declaredColumns(sql)).toEqual([{ table: 't', name: 'phone', type: 'text' }])
  })

  it('catches a column added later by ALTER TABLE', () => {
    expect(rawNumberViolations(declaredColumns('ALTER TABLE accounts ADD COLUMN e164 text;'))).toEqual([
      'accounts.e164 (text)',
    ])
  })

  it('finds a plaintext profile name or about column the guard must reject (MSGR-2.2-SERVER)', () => {
    const columns = declaredColumns('CREATE TABLE profiles (aci uuid PRIMARY KEY, name text, name_ciphertext bytea);')
    expect(plaintextProfileViolations(columns)).toEqual(['profiles.name (text)'])
    expect(plaintextProfileViolations(declaredColumns('ALTER TABLE profiles ADD COLUMN about text;'))).toEqual([
      'profiles.about (text)',
    ])
  })

  it('finds an attachment key, filename or content-type column the guard must reject (MSGR-5.1-SERVER)', () => {
    const columns = declaredColumns('CREATE TABLE attachments (id uuid PRIMARY KEY, object_key text, file_name text, content_type text, size integer);')
    expect(attachmentMetadataViolations(columns)).toEqual([
      'attachments.object_key (text)',
      'attachments.file_name (text)',
      'attachments.content_type (text)',
    ])
    expect(attachmentMetadataViolations(declaredColumns('ALTER TABLE attachments ADD COLUMN mime text;'))).toEqual(['attachments.mime (text)'])
    expect(attachmentMetadataViolations(declaredColumns('ALTER TABLE attachments ADD COLUMN encryption_key bytea;'))).toEqual(['attachments.encryption_key (bytea)'])
  })

  it('finds a backup column that could decrypt an archive, which the guard must reject (MSGR-9.1-SERVER)', () => {
    const columns = declaredColumns(
      'CREATE TABLE backups (backup_id bytea PRIMARY KEY, auth_public_key bytea, archive_key bytea, recovery_key text, auth_private_key bytea, archive_nonce bytea, tier text);',
    )
    expect(backupSecretViolations(columns)).toEqual([
      'backups.archive_key (bytea)',
      'backups.recovery_key (text)',
      'backups.auth_private_key (bytea)',
      'backups.archive_nonce (bytea)',
    ])
    expect(backupSecretViolations(declaredColumns('ALTER TABLE backup_media ADD COLUMN media_key bytea;'))).toEqual(['backup_media.media_key (bytea)'])
    expect(backupSecretViolations(declaredColumns('ALTER TABLE backups ADD COLUMN kdf_salt bytea;'))).toEqual(['backups.kdf_salt (bytea)'])
    // The exemption is pinned to its type: a text "public key" could hold anything.
    expect(backupSecretViolations(declaredColumns('CREATE TABLE backups (auth_public_key text);'))).toEqual(['backups.auth_public_key (text)'])
  })

  it('rejects an exempt name re-typed to hold a number', () => {
    expect(rawNumberViolations(declaredColumns('CREATE TABLE t (number_hash text);'))).toEqual([
      't.number_hash (text)',
    ])
  })
})

describe('schema: no raw phone number column (static scan of migrations/)', () => {
  it('declares no column containing "number" except number_hash (bytea) and the boolean discoverable_by_number', async () => {
    const columns = await repoColumns()
    // Non-vacuous: the scan must actually see the schema it guards.
    expect(columns.length).toBeGreaterThan(30)
    expect(columns).toContainEqual({ table: 'accounts', name: 'number_hash', type: 'bytea' })
    expect(rawNumberViolations(columns)).toEqual([])
  })

  it('adds accounts.registration_lock_at (timestamptz) so the 7-day lock expiry runs on the DB clock (0005)', async () => {
    expect(await repoColumns()).toContainEqual({ table: 'accounts', name: 'registration_lock_at', type: 'timestamptz' })
  })

  it('adds accounts.username_hash (bytea) and username_reservations storing only a token hash (0007)', async () => {
    const columns = await repoColumns()
    expect(columns).toContainEqual({ table: 'accounts', name: 'username_hash', type: 'bytea' })
    expect(columns).toContainEqual({ table: 'username_reservations', name: 'token_hash', type: 'bytea' })
    // A raw reservation token column would let a leaked table confirm anyone's reservation.
    expect(columns.filter((c) => c.table === 'username_reservations').map((c) => c.name)).not.toContain('token')
  })

  it('adds profiles holding the name and about text only as ciphertext, plus an avatar object key (0012), an opaque version (0018) and the sealed flags blob (0022)', async () => {
    const all = await repoColumns()
    expect(plaintextProfileViolations(all)).toEqual([])
    expect(all.filter((c) => c.table === 'profiles')).toEqual([
      { table: 'profiles', name: 'aci', type: 'uuid' },
      { table: 'profiles', name: 'name_ciphertext', type: 'bytea' },
      { table: 'profiles', name: 'about_ciphertext', type: 'bytea' },
      { table: 'profiles', name: 'avatar_key', type: 'text' },
      { table: 'profiles', name: 'updated_at', type: 'timestamptz' },
      { table: 'profiles', name: 'version', type: 'text' },
      { table: 'profiles', name: 'flags_ciphertext', type: 'bytea' },
    ])
  })

  it('adds push_tokens holding a token, platform and device alert capability but no message metadata (0008, 0016, 0019)', async () => {
    const columns = (await repoColumns()).filter((c) => c.table === 'push_tokens')
    expect(columns).toEqual([
      { table: 'push_tokens', name: 'aci', type: 'uuid' },
      { table: 'push_tokens', name: 'device_id', type: 'smallint' },
      { table: 'push_tokens', name: 'platform', type: 'text' },
      { table: 'push_tokens', name: 'token', type: 'text' },
      { table: 'push_tokens', name: 'updated_at', type: 'timestamptz' },
      { table: 'push_tokens', name: 'alert_notifications', type: 'boolean' },
    ])
  })

  it('adds username_links holding one link id and a username CIPHERTEXT per account, never a plaintext username (0009)', async () => {
    const columns = (await repoColumns()).filter((c) => c.table === 'username_links')
    expect(columns).toEqual([
      { table: 'username_links', name: 'aci', type: 'uuid' },
      { table: 'username_links', name: 'link_id', type: 'bytea' },
      { table: 'username_links', name: 'username_ciphertext', type: 'bytea' },
      { table: 'username_links', name: 'created_at', type: 'timestamptz' },
    ])
  })

  it('adds link_codes storing only a code hash, never the code itself (0010)', async () => {
    const columns = (await repoColumns()).filter((c) => c.table === 'link_codes')
    expect(columns).toContainEqual({ table: 'link_codes', name: 'code_hash', type: 'bytea' })
    expect(columns).toContainEqual({ table: 'link_codes', name: 'used_at', type: 'timestamptz' })
    // A raw code column would let a leaked table link a device to anyone's account.
    expect(columns.map((c) => c.name)).not.toContain('code')
    expect(columns.map((c) => c.name)).not.toContain('link_code')
  })

  it('MSGR-5.1 AC4: adds attachments recording only id, size, created_at and uploader_aci: no key, filename or content type (0013)', async () => {
    const all = await repoColumns()
    const columns = all.filter((c) => c.table === 'attachments')
    expect(columns).toEqual([
      { table: 'attachments', name: 'id', type: 'uuid' },
      { table: 'attachments', name: 'size', type: 'integer' },
      { table: 'attachments', name: 'created_at', type: 'timestamptz' },
      { table: 'attachments', name: 'uploader_aci', type: 'uuid' },
    ])
    expect(attachmentMetadataViolations(all)).toEqual([])
  })

  it('adds groups holding a revision, the state only as CIPHERTEXT and four permission levels; rosters as (group, aci, role) (0014, MSGR-6.1)', async () => {
    const columns = await repoColumns()
    expect(columns.filter((c) => c.table === 'groups')).toEqual([
      { table: 'groups', name: 'id', type: 'uuid' },
      { table: 'groups', name: 'revision', type: 'integer' },
      { table: 'groups', name: 'state_ciphertext', type: 'bytea' },
      { table: 'groups', name: 'perm_add_members', type: 'text' },
      { table: 'groups', name: 'perm_send_messages', type: 'text' },
      { table: 'groups', name: 'perm_edit_info', type: 'text' },
      { table: 'groups', name: 'perm_pin_messages', type: 'text' },
      { table: 'groups', name: 'invite_link_approval', type: 'boolean' },
      { table: 'groups', name: 'created_at', type: 'timestamptz' },
      { table: 'groups', name: 'block_screenshotters', type: 'boolean' },
    ])
    expect(columns.filter((c) => c.table === 'group_members')).toEqual([
      { table: 'group_members', name: 'group_id', type: 'uuid' },
      { table: 'group_members', name: 'aci', type: 'uuid' },
      { table: 'group_members', name: 'role', type: 'text' },
      { table: 'group_members', name: 'joined_at', type: 'timestamptz' },
    ])
    // A raw link id column would let a leaked table join anyone's group.
    expect(columns.filter((c) => c.table === 'group_invite_links')).toEqual([
      { table: 'group_invite_links', name: 'group_id', type: 'uuid' },
      { table: 'group_invite_links', name: 'link_hash', type: 'bytea' },
      { table: 'group_invite_links', name: 'created_at', type: 'timestamptz' },
    ])
    expect(columns).toContainEqual({ table: 'messages', name: 'group_id', type: 'uuid' })
  })

  it('MSGR-9.1 AC4: adds backups and backup_media with no column that could decrypt an archive (0017)', async () => {
    const all = await repoColumns()
    expect(all.filter((c) => c.table === 'backups')).toEqual([
      { table: 'backups', name: 'backup_id', type: 'bytea' },
      { table: 'backups', name: 'auth_public_key', type: 'bytea' },
      { table: 'backups', name: 'generation', type: 'uuid' },
      { table: 'backups', name: 'tier', type: 'text' },
      { table: 'backups', name: 'archive_bytes', type: 'bigint' },
      { table: 'backups', name: 'created_at', type: 'timestamptz' },
      { table: 'backups', name: 'archive_updated_at', type: 'timestamptz' },
      { table: 'backups', name: 'last_used_at', type: 'timestamptz' },
    ])
    expect(all.filter((c) => c.table === 'backup_media').map((c) => c.name)).toEqual(BACKUP_MEDIA_COLUMNS)
    expect(all.filter((c) => c.table === 'backup_deletions')).toEqual([
      { table: 'backup_deletions', name: 'object_key', type: 'text' },
      { table: 'backup_deletions', name: 'delete_after', type: 'timestamptz' },
    ])
    expect(backupSecretViolations(all)).toEqual([])
  })

  it('adds blocks holding only (blocker_aci, blocked_aci) pairs and a timestamp (0011, MSGR-2.5)', async () => {
    const columns = (await repoColumns()).filter((c) => c.table === 'blocks')
    expect(columns).toEqual([
      { table: 'blocks', name: 'blocker_aci', type: 'uuid' },
      { table: 'blocks', name: 'blocked_aci', type: 'uuid' },
      { table: 'blocks', name: 'created_at', type: 'timestamptz' },
    ])
  })
})

describe.skipIf(dbUrl === undefined || dbUrl === '')(DB_SUITE, () => {
  // Its own Postgres schema, so this file never races migrate.test.ts on the scratch DB.
  const schema = 'msgr_test_schema'
  let pool: Pool

  beforeAll(async () => {
    const admin = new pg.Pool({ connectionString: dbUrl, max: 1 })
    try {
      await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`)
      await admin.query(`CREATE SCHEMA ${schema}`)
    } finally {
      await admin.end()
    }
    pool = new pg.Pool({ connectionString: dbUrl, options: `-c search_path=${schema}`, max: 2 })
    await runMigrations(pool)
  })

  afterAll(async () => {
    await pool.end()
  })

  it('has no live column containing "number" except number_hash (bytea) and discoverable_by_number', async () => {
    const { rows } = await pool.query<{ table_name: string; column_name: string; udt_name: string }>(
      'SELECT table_name, column_name, udt_name FROM information_schema.columns WHERE table_schema = $1',
      [schema],
    )
    expect(rows.length).toBeGreaterThan(30)
    const columns = rows.map((row) => ({
      table: row.table_name,
      name: row.column_name,
      type: row.udt_name === 'bool' ? 'boolean' : row.udt_name,
    }))
    expect(columns).toContainEqual({ table: 'accounts', name: 'number_hash', type: 'bytea' })
    expect(columns).toContainEqual({ table: 'accounts', name: 'registration_lock_at', type: 'timestamptz' })
    expect(columns).toContainEqual({ table: 'accounts', name: 'username_hash', type: 'bytea' })
    expect(rawNumberViolations(columns)).toEqual([])
  })

  it('refuses a username without its hash, and a hash that is not one SHA-256 digest (0007)', async () => {
    await expect(
      pool.query(`INSERT INTO accounts (aci, number_hash, username) VALUES ('8c3f2a0e-1b2c-4d5e-8f90-123456789abc', '\\x01', 'rowan.42')`),
    ).rejects.toThrow(/accounts_username_pair/)
    await expect(
      pool.query(
        `INSERT INTO accounts (aci, number_hash, username, username_hash) VALUES ('9c3f2a0e-1b2c-4d5e-8f90-123456789abc', '\\x02', 'rowan.42', '\\x00')`,
      ),
    ).rejects.toThrow(/accounts_username_hash_len/)
  })

  it('keeps one regular and one apns-voip push token per device, refuses an unknown platform, and cascades with the device (0008, 0016)', async () => {
    const aci = '6c3f2a0e-1b2c-4d5e-8f90-123456789abc'
    await pool.query(`INSERT INTO accounts (aci, number_hash) VALUES ($1, '\\x03')`, [aci])
    await pool.query(`INSERT INTO devices (aci, device_id, password_hash, registration_id) VALUES ($1, 1, 'h', 1)`, [aci])
    await pool.query(`INSERT INTO push_tokens (aci, device_id, platform, token) VALUES ($1, 1, 'fcm', 'a')`, [aci])
    await expect(
      pool.query(`INSERT INTO push_tokens (aci, device_id, platform, token) VALUES ($1, 1, 'apns', 'b')`, [aci]),
    ).rejects.toThrow(/push_tokens_one_regular/)
    await pool.query(`INSERT INTO push_tokens (aci, device_id, platform, token) VALUES ($1, 1, 'apns-voip', 'v')`, [aci])
    await expect(
      pool.query(`INSERT INTO push_tokens (aci, device_id, platform, token) VALUES ($1, 1, 'apns-voip', 'w')`, [aci]),
    ).rejects.toThrow(/push_tokens_pkey/)
    await expect(
      pool.query(`INSERT INTO push_tokens (aci, device_id, platform, token) VALUES ($1, 1, 'gcm', 'c')`, [aci]),
    ).rejects.toThrow(/push_tokens_platform_check/)
    await pool.query('DELETE FROM devices WHERE aci = $1', [aci])
    const { rows } = await pool.query('SELECT 1 FROM push_tokens WHERE aci = $1', [aci])
    expect(rows).toEqual([])
  })

  it('MSGR-5.1 AC4: the live attachments table has exactly id, size, created_at, uploader_aci; the uploader is set null with its account (0013)', async () => {
    const { rows } = await pool.query<{ column_name: string, udt_name: string }>(
      `SELECT column_name, udt_name FROM information_schema.columns
       WHERE table_schema = $1 AND table_name = 'attachments' ORDER BY ordinal_position`,
      [schema],
    )
    expect(rows.map((r) => r.column_name)).toEqual(ATTACHMENT_COLUMNS)
    expect(rows.map((r) => r.udt_name)).toEqual(['uuid', 'int4', 'timestamptz', 'uuid'])
    expect(attachmentMetadataViolations(rows.map((r) => ({ table: 'attachments', name: r.column_name, type: r.udt_name })))).toEqual([])

    const aci = '513a7c2e-9b1d-4e6f-a0c2-d4e6f8a0b2c4'
    const id = '6d1c9a7e-5b2f-4c8d-9e0a-1f2b3c4d5e6f'
    await pool.query(`INSERT INTO accounts (aci, number_hash) VALUES ($1, '\\x05')`, [aci])
    await pool.query('INSERT INTO attachments (id, size, uploader_aci) VALUES ($1, 10, $2)', [id, aci])
    await pool.query('DELETE FROM accounts WHERE aci = $1', [aci])
    const { rows: left } = await pool.query<{ uploader_aci: string | null }>('SELECT uploader_aci FROM attachments WHERE id = $1', [id])
    expect(left).toEqual([{ uploader_aci: null }])
    const { rows: indexes } = await pool.query<{ indexdef: string }>(
      "SELECT indexdef FROM pg_indexes WHERE schemaname = $1 AND tablename = 'attachments'",
      [schema],
    )
    expect(indexes.some((r) => /\(created_at\)/.test(r.indexdef))).toBe(true)
    expect(indexes.some((r) => /\(uploader_aci\)/.test(r.indexdef))).toBe(true)
  })

  it('has no live plaintext profile column, caps each ciphertext at 4 KiB and cascades with the account (0012)', async () => {
    const { rows } = await pool.query<{ table_name: string; column_name: string; udt_name: string }>(
      'SELECT table_name, column_name, udt_name FROM information_schema.columns WHERE table_schema = $1',
      [schema],
    )
    // schema_migrations.name is the runner's bookkeeping (a migration file name), not a profile field.
    const columns = rows
      .filter((row) => row.table_name !== 'schema_migrations')
      .map((row) => ({ table: row.table_name, name: row.column_name, type: row.udt_name }))
    expect(columns).toContainEqual({ table: 'profiles', name: 'name_ciphertext', type: 'bytea' })
    expect(plaintextProfileViolations(columns)).toEqual([])

    const aci = '5c3f2a0e-1b2c-4d5e-8f90-123456789abc'
    await pool.query(`INSERT INTO accounts (aci, number_hash) VALUES ($1, '\\x04')`, [aci])
    await expect(
      pool.query('INSERT INTO profiles (aci, name_ciphertext, about_ciphertext) VALUES ($1, $2, $3)', [aci, Buffer.alloc(4097), Buffer.alloc(1)]),
    ).rejects.toThrow(/profiles_name_ciphertext_check/)
    // MSGR-11.267-SERVER: review nit on migrations/0022_profiles_flags_ciphertext.sql:2 (the review cited :100, a stale
    // line; the file has 2): "the inline CHECK on ADD COLUMN scans profiles under ACCESS EXCLUSIVE". DECLINED.
    // Why the reason lives here and not in 0022: runMigrations checksums every file's exact bytes and verifyApplied
    // refuses an applied file that changed, so src/server/entry.ts would fail to boot on any database that already ran
    // 0022. Even a comment inside 0022 is unsafe.
    // Why the scan is harmless where it runs: scripts/deploy/nightly.sh recreates the single `server` service
    // (deploy/compose.yml has no other DATABASE_URL consumer) and entry.ts migrates before listen, so no other session
    // waits on the profiles lock; every row checked holds NULL in the brand-new column.
    // The usual mitigation (ADD COLUMN, then ADD CONSTRAINT ... NOT VALID, then VALIDATE) would need 0022 rewritten
    // anyway, and inside the runner's one-transaction-per-file the lock is held until commit regardless.
    // If a second DB consumer or a rolling deploy appears, revisit this.
    await expect(
      pool.query('INSERT INTO profiles (aci, name_ciphertext, about_ciphertext, flags_ciphertext) VALUES ($1, $2, $3, $4)', [aci, Buffer.alloc(1), Buffer.alloc(1), Buffer.alloc(4097)]),
    ).rejects.toThrow(/profiles_flags_ciphertext_check/)
    await pool.query('INSERT INTO profiles (aci, name_ciphertext, about_ciphertext) VALUES ($1, $2, $3)', [aci, Buffer.alloc(4096), Buffer.alloc(1)])
    await pool.query('DELETE FROM accounts WHERE aci = $1', [aci])
    const { rows: left } = await pool.query('SELECT 1 FROM profiles WHERE aci = $1', [aci])
    expect(left).toEqual([])
  })

  it('keeps one 16-byte link per account, a unique link id, a bounded ciphertext, and cascades with the account (0009)', async () => {
    const aci = '5c3f2a0e-1b2c-4d5e-8f90-123456789abc'
    const other = '4c3f2a0e-1b2c-4d5e-8f90-123456789abc'
    await pool.query(`INSERT INTO accounts (aci, number_hash) VALUES ($1, '\\x04'), ($2, '\\x05')`, [aci, other])
    const link = (owner: string, id: Buffer, ct: Buffer) =>
      pool.query('INSERT INTO username_links (aci, link_id, username_ciphertext) VALUES ($1, $2, $3)', [owner, id, ct])
    await expect(link(aci, Buffer.alloc(15, 1), Buffer.from('c'))).rejects.toThrow(/username_links_link_id_len/)
    await expect(link(aci, Buffer.alloc(17, 1), Buffer.from('c'))).rejects.toThrow(/username_links_link_id_len/)
    await expect(link(aci, Buffer.alloc(16, 1), Buffer.alloc(0))).rejects.toThrow(/username_links_ciphertext_len/)
    await expect(link(aci, Buffer.alloc(16, 1), Buffer.alloc(129, 7))).rejects.toThrow(/username_links_ciphertext_len/)
    await link(aci, Buffer.alloc(16, 1), Buffer.alloc(128, 7))
    await expect(link(aci, Buffer.alloc(16, 2), Buffer.from('c'))).rejects.toThrow(/username_links_pkey/)
    await expect(link(other, Buffer.alloc(16, 1), Buffer.from('c'))).rejects.toThrow(/username_links_link_id_key/)
    await pool.query('DELETE FROM accounts WHERE aci = $1', [aci])
    const { rows } = await pool.query('SELECT 1 FROM username_links WHERE aci = $1', [aci])
    expect(rows).toEqual([])
  })

  it('keeps one row per block pair, refuses a self-block, cascades with the blocker but not the blocked (0011)', async () => {
    const blocker = '3c3f2a0e-1b2c-4d5e-8f90-123456789abc'
    const blocked = '2c3f2a0e-1b2c-4d5e-8f90-123456789abc'
    const other = '1c3f2a0e-1b2c-4d5e-8f90-123456789abc'
    await pool.query(`INSERT INTO accounts (aci, number_hash) VALUES ($1, '\\x06'), ($2, '\\x07'), ($3, '\\x08')`, [blocker, blocked, other])
    const block = (a: string, b: string) => pool.query('INSERT INTO blocks (blocker_aci, blocked_aci) VALUES ($1, $2)', [a, b])
    // blocked_aci has no foreign key: any well-formed aci may be blocked.
    await block(blocker, '0c3f2a0e-1b2c-4d5e-8f90-123456789abc')
    await block(blocker, blocked)
    await block(other, blocker)
    await expect(block(blocker, blocked)).rejects.toThrow(/blocks_pkey/)
    await expect(block(blocker, blocker)).rejects.toThrow(/blocks_not_self/)
    // Deleting the blocked account leaves the rows naming it (deleteAccount removes them explicitly).
    await pool.query('DELETE FROM accounts WHERE aci = $1', [blocked])
    const { rows: naming } = await pool.query('SELECT 1 FROM blocks WHERE blocked_aci = $1', [blocked])
    expect(naming).toHaveLength(1)
    // Deleting the blocker cascades to every block it holds, and only those.
    await pool.query('DELETE FROM accounts WHERE aci = $1', [blocker])
    const { rows: held } = await pool.query('SELECT 1 FROM blocks WHERE blocker_aci = $1', [blocker])
    expect(held).toEqual([])
    const { rows: others } = await pool.query('SELECT 1 FROM blocks WHERE blocker_aci = $1', [other])
    expect(others).toHaveLength(1)
  })

  it('bounds the group state to 64 KiB, checks roles and the 32-byte link hash, and cascades with group and member (0014)', async () => {
    const admin = 'ac3f2a0e-1b2c-4d5e-8f90-123456789abc'
    const member = 'bc3f2a0e-1b2c-4d5e-8f90-123456789abc'
    const group = 'dc3f2a0e-1b2c-4d5e-8f90-123456789abc'
    await pool.query(`INSERT INTO accounts (aci, number_hash) VALUES ($1, '\\x09'), ($2, '\\x0a')`, [admin, member])
    const create = (id: string, state: Buffer) => pool.query(
      `INSERT INTO groups (id, state_ciphertext, perm_add_members, perm_send_messages, perm_edit_info, perm_pin_messages)
       VALUES ($1, $2, 'admins', 'members', 'members', 'admins')`,
      [id, state],
    )
    await expect(create(group, Buffer.alloc(65537, 1))).rejects.toThrow(/groups_state_ciphertext_len/)
    await expect(create(group, Buffer.alloc(0))).rejects.toThrow(/groups_state_ciphertext_len/)
    await create(group, Buffer.alloc(65536, 1))
    await expect(
      pool.query(`UPDATE groups SET perm_send_messages = 'everyone' WHERE id = $1`, [group]),
    ).rejects.toThrow(/groups_perm_send_messages_check/)
    const add = (aci: string, role: string) => pool.query('INSERT INTO group_members (group_id, aci, role) VALUES ($1, $2, $3)', [group, aci, role])
    await expect(add(admin, 'owner')).rejects.toThrow(/group_members_role_check/)
    await add(admin, 'admin')
    await add(member, 'pending')
    await expect(add(member, 'member')).rejects.toThrow(/group_members_pkey/)
    const link = (hash: Buffer) => pool.query('INSERT INTO group_invite_links (group_id, link_hash) VALUES ($1, $2)', [group, hash])
    await expect(link(Buffer.alloc(16, 1))).rejects.toThrow(/group_invite_links_hash_len/)
    await link(Buffer.alloc(32, 1))
    // Deleting a member's account removes its roster row (the backstop cascade).
    await pool.query('DELETE FROM accounts WHERE aci = $1', [member])
    const { rows: members } = await pool.query('SELECT aci FROM group_members WHERE group_id = $1', [group])
    expect(members).toEqual([{ aci: admin }])
    // Deleting the group removes its roster and its link.
    await pool.query('DELETE FROM groups WHERE id = $1', [group])
    const { rows: left } = await pool.query(
      'SELECT (SELECT count(*)::int FROM group_members WHERE group_id = $1) AS m, (SELECT count(*)::int FROM group_invite_links WHERE group_id = $1) AS l',
      [group],
    )
    expect(left).toEqual([{ m: 0, l: 0 }])
  })

  it('MSGR-9.1 AC4: the live backups tables hold exactly the allowlisted columns, and auth_public_key refuses a 32-byte secret (0017)', async () => {
    const live = async (table: string) => (await pool.query<{ column_name: string, udt_name: string }>(
      `SELECT column_name, udt_name FROM information_schema.columns
       WHERE table_schema = $1 AND table_name = $2 ORDER BY ordinal_position`,
      [schema, table],
    )).rows
    const backups = await live('backups')
    expect(backups.map((r) => r.column_name)).toEqual(BACKUP_COLUMNS)
    expect(backups.map((r) => r.udt_name)).toEqual(['bytea', 'bytea', 'uuid', 'text', 'int8', 'timestamptz', 'timestamptz', 'timestamptz'])
    expect((await live('backup_media')).map((r) => r.column_name)).toEqual(BACKUP_MEDIA_COLUMNS)
    const columns = [
      ...backups.map((r) => ({ table: 'backups', name: r.column_name, type: r.udt_name })),
      ...(await live('backup_media')).map((r) => ({ table: 'backup_media', name: r.column_name, type: r.udt_name })),
    ]
    expect(backupSecretViolations(columns)).toEqual([])

    const insert = (id: Buffer, key: Buffer, generation: string) =>
      pool.query('INSERT INTO backups (backup_id, auth_public_key, generation) VALUES ($1, $2, $3)', [id, key, generation])
    // 32 bytes is the size of a private key or the archiveKey: refused.
    await expect(insert(Buffer.alloc(16, 1), Buffer.alloc(32, 5), 'e1c9a7e5-5b2f-4c8d-9e0a-1f2b3c4d5e6f')).rejects.toThrow(/backups_auth_public_key_shape/)
    await expect(insert(Buffer.alloc(16, 1), Buffer.concat([Buffer.from([6]), Buffer.alloc(32, 5)]), 'e2c9a7e5-5b2f-4c8d-9e0a-1f2b3c4d5e6f')).rejects.toThrow(/backups_auth_public_key_shape/)
    await expect(insert(Buffer.alloc(15, 1), Buffer.concat([Buffer.from([5]), Buffer.alloc(32, 5)]), 'e3c9a7e5-5b2f-4c8d-9e0a-1f2b3c4d5e6f')).rejects.toThrow(/backups_backup_id_len/)
    await insert(Buffer.alloc(16, 1), Buffer.concat([Buffer.from([5]), Buffer.alloc(32, 5)]), 'e4c9a7e5-5b2f-4c8d-9e0a-1f2b3c4d5e6f')
    await expect(pool.query('UPDATE backups SET archive_bytes = 5368709121')).rejects.toThrow(/backups_archive_bytes_check/)
    await pool.query('UPDATE backups SET archive_bytes = 5368709120')
    await expect(pool.query(`UPDATE backups SET tier = 'gold'`)).rejects.toThrow(/backups_tier_check/)
    await expect(pool.query(`INSERT INTO backup_media (backup_id, media_id, size) VALUES ($1, 'a/b', 1)`, [Buffer.alloc(16, 1)])).rejects.toThrow(/backup_media_media_id_shape/)
    await pool.query(`INSERT INTO backup_media (backup_id, media_id, size) VALUES ($1, 'att-1', 1)`, [Buffer.alloc(16, 1)])
    await pool.query('DELETE FROM backups WHERE backup_id = $1', [Buffer.alloc(16, 1)])
    const { rows } = await pool.query('SELECT 1 FROM backup_media')
    expect(rows).toEqual([])
  })

  it('refuses a registration lock hash without its timestamp (accounts_registration_lock_pair)', async () => {
    await expect(
      pool.query(
        `INSERT INTO accounts (aci, number_hash, registration_lock_hash) VALUES ('7c3f2a0e-1b2c-4d5e-8f90-123456789abc', '\\x00', 'h')`,
      ),
    ).rejects.toThrow(/accounts_registration_lock_pair/)
  })
})

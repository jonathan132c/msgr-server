import { randomBytes, randomUUID } from 'node:crypto'
import type { Pool } from 'pg'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import type { FastifyInstance } from 'fastify'
import { runMigrations } from '../db/migrate.js'
import { buildApp } from '../server/app.js'
import { LogCapture } from '../testing/log-capture.js'
import { announceDbSkip, resetSchema, scratchPool, testConfig, testDbUrl } from '../testing/fixtures.js'
import { startMessageSweep, sweepExpiredMessagesOnce } from './sweep.js'

const DB_SUITE = 'mailbox expiry sweep (database: MSGR_TEST_DATABASE_URL)'
announceDbSkip(DB_SUITE)

let app: FastifyInstance | undefined

afterEach(async () => {
  await app?.close()
  app = undefined
})

describe('startMessageSweep', () => {
  it('runs the sweep on its interval and stops when told', async () => {
    let ran!: (sql: string) => void
    const firstRun = new Promise<string>((resolve) => {
      ran = resolve
    })
    const fakePool = {
      query: async (sql: string) => {
        ran(sql)
        return { rowCount: 0 }
      },
    } as unknown as Pool
    app = buildApp(testConfig(), { logStream: new LogCapture() })
    const sweep = startMessageSweep(fakePool, 5, app.log)
    // Wait on the sweep's own signal (its first query), bounded, never a fixed sleep.
    const sql = await Promise.race([
      firstRun,
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error('sweep never ran')), 5000)),
    ])
    sweep.stop()
    expect(sql).toContain('DELETE FROM messages')
  })

  it('logs a failed sweep instead of throwing', async () => {
    const capture = new LogCapture()
    app = buildApp(testConfig(), { logStream: capture })
    const failingPool = { query: async () => Promise.reject(new Error('db down')) } as unknown as Pool
    const sweep = startMessageSweep(failingPool, 5, app.log)
    try {
      await capture.waitFor('sweep failure line', (l) => l['msg'] === 'mailbox envelope sweep failed')
    } finally {
      sweep.stop()
    }
  })
})

describe.skipIf(testDbUrl === undefined)(DB_SUITE, () => {
  const schema = 'msgr_test_message_sweep'
  let pool: Pool

  beforeAll(async () => {
    await resetSchema(schema)
    pool = scratchPool(schema)
    await runMigrations(pool)
  })

  afterAll(async () => {
    await pool.end()
  })

  async function seed(expiresIn: string): Promise<string> {
    const guid = randomUUID()
    await pool.query(
      `INSERT INTO messages (guid, destination_aci, destination_device_id, type, content, expires_at)
       VALUES ($1, $2, 1, 1, $3, now() + $4::interval)`,
      [guid, randomUUID(), randomBytes(16), expiresIn],
    )
    return guid
  }

  it('AC5: deletes envelopes whose expires_at has passed and keeps live ones', async () => {
    const expired = await seed('-1 second')
    const live = await seed('29 days')
    expect(await sweepExpiredMessagesOnce(pool)).toBe(1)
    const { rows } = await pool.query<{ guid: string }>('SELECT guid FROM messages WHERE guid = ANY ($1::uuid[])', [[expired, live]])
    expect(rows.map((r) => r.guid)).toEqual([live])
  })
})

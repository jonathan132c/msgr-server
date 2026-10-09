import { randomBytes, randomUUID } from 'node:crypto'
import type { Pool } from 'pg'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import type { FastifyInstance } from 'fastify'
import { runMigrations } from '../db/migrate.js'
import { buildApp } from '../server/app.js'
import { LogCapture } from '../testing/log-capture.js'
import { announceDbSkip, resetSchema, scratchPool, testConfig, testDbUrl } from '../testing/fixtures.js'
import { CLOSE_UNLINKED } from './routes.js'
import { IDLE_DEVICE_DAYS, startIdleDeviceSweep, sweepExpiredLinkCodesOnce, sweepIdleDevicesOnce } from './sweep.js'

const DB_SUITE = 'idle linked-device sweep (database: MSGR_TEST_DATABASE_URL)'
announceDbSkip(DB_SUITE)

let app: FastifyInstance | undefined

afterEach(async () => {
  await app?.close()
  app = undefined
})

describe('startIdleDeviceSweep', () => {
  it('runs the sweep on its interval and stops when told', async () => {
    let ran!: (sql: string) => void
    const firstRun = new Promise<string>((resolve) => {
      ran = resolve
    })
    const fakePool = {
      query: async (sql: string) => {
        if (sql.includes('DELETE FROM devices')) ran(sql)
        return { rows: [], rowCount: 0 }
      },
    } as unknown as Pool
    app = buildApp(testConfig(), { logStream: new LogCapture() })
    const sweep = startIdleDeviceSweep(fakePool, 5, app.log)
    // Wait on the sweep's own signal (its first device query), bounded, never a fixed sleep.
    const sql = await Promise.race([
      firstRun,
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error('sweep never ran')), 5000)),
    ])
    sweep.stop()
    // Device 1 is excluded in the statement itself, not by a caller-side filter.
    expect(sql).toContain('device_id <> $1')
    expect(sql).toContain('DELETE FROM messages')
  })

  it('closes the live socket of every device it unlinked, like DELETE /v1/devices/:id', async () => {
    const aci = '7c3f2a0e-1b2c-4d5e-8f90-123456789abc'
    let closed!: (entry: string) => void
    const firstClose = new Promise<string>((resolve) => {
      closed = resolve
    })
    const fakePool = {
      query: async (sql: string) =>
        sql.includes('DELETE FROM devices') ? { rows: [{ aci, device_id: 3 }], rowCount: 1 } : { rows: [], rowCount: 0 },
    } as unknown as Pool
    app = buildApp(testConfig(), { logStream: new LogCapture() })
    const sweep = startIdleDeviceSweep(fakePool, 5, app.log, (closedAci, deviceId, code, reason) => {
      closed(`${closedAci} ${deviceId} ${code} ${reason}`)
    })
    // Wait on the close callback itself, bounded, never a fixed sleep.
    const entry = await Promise.race([
      firstClose,
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error('swept device socket never closed')), 5000)),
    ])
    sweep.stop()
    expect(entry).toBe(`${aci} 3 ${CLOSE_UNLINKED} device unlinked`)
  })

  it('logs a failed sweep instead of throwing', async () => {
    const capture = new LogCapture()
    app = buildApp(testConfig(), { logStream: capture })
    const failingPool = { query: async () => Promise.reject(new Error('db down')) } as unknown as Pool
    const sweep = startIdleDeviceSweep(failingPool, 5, app.log)
    try {
      await capture.waitFor('sweep failure line', (l) => l['msg'] === 'idle device sweep failed')
    } finally {
      sweep.stop()
    }
  })
})

describe.skipIf(testDbUrl === undefined)(DB_SUITE, () => {
  const schema = 'msgr_test_device_sweep'
  let pool: Pool

  beforeAll(async () => {
    await resetSchema(schema)
    pool = scratchPool(schema)
    await runMigrations(pool)
  })

  afterAll(async () => {
    await pool.end()
  })

  beforeEach(async () => {
    await pool.query('TRUNCATE registration_sessions, messages, accounts CASCADE')
  })

  /** An account with devices, each holding a one-time prekey, a push token and one pending envelope. */
  async function seed(deviceIds: readonly number[]): Promise<string> {
    const aci = randomUUID()
    await pool.query('INSERT INTO accounts (aci, number_hash) VALUES ($1, $2)', [aci, randomBytes(32)])
    for (const deviceId of deviceIds) {
      await pool.query('INSERT INTO devices (aci, device_id, password_hash, registration_id) VALUES ($1, $2, $3, $4)', [aci, deviceId, 'h', deviceId])
      await pool.query('INSERT INTO one_time_prekeys (aci, device_id, key_id, public_key) VALUES ($1, $2, 1, $3)', [aci, deviceId, randomBytes(33)])
      await pool.query("INSERT INTO push_tokens (aci, device_id, platform, token) VALUES ($1, $2, 'fcm', 'tok')", [aci, deviceId])
      await pool.query(
        `INSERT INTO messages (guid, destination_aci, destination_device_id, type, content, expires_at)
         VALUES ($1, $2, $3, 1, $4, now() + interval '1 day')`,
        [randomUUID(), aci, deviceId, randomBytes(16)],
      )
    }
    return aci
  }

  async function idle(aci: string, deviceId: number, days: number): Promise<void> {
    await pool.query('UPDATE devices SET last_seen_at = now() - make_interval(days => $3) WHERE aci = $1 AND device_id = $2', [aci, deviceId, days])
  }

  async function remaining(aci: string, table: 'devices' | 'one_time_prekeys' | 'push_tokens'): Promise<number[]> {
    const { rows } = await pool.query<{ device_id: number }>(`SELECT device_id FROM ${table} WHERE aci = $1 ORDER BY device_id`, [aci])
    return rows.map((r) => r.device_id)
  }

  async function mail(aci: string): Promise<number[]> {
    const { rows } = await pool.query<{ d: number }>(
      'SELECT destination_device_id AS d FROM messages WHERE destination_aci = $1 ORDER BY d',
      [aci],
    )
    return rows.map((r) => r.d)
  }

  it('AC4: device 3 idle for 46 days goes with its prekeys and mail; device 1 is untouched', async () => {
    const aci = await seed([1, 3])
    await idle(aci, 3, IDLE_DEVICE_DAYS + 1)
    expect(await sweepIdleDevicesOnce(pool)).toHaveLength(1)
    expect(await remaining(aci, 'devices')).toEqual([1])
    expect(await remaining(aci, 'one_time_prekeys')).toEqual([1])
    expect(await remaining(aci, 'push_tokens')).toEqual([1])
    expect(await mail(aci)).toEqual([1])
  })

  it('never sweeps device 1, however long it has been idle', async () => {
    const aci = await seed([1])
    await idle(aci, 1, 400)
    expect(await sweepIdleDevicesOnce(pool)).toEqual([])
    expect(await remaining(aci, 'devices')).toEqual([1])
    expect(await mail(aci)).toEqual([1])
  })

  it('keeps a linked device idle for 44 days', async () => {
    const aci = await seed([1, 2])
    await idle(aci, 2, IDLE_DEVICE_DAYS - 1)
    expect(await sweepIdleDevicesOnce(pool)).toEqual([])
    expect(await remaining(aci, 'devices')).toEqual([1, 2])
  })

  it('leaves another account\'s device with the same id alone', async () => {
    const stale = await seed([1, 3])
    const fresh = await seed([1, 3])
    await idle(stale, 3, IDLE_DEVICE_DAYS + 1)
    expect(await sweepIdleDevicesOnce(pool)).toHaveLength(1)
    expect(await remaining(fresh, 'devices')).toEqual([1, 3])
    expect(await mail(fresh)).toEqual([1, 3])
  })

  it('deletes expired unspent link codes; keeps live ones and spent ones (a replay must still answer 410)', async () => {
    const aci = await seed([1])
    const spent = randomBytes(32)
    const live = randomBytes(32)
    await pool.query(
      `INSERT INTO link_codes (code_hash, aci, minted_by, expires_at, used_at)
       VALUES ($1, $4, 1, now() - interval '1 second', NULL),
              ($2, $4, 1, now() + interval '5 minutes', NULL),
              ($3, $4, 1, now() - interval '1 hour', now() - interval '2 hours')`,
      [randomBytes(32), live, spent, aci],
    )
    expect(await sweepExpiredLinkCodesOnce(pool)).toBe(1)
    const { rows } = await pool.query<{ code_hash: Buffer }>('SELECT code_hash FROM link_codes')
    expect(rows.map((r) => r.code_hash.toString('hex')).sort()).toEqual([live, spent].map((b) => b.toString('hex')).sort())
  })

  it('indexes link_codes (aci, minted_by), so the cascade from a devices delete is not a sequential scan', async () => {
    const { rows } = await pool.query<{ indexdef: string }>(
      "SELECT indexdef FROM pg_indexes WHERE schemaname = current_schema() AND tablename = 'link_codes'",
    )
    expect(rows.some((r) => /\(aci, minted_by\)/.test(r.indexdef))).toBe(true)
  })

  it('a spent code goes with the device that minted it (re-registration or account deletion)', async () => {
    const aci = await seed([1])
    await pool.query(
      "INSERT INTO link_codes (code_hash, aci, minted_by, expires_at, used_at) VALUES ($1, $2, 1, now() - interval '1 hour', now())",
      [randomBytes(32), aci],
    )
    await pool.query('DELETE FROM accounts WHERE aci = $1', [aci])
    const { rows } = await pool.query<{ n: number }>('SELECT count(*)::int AS n FROM link_codes')
    expect(rows[0]?.n).toBe(0)
  })
})

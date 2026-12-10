import { randomBytes, randomUUID } from 'node:crypto'
import type { Pool } from 'pg'
import type { FastifyInstance, LightMyRequestResponse } from 'fastify'
import { setTimeout as delay } from 'node:timers/promises'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { hashCode } from '../crypto/code-hash.js'
import { runMigrations } from '../db/migrate.js'
import { LogPushSender } from '../push/push-sender.js'
import { buildApp } from '../server/app.js'
import { LogCapture } from '../testing/log-capture.js'
import { TEST_ENV, announceDbSkip, resetSchema, scratchPool, testConfig, testDbUrl } from '../testing/fixtures.js'
import type { GroupPermissions } from './group-store.js'

// DELETE /v1/groups/:id (MSGR-33.1-SERVER), against Postgres. The no-credential
// 401 lives in routes.test.ts's no-database describe, where the idle pool proves
// nothing reached the store.

const DB_SUITE = 'group disband routes (database: MSGR_TEST_DATABASE_URL)'
announceDbSkip(DB_SUITE)

const GROUPS = '/v1/groups'
const PASSWORD = 'device-password-0123456789abcdef'
const OPEN: GroupPermissions = { addMembers: 'members', sendMessages: 'members', editInfo: 'members', pinMessages: 'members' }

interface ErrorBody {
  error: { code: string, message: string, requestId: string }
}

function basic(aci: string, deviceId: number, password: string): string {
  return `Basic ${Buffer.from(`${aci}.${deviceId}:${password}`).toString('base64')}`
}

/** A clock that never moves, so every request below is "inside one minute" by construction. */
function frozenClock(): () => number {
  const t = Date.now()
  return () => t
}

/**
 * The app's own NOT_FOUND envelope. Fastify answers an unregistered route with
 * 404 too, so a status-only assertion would pass before the route existed.
 */
function expectAppNotFound(res: LightMyRequestResponse, message: string): void {
  expect(res.statusCode, res.body).toBe(404)
  const body = res.json() as ErrorBody
  expect(body.error.code).toBe('NOT_FOUND')
  expect(body.error.message).toBe(message)
}

describe.skipIf(testDbUrl === undefined)(DB_SUITE, () => {
  const schema = 'msgr_test_group_disband_routes'
  let pool: Pool
  let passwordHash: string
  let app: FastifyInstance | undefined

  beforeAll(async () => {
    await resetSchema(schema)
    pool = scratchPool(schema)
    await runMigrations(pool)
    passwordHash = await hashCode(PASSWORD, Number(TEST_ENV['ARGON2_MEMORY_KIB']))
  })

  afterAll(async () => {
    await pool.end()
  })

  beforeEach(async () => {
    await pool.query('TRUNCATE registration_sessions, messages, groups, accounts CASCADE')
    app = buildApp(testConfig({ RATE_LIMIT_PER_MIN: '100000' }), {
      logStream: new LogCapture(),
      accounts: { pool, now: frozenClock() },
      push: { senders: { apns: new LogPushSender('apns'), fcm: new LogPushSender('fcm'), 'apns-voip': new LogPushSender('apns-voip') } },
    })
  })

  afterEach(async () => {
    await app?.close()
    app = undefined
  })

  /** An account with one device (registration id 1) sharing PASSWORD. */
  async function account(): Promise<string> {
    const aci = randomUUID()
    await pool.query('INSERT INTO accounts (aci, number_hash) VALUES ($1, $2)', [aci, randomBytes(32)])
    await pool.query(
      'INSERT INTO devices (aci, device_id, password_hash, registration_id) VALUES ($1, 1, $2, 1)',
      [aci, passwordHash],
    )
    return aci
  }

  async function inject(
    method: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE',
    url: string,
    caller: string,
    payload?: object,
    deviceId = 1,
  ): Promise<LightMyRequestResponse> {
    if (app === undefined) throw new Error('no app')
    return app.inject({ method, url, headers: { authorization: basic(caller, deviceId, PASSWORD) }, ...(payload === undefined ? {} : { payload }) })
  }

  interface Fixture {
    id: string
    admin: string
    member: string
    pending: string
    linkId: string
  }

  /** A group with rows in all three tables: admin, member, a pending joiner and a live invite link. */
  async function fixture(): Promise<Fixture> {
    const admin = await account()
    const member = await account()
    const pending = await account()
    const created = await inject('POST', GROUPS, admin, {
      members: [{ aci: member, role: 'member' }],
      stateCiphertext: randomBytes(64).toString('base64'),
      permissions: OPEN,
      inviteLinkApproval: true,
    })
    expect(created.statusCode, created.body).toBe(200)
    const { id } = created.json() as { id: string }
    const minted = await inject('POST', `${GROUPS}/${id}/invite-link`, admin)
    expect(minted.statusCode).toBe(200)
    const { linkId } = minted.json() as { linkId: string }
    const joined = await inject('POST', `${GROUPS}/join/${linkId}`, pending)
    expect(joined.json()).toMatchObject({ role: 'pending' })
    return { id, admin, member, pending, linkId }
  }

  async function count(table: 'groups' | 'group_members' | 'group_invite_links', id: string): Promise<number> {
    const column = table === 'groups' ? 'id' : 'group_id'
    const { rows } = await pool.query<{ n: number }>(`SELECT count(*)::int AS n FROM ${table} WHERE ${column} = $1`, [id])
    return rows[0]?.n ?? -1
  }

  async function counts(id: string): Promise<[number, number, number]> {
    return [await count('groups', id), await count('group_members', id), await count('group_invite_links', id)]
  }

  it('MSGR-33.1 AC1: an admin\'s DELETE is 204 and the groups, group_members and group_invite_links rows are gone', async () => {
    const g = await fixture()
    expect(await counts(g.id)).toEqual([1, 3, 1])

    const res = await inject('DELETE', `${GROUPS}/${g.id.toUpperCase()}`, g.admin)
    expect(res.statusCode, res.body).toBe(204)
    expect(res.body).toBe('')
    expect(await count('groups', g.id)).toBe(0)
    expect(await count('group_members', g.id)).toBe(0)
    expect(await count('group_invite_links', g.id)).toBe(0)
  })

  it('keeps an offline member’s disband pending until that device acknowledges the deletion', async () => {
    const g = await fixture()
    const path = '/v1/conversation-disbands'
    expect((await inject('DELETE', `${GROUPS}/${g.id}`, g.admin)).statusCode).toBe(204)
    const pending = await inject('GET', path, g.member)
    expect(pending.statusCode, pending.body).toBe(200)
    const { events } = pending.json() as { events: { id: string }[] }
    expect(events).toEqual([expect.objectContaining({ kind: 'group', target: g.id })])
    const event = events[0]!
    expect((await inject('DELETE', `${path}/${event.id}`, await account())).statusCode).toBe(204)
    expect((await inject('GET', path, g.member)).json()).toEqual({ events })
    expect((await inject('DELETE', `${path}/${event.id}`, g.member)).statusCode).toBe(204)
    expect((await inject('GET', path, g.member)).json()).toEqual({ events: [] })
  })

  it('delivers a 1:1 disband only to the caller and the named peer, with their corresponding chat targets', async () => {
    const caller = await account()
    const peer = await account()
    const path = '/v1/conversation-disbands'
    const result = await inject('POST', `${path}/direct`, caller, { peer })
    expect(result.statusCode, result.body).toBe(200)
    expect(result.json()).toMatchObject({ kind: 'direct', target: peer, cutoff: expect.any(Number) })
    expect((await inject('GET', path, caller)).json()).toEqual({ events: [result.json()] })
    expect((await inject('GET', path, peer)).json()).toMatchObject({ events: [{ kind: 'direct', target: caller }] })
    expect((await inject('GET', path, await account())).json()).toEqual({ events: [] })
    expect((await inject('POST', `${path}/direct`, caller, { peer: caller })).statusCode).toBe(400)
  })

  it('requires device authentication to create, fetch or acknowledge a disband', async () => {
    const path = '/v1/conversation-disbands'
    const client = app!
    expect((await client.inject({ method: 'POST', url: `${path}/direct`, payload: { peer: randomUUID() } })).statusCode).toBe(401)
    expect((await client.inject({ method: 'GET', url: path })).statusCode).toBe(401)
    expect((await client.inject({ method: 'DELETE', url: `${path}/${randomUUID()}` })).statusCode).toBe(401)
  })

  it('returns a local wipe for a closed peer account without retaining a queue entry for that account', async () => {
    const caller = await account()
    const peer = randomUUID()
    const path = '/v1/conversation-disbands'
    const result = await inject('POST', `${path}/direct`, caller, { peer })
    expect(result.statusCode, result.body).toBe(200)
    expect(result.json()).toMatchObject({ kind: 'direct', target: peer })
    expect((await inject('GET', path, caller)).json()).toEqual({ events: [] })
  })

  it('keeps the newest disband separately on each device when a stale acknowledgement arrives', async () => {
    const caller = await account()
    const peer = await account()
    await pool.query(
      'INSERT INTO devices (aci, device_id, password_hash, registration_id) VALUES ($1, 2, $2, 1)',
      [peer, passwordHash],
    )
    const path = '/v1/conversation-disbands'
    const first = await inject('POST', `${path}/direct`, caller, { peer })
    const second = await inject('POST', `${path}/direct`, caller, { peer })
    expect(first.statusCode).toBe(200)
    expect(second.statusCode).toBe(200)
    const { id: old } = first.json() as { id: string }
    const { id: current, cutoff } = second.json() as { id: string, cutoff: number }
    expect(current).not.toBe(old)
    const expected = { events: [{ id: current, kind: 'direct', target: caller, cutoff }] }
    expect((await inject('DELETE', `${path}/${old}`, peer)).statusCode).toBe(204)
    expect((await inject('GET', path, peer)).json()).toEqual(expected)
    expect((await inject('DELETE', `${path}/${current}`, peer)).statusCode).toBe(204)
    expect((await inject('GET', path, peer)).json()).toEqual({ events: [] })
    expect((await inject('GET', path, peer, undefined, 2)).json()).toEqual(expected)
  })

  it.each(['direct', 'group'] as const)('a %s disband survives a linked device unlinking during fanout', async (kind) => {
    const g = await fixture()
    const path = '/v1/conversation-disbands'
    await pool.query(
      'INSERT INTO devices (aci, device_id, password_hash, registration_id) VALUES ($1, 2, $2, 1)',
      [g.member, passwordHash],
    )
    const unlink = await pool.connect()
    try {
      await unlink.query('BEGIN')
      await unlink.query('DELETE FROM devices WHERE aci = $1 AND device_id = 2', [g.member])
      const { rows: [backend] } = await unlink.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')
      const request = kind === 'direct'
        ? inject('POST', `${path}/direct`, g.admin, { peer: g.member })
        : inject('DELETE', `${GROUPS}/${g.id}`, g.admin)
      const deadline = Date.now() + 5_000
      for (;;) {
        const { rowCount } = await pool.query(
          "SELECT 1 FROM pg_stat_activity WHERE $1 = ANY (pg_blocking_pids(pid)) AND starts_with(query, 'INSERT INTO conversation_disbands')",
          [backend!.pid],
        )
        if (rowCount === 1) break
        if (Date.now() >= deadline) throw new Error('disband did not reach the locked device')
        await delay(25)
      }
      await unlink.query('COMMIT')
      const result = await request
      expect(result.statusCode, result.body).toBe(kind === 'direct' ? 200 : 204)
      expect((await inject('GET', path, g.member)).json()).toMatchObject({
        events: [{ kind, target: kind === 'direct' ? g.admin : g.id }],
      })
    } finally {
      await unlink.query('ROLLBACK')
      unlink.release()
    }
  })

  it.each(['member', 'pending'] as const)('MSGR-33.1 AC2: a %s caller\'s DELETE is 403 and every row is unchanged', async (who) => {
    const g = await fixture()
    const before = await counts(g.id)
    const res = await inject('DELETE', `${GROUPS}/${g.id}`, g[who])
    expect(res.statusCode, res.body).toBe(403)
    expect((res.json() as ErrorBody).error.code).toBe('FORBIDDEN')
    expect(await counts(g.id)).toEqual(before)
    expect(before).toEqual([1, 3, 1])
    expect((await inject('GET', '/v1/conversation-disbands', g.member)).json()).toEqual({ events: [] })
  })

  it('MSGR-33.1 AC2: a caller off the roster is 403 like a member, and nothing changes', async () => {
    const g = await fixture()
    const res = await inject('DELETE', `${GROUPS}/${g.id}`, await account())
    expect(res.statusCode).toBe(403)
    expect(await counts(g.id)).toEqual([1, 3, 1])
  })

  it('MSGR-33.1 AC2: an unknown id is the app\'s 404 NOT_FOUND', async () => {
    const g = await fixture()
    expectAppNotFound(await inject('DELETE', `${GROUPS}/${randomUUID()}`, g.admin), 'no such group')
    expect(await counts(g.id)).toEqual([1, 3, 1])
  })

  describe('MSGR-33.1 AC3: after a disband every group route answers 404', () => {
    let g: Fixture

    beforeEach(async () => {
      g = await fixture()
      expect((await inject('DELETE', `${GROUPS}/${g.id}`, g.admin)).statusCode).toBe(204)
    })

    it('GET /v1/groups/{id}', async () => {
      expectAppNotFound(await inject('GET', `${GROUPS}/${g.id}`, g.admin), 'no such group')
    })

    it('PATCH /v1/groups/{id}', async () => {
      expectAppNotFound(await inject('PATCH', `${GROUPS}/${g.id}`, g.admin, { revision: 2, inviteLinkApproval: false }), 'no such group')
    })

    it('PUT /v1/groups/{id}/messages', async () => {
      const payload = {
        timestamp: 1_700_000_000_123,
        messages: [{ destinationAci: g.member, destinationDeviceId: 1, destinationRegistrationId: 1, type: 'ciphertext', content: 'AAAA' }],
      }
      expectAppNotFound(await inject('PUT', `${GROUPS}/${g.id}/messages`, g.admin, payload), 'no such group')
    })

    it('POST /v1/groups/{id}/invite-link', async () => {
      expectAppNotFound(await inject('POST', `${GROUPS}/${g.id}/invite-link`, g.admin), 'no such group')
    })

    it('POST /v1/groups/join/{linkId} through the link minted before the disband', async () => {
      expectAppNotFound(await inject('POST', `${GROUPS}/join/${g.linkId}`, await account()), 'no such invite link')
    })

    it('a second DELETE', async () => {
      expectAppNotFound(await inject('DELETE', `${GROUPS}/${g.id}`, g.admin), 'no such group')
    })
  })

  it('group-tagged envelopes already queued for a member stay in its mailbox after the disband', async () => {
    const g = await fixture()
    const sent = await inject('PUT', `${GROUPS}/${g.id}/messages`, g.admin, {
      timestamp: 1_700_000_000_123,
      messages: [{ destinationAci: g.member, destinationDeviceId: 1, destinationRegistrationId: 1, type: 'ciphertext', content: 'AAAA' }],
    })
    expect(sent.statusCode, sent.body).toBe(200)
    expect((await inject('DELETE', `${GROUPS}/${g.id}`, g.admin)).statusCode).toBe(204)

    const pulled = await inject('GET', '/v1/messages', g.member)
    const items = (pulled.json() as { messages: { groupId?: string }[] }).messages
    expect(items).toHaveLength(1)
    expect(items[0]?.groupId).toBe(g.id)
  })
})

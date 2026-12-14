import { randomBytes, randomUUID } from 'node:crypto'
import pg from 'pg'
import type { Pool } from 'pg'
import type { FastifyInstance, LightMyRequestResponse } from 'fastify'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { hashCode } from '../crypto/code-hash.js'
import { runMigrations } from '../db/migrate.js'
import { MailboxNotifier } from '../messages/notifier.js'
import type { WakeKind } from '../messages/notifier.js'
import { LogPushSender } from '../push/push-sender.js'
import { buildApp } from '../server/app.js'
import { LogCapture } from '../testing/log-capture.js'
import { TEST_ENV, announceDbSkip, resetSchema, scratchPool, testConfig, testDbUrl } from '../testing/fixtures.js'
import { MAX_GROUP_MEMBERS, MAX_STATE_CIPHERTEXT_BYTES } from './group-store.js'
import type { GroupPermissions } from './group-store.js'

const DB_SUITE = 'group routes (database: MSGR_TEST_DATABASE_URL)'
announceDbSkip(DB_SUITE)

const GROUPS = '/v1/groups'
const PASSWORD = 'device-password-0123456789abcdef'

const OPEN: GroupPermissions = { addMembers: 'members', sendMessages: 'members', editInfo: 'members', pinMessages: 'members' }

interface ErrorBody {
  error: { code: string, message: string, requestId: string }
}

interface Address {
  aci: string
  deviceId: number
}

function basic(aci: string, deviceId: number, password: string): string {
  return `Basic ${Buffer.from(`${aci}.${deviceId}:${password}`).toString('base64')}`
}

/** A clock that never moves, so every request below is "inside one minute" by construction. */
function frozenClock(): () => number {
  const t = Date.now()
  return () => t
}

/** A base64 stateCiphertext decoding to exactly n bytes. */
function state(n = 64): string {
  return randomBytes(n).toString('base64')
}

let app: FastifyInstance | undefined

afterEach(async () => {
  await app?.close()
  app = undefined
})

describe('group routes: wiring, auth and schema before any database work (no database)', () => {
  // Never connects: every request below is refused before a store call.
  let idlePool: Pool

  beforeAll(() => {
    idlePool = new pg.Pool({ connectionString: 'postgres://nobody@127.0.0.1:1/none' })
  })

  afterAll(async () => {
    await idlePool.end()
  })

  function withIdlePool(): FastifyInstance {
    return buildApp(testConfig(), { logStream: new LogCapture(), accounts: { pool: idlePool } })
  }

  const id = randomUUID()
  const createBody = { members: [], stateCiphertext: state(), permissions: OPEN }

  it('registers every group route behind device auth', async () => {
    app = withIdlePool()
    const requests = [
      { method: 'POST', url: GROUPS, payload: createBody },
      { method: 'GET', url: `${GROUPS}/${id}` },
      { method: 'PATCH', url: `${GROUPS}/${id}`, payload: { revision: 1, inviteLinkApproval: true } },
      // MSGR-33.1 AC4: no credential -> 401, refused before any store call (the idle pool never connects).
      { method: 'DELETE', url: `${GROUPS}/${id}` },
      { method: 'PUT', url: `${GROUPS}/${id}/messages`, payload: { timestamp: 1, messages: [{ destinationAci: id, destinationDeviceId: 1, destinationRegistrationId: 1, type: 'ciphertext', content: 'AA==' }] } },
      { method: 'POST', url: `${GROUPS}/${id}/invite-link` },
      { method: 'POST', url: `${GROUPS}/join/${'ab'.repeat(16)}` },
    ] as const
    for (const request of requests) {
      expect((await app.inject(request)).statusCode, `${request.method} ${request.url}`).toBe(401)
    }
  })

  it('does not register them on the healthz-only app', async () => {
    app = buildApp(testConfig(), { logStream: new LogCapture() })
    expect((await app.inject({ method: 'GET', url: `${GROUPS}/${id}` })).statusCode).toBe(404)
  })

  const bigMembers = Array.from({ length: MAX_GROUP_MEMBERS + 1 }, () => ({ aci: randomUUID(), role: 'member' }))
  const entry = { destinationAci: id, destinationDeviceId: 1, destinationRegistrationId: 1, type: 'ciphertext', content: 'AAAA' }

  it.each([
    ['POST', 'an unknown body key', GROUPS, { ...createBody, name: 'plaintext name' }],
    ['POST', 'a missing permission key', GROUPS, { ...createBody, permissions: { addMembers: 'admins', sendMessages: 'members', editInfo: 'members' } }],
    ['POST', 'a bad permission value', GROUPS, { ...createBody, permissions: { ...OPEN, editInfo: 'everyone' } }],
    ['POST', 'role pending at creation', GROUPS, { ...createBody, members: [{ aci: randomUUID(), role: 'pending' }] }],
    ['POST', 'a non-uuid member aci', GROUPS, { ...createBody, members: [{ aci: 'not-an-aci', role: 'member' }] }],
    ['POST', `more than ${MAX_GROUP_MEMBERS} members`, GROUPS, { ...createBody, members: bigMembers }],
    ['POST', 'a query string', `${GROUPS}?x=1`, createBody],
    ['GET', 'a non-uuid group id', `${GROUPS}/not-a-group`, undefined],
    ['PATCH', 'a body with only revision', `${GROUPS}/${id}`, { revision: 1 }],
    ['PATCH', 'a body without revision', `${GROUPS}/${id}`, { inviteLinkApproval: true }],
    ['PATCH', 'an owner role', `${GROUPS}/${id}`, { revision: 1, members: [{ aci: id, role: 'owner' }] }],
    ['PUT', 'an entry without destinationAci', `${GROUPS}/${id}/messages`, { timestamp: 1, messages: [{ ...entry, destinationAci: undefined }] }],
    ['PUT', 'an empty batch', `${GROUPS}/${id}/messages`, { timestamp: 1, messages: [] }],
    ['POST', 'a short link id', `${GROUPS}/join/${'ab'.repeat(15)}`, undefined],
    ['POST', 'a non-hex link id', `${GROUPS}/join/${'zz'.repeat(16)}`, undefined],
  ] as const)('%s rejects %s with 400 before auth', async (method, _what, url, payload) => {
    app = withIdlePool()
    const res = await app.inject({ method, url, ...(payload === undefined ? {} : { payload }) })
    expect(res.statusCode).toBe(400)
    expect((res.json() as ErrorBody).error.code).toBe('VALIDATION_FAILED')
  })
})

describe.skipIf(testDbUrl === undefined)(DB_SUITE, () => {
  const schema = 'msgr_test_group_routes'
  let pool: Pool
  let passwordHash: string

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
  })

  /** An account whose devices (id -> registrationId) are written directly. Every device shares PASSWORD. */
  async function account(devices: Record<number, number> = { 1: 1 }): Promise<string> {
    const aci = randomUUID()
    await pool.query('INSERT INTO accounts (aci, number_hash) VALUES ($1, $2)', [aci, randomBytes(32)])
    for (const [deviceId, registrationId] of Object.entries(devices)) {
      await pool.query(
        'INSERT INTO devices (aci, device_id, password_hash, registration_id) VALUES ($1, $2, $3, $4)',
        [aci, Number(deviceId), passwordHash, registrationId],
      )
    }
    return aci
  }

  function appWith(capture = new LogCapture(), mailbox?: MailboxNotifier): FastifyInstance {
    return buildApp(testConfig({ RATE_LIMIT_PER_MIN: '100000' }), {
      logStream: capture,
      ...(mailbox === undefined ? {} : { mailbox }),
      accounts: { pool, now: frozenClock() },
      push: { senders: { apns: new LogPushSender('apns'), fcm: new LogPushSender('fcm'), 'apns-voip': new LogPushSender('apns-voip') } },
    })
  }

  function as(aci: string, deviceId = 1): { authorization: string } {
    return { authorization: basic(aci, deviceId, PASSWORD) }
  }

  async function inject(
    method: 'GET' | 'POST' | 'PATCH' | 'PUT',
    url: string,
    caller: string,
    payload?: object,
    deviceId = 1,
  ): Promise<LightMyRequestResponse> {
    if (app === undefined) throw new Error('no app')
    return app.inject({ method, url, headers: as(caller, deviceId), ...(payload === undefined ? {} : { payload }) })
  }

  async function create(
    creator: string,
    members: { aci: string, role: 'admin' | 'member' }[],
    extra: { permissions?: GroupPermissions, inviteLinkApproval?: boolean, stateCiphertext?: string } = {},
  ): Promise<string> {
    const res = await inject('POST', GROUPS, creator, {
      members,
      stateCiphertext: extra.stateCiphertext ?? state(),
      permissions: extra.permissions ?? OPEN,
      ...(extra.inviteLinkApproval === undefined ? {} : { inviteLinkApproval: extra.inviteLinkApproval }),
    })
    expect(res.statusCode, res.body).toBe(200)
    const body = res.json() as { id: string, revision: number }
    expect(body.revision).toBe(1)
    return body.id
  }

  async function roster(groupId: string): Promise<{ aci: string, role: string }[]> {
    const { rows } = await pool.query<{ aci: string, role: string }>(
      'SELECT aci, role FROM group_members WHERE group_id = $1 ORDER BY aci',
      [groupId],
    )
    return rows
  }

  async function revision(groupId: string): Promise<number | undefined> {
    const { rows } = await pool.query<{ revision: number }>('SELECT revision FROM groups WHERE id = $1', [groupId])
    return rows[0]?.revision
  }

  /** The envelope list for a group batch: one per (aci, device) -> registration id. */
  function batch(targets: [string, number, number][], type = 'ciphertext'): object {
    return {
      timestamp: 1_700_000_000_123,
      messages: targets.map(([destinationAci, destinationDeviceId, destinationRegistrationId]) => ({
        destinationAci,
        destinationDeviceId,
        destinationRegistrationId,
        type,
        content: randomBytes(24).toString('base64'),
      })),
    }
  }

  async function groupRows(groupId: string, aci?: string): Promise<number> {
    const { rows } = await pool.query<{ n: number }>(
      'SELECT count(*)::int AS n FROM messages WHERE group_id = $1 AND ($2::uuid IS NULL OR destination_aci = $2)',
      [groupId, aci ?? null],
    )
    return rows[0]?.n ?? -1
  }

  function sorted(list: Address[]): Address[] {
    return [...list].sort((x, y) => (x.aci < y.aci ? -1 : x.aci > y.aci ? 1 : x.deviceId - y.deviceId))
  }

  it('MSGR-6.1 AC1: with addMembers admins, a member\'s PATCH adding someone is 403 and the roster is unchanged', async () => {
    app = appWith()
    const a = await account()
    const b = await account()
    const c = await account()
    const g = await create(a, [{ aci: b, role: 'member' }], { permissions: { ...OPEN, addMembers: 'admins' } })
    const before = await roster(g)
    const add = { revision: 1, members: [{ aci: a, role: 'admin' }, { aci: b, role: 'member' }, { aci: c, role: 'member' }] }

    const res = await inject('PATCH', `${GROUPS}/${g}`, b, add)
    expect(res.statusCode).toBe(403)
    expect((res.json() as ErrorBody).error.code).toBe('FORBIDDEN')
    expect(await roster(g)).toEqual(before)
    expect(before.map((m) => m.aci).sort()).toEqual([a, b].sort())
    expect(await revision(g)).toBe(1)
    const read = await inject('GET', `${GROUPS}/${g}`, a)
    expect((read.json() as { members: unknown[] }).members).toHaveLength(2)

    // Control: the admin's identical PATCH is allowed, so the 403 above was the permission check.
    const ok = await inject('PATCH', `${GROUPS}/${g}`, a, add)
    expect(ok.statusCode).toBe(200)
    expect(ok.json()).toEqual({ revision: 2 })
    expect((await roster(g)).map((m) => m.aci).sort()).toEqual([a, b, c].sort())
  })

  it('MSGR-6.1 AC2: a PATCH with a stale revision is 409 carrying the current revision, and nothing changes', async () => {
    app = appWith()
    const a = await account()
    const b = await account()
    const g = await create(a, [{ aci: b, role: 'member' }])
    expect((await inject('PATCH', `${GROUPS}/${g}`, a, { revision: 1, stateCiphertext: state(10) })).json()).toEqual({ revision: 2 })
    const { rows: before } = await pool.query('SELECT revision, state_ciphertext FROM groups WHERE id = $1', [g])
    const rosterBefore = await roster(g)

    const stale = await inject('PATCH', `${GROUPS}/${g}`, a, { revision: 1, stateCiphertext: state(20), members: [{ aci: a, role: 'admin' }] })
    expect(stale.statusCode).toBe(409)
    const body = stale.json() as ErrorBody & { revision: number }
    expect(body.error.code).toBe('REVISION_MISMATCH')
    expect(body.revision).toBe(2)
    const { rows: after } = await pool.query('SELECT revision, state_ciphertext FROM groups WHERE id = $1', [g])
    expect(after).toEqual(before)
    expect(await roster(g)).toEqual(rosterBefore)

    // A stale revision that is ALSO a forbidden change answers 409: the revision is checked first.
    const both = await inject('PATCH', `${GROUPS}/${g}`, b, { revision: 1, permissions: { ...OPEN, sendMessages: 'admins' } })
    expect(both.statusCode).toBe(409)
  })

  it('MSGR-1.14: two PATCHes racing on the same revision: exactly one wins, the other is 409 carrying the winner\'s revision', async () => {
    app = appWith()
    const a = await account()
    const b = await account()
    const g = await create(a, [{ aci: b, role: 'member' }])
    const [first, second] = await Promise.all([
      inject('PATCH', `${GROUPS}/${g}`, a, { revision: 1, stateCiphertext: state(11) }),
      inject('PATCH', `${GROUPS}/${g}`, b, { revision: 1, stateCiphertext: state(12) }),
    ])
    const statuses = [first.statusCode, second.statusCode].sort()
    expect(statuses).toEqual([200, 409])
    const winner = first.statusCode === 200 ? first : second
    const loser = first.statusCode === 200 ? second : first
    expect(winner.json()).toEqual({ revision: 2 })
    const body = loser.json() as ErrorBody & { revision: number }
    expect(body.error.code).toBe('REVISION_MISMATCH')
    expect(body.revision).toBe(2)
    expect(await revision(g)).toBe(2)
  })

  it('MSGR-1.14: GET is 404 for an unknown group and 403 FORBIDDEN for an account outside the roster', async () => {
    app = appWith()
    const a = await account()
    const outsider = await account()
    const g = await create(a, [])
    expect((await inject('GET', `${GROUPS}/${randomUUID()}`, a)).statusCode).toBe(404)
    const res = await inject('GET', `${GROUPS}/${g}`, outsider)
    expect(res.statusCode).toBe(403)
    expect((res.json() as ErrorBody).error.code).toBe('FORBIDDEN')
    const own = await inject('GET', `${GROUPS}/${g}`, a)
    expect(own.statusCode).toBe(200)
    expect(Object.keys(own.json() as object)).toEqual(['id', 'revision', 'members', 'permissions', 'stateCiphertext', 'inviteLinkApproval', 'blockScreenshotters'])
  })

  it('a PATCH that leaves the group as it is answers 400 and keeps the revision', async () => {
    app = appWith()
    const a = await account()
    const b = await account()
    const g = await create(a, [{ aci: b, role: 'member' }])
    const res = await inject('PATCH', `${GROUPS}/${g}`, b, { revision: 1, permissions: OPEN, inviteLinkApproval: false })
    expect(res.statusCode).toBe(400)
    expect((res.json() as ErrorBody).error.code).toBe('VALIDATION_FAILED')
    expect(await revision(g)).toBe(1)
  })

  it('MSGR-5.16-SERVER: a group typing indicator is stored for every member but asks no wake; a group message wakes each mailbox', async () => {
    const kinds: Array<{ aci: string, deviceId: number, kind: WakeKind }> = []
    const mailbox = new class extends MailboxNotifier {
      override notify(aci: string, deviceId: number, onError?: (err: unknown) => void, kind: WakeKind = 'ordinary'): void {
        kinds.push({ aci, deviceId, kind })
        super.notify(aci, deviceId, onError, kind)
      }
    }()
    app = appWith(new LogCapture(), mailbox)
    const a = await account({ 1: 11 })
    const b = await account({ 1: 21, 2: 22 })
    const g = await create(a, [{ aci: b, role: 'member' }])
    const targets: [string, number, number][] = [[b, 1, 21], [b, 2, 22]]

    expect((await inject('PUT', `${GROUPS}/${g}/messages`, a, batch(targets, 'typing'))).statusCode).toBe(200)
    expect(await groupRows(g)).toBe(2)
    expect(kinds.map((k) => k.kind)).toEqual(['none', 'none'])
    kinds.length = 0
    expect((await inject('PUT', `${GROUPS}/${g}/messages`, a, batch(targets))).statusCode).toBe(200)
    // MSGR-1.17-SERVER: a group ciphertext is the alertable kind.
    expect(sorted(kinds)).toEqual([{ aci: b, deviceId: 1, kind: 'alertable' }, { aci: b, deviceId: 2, kind: 'alertable' }])
  })

  it('MSGR-23.1-SERVER: a group story fanned out to three member devices expires 24 h after storage on every row and wakes each in the background', async () => {
    const kinds: Array<{ aci: string, deviceId: number, kind: WakeKind }> = []
    const mailbox = new class extends MailboxNotifier {
      override notify(aci: string, deviceId: number, onError?: (err: unknown) => void, kind: WakeKind = 'ordinary'): void {
        kinds.push({ aci, deviceId, kind })
        super.notify(aci, deviceId, onError, kind)
      }
    }()
    app = appWith(new LogCapture(), mailbox)
    const a = await account({ 1: 11 })
    const b = await account({ 1: 21, 2: 22 })
    const c = await account({ 1: 31 })
    const g = await create(a, [{ aci: b, role: 'member' }, { aci: c, role: 'member' }])
    const targets: [string, number, number][] = [[b, 1, 21], [b, 2, 22], [c, 1, 31]]

    const sent = await inject('PUT', `${GROUPS}/${g}/messages`, a, batch(targets, 'story'))
    expect(sent.statusCode, sent.body).toBe(200)
    const { rows } = await pool.query<{ type: number, day: boolean }>(
      `SELECT type, expires_at = server_timestamp + interval '24 hours' AS day FROM messages WHERE group_id = $1`,
      [g],
    )
    expect(rows).toEqual([{ type: 7, day: true }, { type: 7, day: true }, { type: 7, day: true }])
    expect(sorted(kinds)).toEqual(sorted(targets.map(([aci, deviceId]) => ({ aci, deviceId, kind: 'ordinary' as WakeKind }))))
  })

  it('MSGR-6.1 AC3: a 3-member group with 5 devices total and a batch addressing all 5 stores 5 envelopes; a removed member gets none of the next', async () => {
    // A sends from its only device; addressing the sending device is optional
    // (leaving it out is valid too), so "all 5 devices" includes A's own.
    app = appWith()
    const a = await account({ 1: 11 })
    const b = await account({ 1: 21, 2: 22 })
    const c = await account({ 1: 31, 2: 32 })
    const g = await create(a, [{ aci: b, role: 'member' }, { aci: c, role: 'member' }])
    const all: [string, number, number][] = [[a, 1, 11], [b, 1, 21], [b, 2, 22], [c, 1, 31], [c, 2, 32]]

    const sent = await inject('PUT', `${GROUPS}/${g}/messages`, a, batch(all))
    expect(sent.statusCode, sent.body).toBe(200)
    expect(sent.json()).toEqual({})
    expect(await groupRows(g)).toBe(5)
    const pulled = await inject('GET', '/v1/messages', b, undefined, 2)
    const items = (pulled.json() as { messages: { groupId?: string, sourceAci: string }[] }).messages
    expect(items).toHaveLength(1)
    expect(items[0]?.groupId).toBe(g)
    expect(items[0]?.sourceAci).toBe(a)

    // Control: the same batch without the sending device is valid as well.
    const withoutSender = await inject('PUT', `${GROUPS}/${g}/messages`, a, batch(all.slice(1)))
    expect(withoutSender.statusCode, withoutSender.body).toBe(200)
    expect(await groupRows(g)).toBe(9)

    // A removes C.
    const removed = await inject('PATCH', `${GROUPS}/${g}`, a, { revision: 1, members: [{ aci: a, role: 'admin' }, { aci: b, role: 'member' }] })
    expect(removed.statusCode).toBe(200)
    // A batch still addressing C is refused, naming C's devices as extra; nothing is stored.
    const stale = await inject('PUT', `${GROUPS}/${g}/messages`, a, batch(all))
    expect(stale.statusCode).toBe(409)
    const mismatch = stale.json() as { missingDevices: Address[], extraDevices: Address[] }
    expect(mismatch.missingDevices).toEqual([])
    expect(mismatch.extraDevices).toEqual(sorted([{ aci: c, deviceId: 1 }, { aci: c, deviceId: 2 }]))
    expect(await groupRows(g)).toBe(9)

    const next = await inject('PUT', `${GROUPS}/${g}/messages`, a, batch(all.slice(0, 3)))
    expect(next.statusCode).toBe(200)
    expect(await groupRows(g, b)).toBe(6)
    expect(await groupRows(g, c)).toBe(4)
  })

  it('a group batch answers 404, 403 for a non-member, 409 for a missing device and 410 for a stale registration id', async () => {
    app = appWith()
    const a = await account({ 1: 11, 2: 12 })
    const b = await account({ 1: 21 })
    const outsider = await account({ 1: 41 })
    const g = await create(a, [{ aci: b, role: 'member' }])

    expect((await inject('PUT', `${GROUPS}/${randomUUID()}/messages`, a, batch([[b, 1, 21]]))).statusCode).toBe(404)
    const forbidden = await inject('PUT', `${GROUPS}/${g}/messages`, outsider, batch([[a, 1, 11], [a, 2, 12], [b, 1, 21]]))
    expect(forbidden.statusCode).toBe(403)
    expect((forbidden.json() as ErrorBody).error.code).toBe('FORBIDDEN')

    // A's other device is a member device too (own-device sync, as in 1:1).
    const missing = await inject('PUT', `${GROUPS}/${g}/messages`, a, batch([[b, 1, 21]]))
    expect(missing.statusCode).toBe(409)
    expect(missing.json()).toMatchObject({ missingDevices: [{ aci: a, deviceId: 2 }], extraDevices: [] })

    const stale = await inject('PUT', `${GROUPS}/${g}/messages`, a, batch([[a, 2, 12], [b, 1, 99]]))
    expect(stale.statusCode).toBe(410)
    expect(stale.json()).toMatchObject({ error: { code: 'STALE_DEVICES' }, staleDevices: [{ aci: b, deviceId: 1 }] })
    expect(await groupRows(g)).toBe(0)

    // A duplicate (aci, device) is a 400 before any store work.
    const dup = await inject('PUT', `${GROUPS}/${g}/messages`, a, batch([[a, 2, 12], [b, 1, 21], [b.toUpperCase(), 1, 21]]))
    expect(dup.statusCode).toBe(400)

    // A batch naming more distinct accounts than a group can hold is a 400
    // before the store takes any lock.
    const tooMany = Array.from({ length: MAX_GROUP_MEMBERS + 1 }, (): [string, number, number] => [randomUUID(), 1, 1])
    const wide = await inject('PUT', `${GROUPS}/${g}/messages`, a, batch(tooMany))
    expect(wide.statusCode).toBe(400)
    expect((wide.json() as ErrorBody).error.code).toBe('VALIDATION_FAILED')
  })

  it('MSGR-6.1 AC4: with approval on, a link joiner is pending, gets no fan-out, and is a member only after an admin approves', async () => {
    app = appWith()
    const a = await account({ 1: 11 })
    const b = await account({ 1: 21 })
    const d = await account({ 1: 51 })
    const g = await create(a, [{ aci: b, role: 'member' }], { inviteLinkApproval: true })
    const minted = await inject('POST', `${GROUPS}/${g}/invite-link`, a)
    expect(minted.statusCode).toBe(200)
    const { linkId } = minted.json() as { linkId: string }
    expect(linkId).toMatch(/^[0-9a-f]{32}$/)

    const joined = await inject('POST', `${GROUPS}/join/${linkId.toUpperCase()}`, d)
    expect(joined.statusCode).toBe(200)
    expect(joined.json()).toEqual({ id: g, role: 'pending', revision: 2 })

    // No fan-out to a pending joiner: the batch to the active members is complete without D.
    expect((await inject('PUT', `${GROUPS}/${g}/messages`, a, batch([[b, 1, 21]]))).statusCode).toBe(200)
    expect(await groupRows(g, d)).toBe(0)
    const toD = await inject('PUT', `${GROUPS}/${g}/messages`, a, batch([[b, 1, 21], [d, 1, 51]]))
    expect(toD.statusCode).toBe(409)
    expect(toD.json()).toMatchObject({ extraDevices: [{ aci: d, deviceId: 1 }] })
    // A pending joiner cannot send, read the group, or approve itself.
    expect((await inject('PUT', `${GROUPS}/${g}/messages`, d, batch([[a, 1, 11], [b, 1, 21]]))).statusCode).toBe(403)
    expect((await inject('GET', `${GROUPS}/${g}`, d)).statusCode).toBe(403)

    const approve = { revision: 2, members: [{ aci: a, role: 'admin' }, { aci: b, role: 'member' }, { aci: d, role: 'member' }] }
    expect((await inject('PATCH', `${GROUPS}/${g}`, d, approve)).statusCode).toBe(403)
    // A plain member cannot approve either, even with addMembers open to members.
    expect((await inject('PATCH', `${GROUPS}/${g}`, b, approve)).statusCode).toBe(403)
    expect(await roster(g)).toContainEqual({ aci: d, role: 'pending' })
    // The admin's GET shows the pending join to approve.
    const read = await inject('GET', `${GROUPS}/${g}`, a)
    expect((read.json() as { members: unknown[] }).members).toContainEqual({ aci: d, role: 'pending' })

    expect((await inject('PATCH', `${GROUPS}/${g}`, a, approve)).json()).toEqual({ revision: 3 })
    expect(await roster(g)).toContainEqual({ aci: d, role: 'member' })
    const withoutD = await inject('PUT', `${GROUPS}/${g}/messages`, a, batch([[b, 1, 21]]))
    expect(withoutD.statusCode).toBe(409)
    expect(withoutD.json()).toMatchObject({ missingDevices: [{ aci: d, deviceId: 1 }] })
    expect((await inject('PUT', `${GROUPS}/${g}/messages`, a, batch([[b, 1, 21], [d, 1, 51]]))).statusCode).toBe(200)
    expect(await groupRows(g, d)).toBe(1)
  })

  it('with approval off a link joiner is a member at once; a repeat join changes nothing; a re-mint revokes the old link', async () => {
    app = appWith()
    const a = await account()
    const d = await account()
    const e = await account()
    const g = await create(a, [])
    const first = (await inject('POST', `${GROUPS}/${g}/invite-link`, a)).json() as { linkId: string }
    expect((await inject('POST', `${GROUPS}/join/${first.linkId}`, d)).json()).toEqual({ id: g, role: 'member', revision: 2 })
    expect((await inject('POST', `${GROUPS}/join/${first.linkId}`, d)).json()).toEqual({ id: g, role: 'member', revision: 2 })
    // Only an admin mints.
    expect((await inject('POST', `${GROUPS}/${g}/invite-link`, d)).statusCode).toBe(403)
    const second = (await inject('POST', `${GROUPS}/${g}/invite-link`, a)).json() as { linkId: string }
    expect(second.linkId).not.toBe(first.linkId)
    const old = await inject('POST', `${GROUPS}/join/${first.linkId}`, e)
    expect(old.statusCode).toBe(404)
    expect((await inject('POST', `${GROUPS}/join/${second.linkId}`, e)).statusCode).toBe(200)
    // The link is stored only as its SHA-256.
    const { rows } = await pool.query<{ link_hash: Buffer }>('SELECT link_hash FROM group_invite_links WHERE group_id = $1', [g])
    expect(rows[0]?.link_hash.toString('hex')).not.toBe(second.linkId)
    expect(rows[0]?.link_hash).toHaveLength(32)
  })

  it(`a join into a group already holding ${MAX_GROUP_MEMBERS} rows is 409 GROUP_FULL`, async () => {
    app = appWith()
    const a = await account()
    const g = await create(a, [])
    const link = (await inject('POST', `${GROUPS}/${g}/invite-link`, a)).json() as { linkId: string }
    await pool.query(
      `WITH acc AS (
         INSERT INTO accounts (aci, number_hash)
         SELECT gen_random_uuid(), sha256(i::text::bytea) FROM generate_series(1, $2) AS i RETURNING aci
       )
       INSERT INTO group_members (group_id, aci, role) SELECT $1, aci, 'member' FROM acc`,
      [g, MAX_GROUP_MEMBERS - 1],
    )
    const res = await inject('POST', `${GROUPS}/join/${link.linkId}`, await account())
    expect(res.statusCode).toBe(409)
    expect((res.json() as ErrorBody).error.code).toBe('GROUP_FULL')
  })

  it('MSGR-6.1 AC5: a stateCiphertext of 64 KiB + 1 byte is 400 on create and on PATCH; exactly 64 KiB is accepted', async () => {
    app = appWith()
    const a = await account()
    const over = await inject('POST', GROUPS, a, { members: [], stateCiphertext: state(MAX_STATE_CIPHERTEXT_BYTES + 1), permissions: OPEN })
    expect(over.statusCode).toBe(400)
    expect((over.json() as ErrorBody).error.code).toBe('VALIDATION_FAILED')
    const { rows: none } = await pool.query('SELECT 1 FROM groups')
    expect(none).toEqual([])

    const g = await create(a, [], { stateCiphertext: state(MAX_STATE_CIPHERTEXT_BYTES) })
    const patch = await inject('PATCH', `${GROUPS}/${g}`, a, { revision: 1, stateCiphertext: state(MAX_STATE_CIPHERTEXT_BYTES + 1) })
    expect(patch.statusCode).toBe(400)
    expect(await revision(g)).toBe(1)
    const read = (await inject('GET', `${GROUPS}/${g}`, a)).json() as { stateCiphertext: string }
    expect(Buffer.from(read.stateCiphertext, 'base64')).toHaveLength(MAX_STATE_CIPHERTEXT_BYTES)
  })

  it('PATCH: 404 for an unknown group, 403 for a non-member, self-leave allowed, the last admin cannot leave members behind', async () => {
    app = appWith()
    const a = await account()
    const b = await account()
    const outsider = await account()
    const g = await create(a, [{ aci: b, role: 'member' }])
    expect((await inject('PATCH', `${GROUPS}/${randomUUID()}`, a, { revision: 1, inviteLinkApproval: true })).statusCode).toBe(404)
    expect((await inject('PATCH', `${GROUPS}/${g}`, outsider, { revision: 1, inviteLinkApproval: true })).statusCode).toBe(403)
    // A member may not change permissions or remove another member.
    expect((await inject('PATCH', `${GROUPS}/${g}`, b, { revision: 1, permissions: { ...OPEN, editInfo: 'admins' } })).statusCode).toBe(403)
    expect((await inject('PATCH', `${GROUPS}/${g}`, b, { revision: 1, members: [{ aci: b, role: 'member' }] })).statusCode).toBe(403)
    // The only admin leaving members behind is refused.
    const orphan = await inject('PATCH', `${GROUPS}/${g}`, a, { revision: 1, members: [{ aci: b, role: 'member' }] })
    expect(orphan.statusCode).toBe(400)
    // A member leaving is always allowed.
    expect((await inject('PATCH', `${GROUPS}/${g}`, b, { revision: 1, members: [{ aci: a, role: 'admin' }] })).json()).toEqual({ revision: 2 })
    expect(await roster(g)).toEqual([{ aci: a, role: 'admin' }])
    // The last member leaving deletes the group.
    expect((await inject('PATCH', `${GROUPS}/${g}`, a, { revision: 2, members: [] })).statusCode).toBe(200)
    expect(await revision(g)).toBeUndefined()
  })

  it('sendMessages admins: a plain member\'s group batch is 403', async () => {
    app = appWith()
    const a = await account({ 1: 11 })
    const b = await account({ 1: 21 })
    const g = await create(a, [{ aci: b, role: 'member' }], { permissions: { ...OPEN, sendMessages: 'admins' } })
    expect((await inject('PUT', `${GROUPS}/${g}/messages`, b, batch([[a, 1, 11]]))).statusCode).toBe(403)
    expect((await inject('PUT', `${GROUPS}/${g}/messages`, a, batch([[b, 1, 21]]))).statusCode).toBe(200)
  })

  it('a member that blocked the sender gets no row, and the sender gets the same 200 {}', async () => {
    app = appWith()
    const a = await account({ 1: 11 })
    const b = await account({ 1: 21 })
    const c = await account({ 1: 31 })
    const g = await create(a, [{ aci: b, role: 'member' }, { aci: c, role: 'member' }])
    await pool.query('INSERT INTO blocks (blocker_aci, blocked_aci) VALUES ($1, $2)', [c, a])
    const res = await inject('PUT', `${GROUPS}/${g}/messages`, a, batch([[b, 1, 21], [c, 1, 31]]))
    expect(res.statusCode).toBe(200)
    expect(res.json()).toEqual({})
    expect(await groupRows(g, b)).toBe(1)
    expect(await groupRows(g, c)).toBe(0)
  })

  it('POST /v1/groups: the creator is an admin whatever the body says, an unknown member is 400, a duplicate is 400', async () => {
    app = appWith()
    const a = await account()
    const b = await account()
    const g = await create(a, [{ aci: a, role: 'member' }, { aci: b.toUpperCase(), role: 'admin' }])
    expect(await roster(g)).toEqual([{ aci: a, role: 'admin' }, { aci: b, role: 'admin' }].sort((x, y) => (x.aci < y.aci ? -1 : 1)))
    const unknown = await inject('POST', GROUPS, a, { members: [{ aci: randomUUID(), role: 'member' }], stateCiphertext: state(), permissions: OPEN })
    expect(unknown.statusCode).toBe(400)
    const dup = await inject('POST', GROUPS, a, { members: [{ aci: b, role: 'member' }, { aci: b, role: 'admin' }], stateCiphertext: state(), permissions: OPEN })
    expect(dup.statusCode).toBe(400)
  })

  it('logs no group id, link id or ciphertext', async () => {
    const capture = new LogCapture()
    app = appWith(capture)
    const a = await account({ 1: 11 })
    const b = await account({ 1: 21 })
    const stateCiphertext = state(48)
    const g = await create(a, [{ aci: b, role: 'member' }], { stateCiphertext })
    const { linkId } = (await inject('POST', `${GROUPS}/${g}/invite-link`, a)).json() as { linkId: string }
    const body = batch([[b, 1, 21]]) as { messages: { content: string }[] }
    await inject('PUT', `${GROUPS}/${g}/messages`, a, body)
    await inject('GET', `${GROUPS}/${g}`, a)
    const logs = capture.raw.join('\n').toLowerCase()
    expect(logs).not.toContain(g)
    expect(logs).not.toContain(linkId)
    expect(logs).not.toContain(stateCiphertext.toLowerCase())
    expect(logs).not.toContain((body.messages[0]?.content ?? 'x').toLowerCase())
  })

  it('MSGR-6.1 AC6 (end to end): DELETE /v1/accounts/me leaves no group_members row and bumps each group\'s revision by one', async () => {
    app = appWith()
    const leaver = await account()
    const a = await account()
    const g1 = await create(a, [{ aci: leaver, role: 'member' }])
    const g2 = await create(leaver, [{ aci: a, role: 'admin' }])
    expect((await inject('PATCH', `${GROUPS}/${g2}`, a, { revision: 1, stateCiphertext: state() })).statusCode).toBe(200)
    const res = await app.inject({ method: 'DELETE', url: '/v1/accounts/me', headers: as(leaver) })
    expect(res.statusCode).toBe(204)
    const { rows } = await pool.query<{ n: number }>('SELECT count(*)::int AS n FROM group_members WHERE aci = $1', [leaver])
    expect(rows[0]?.n).toBe(0)
    expect(await revision(g1)).toBe(2)
    expect(await revision(g2)).toBe(3)
  })
})

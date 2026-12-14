import { randomBytes, randomUUID } from 'node:crypto'
import type { Pool } from 'pg'
import type { FastifyInstance, LightMyRequestResponse } from 'fastify'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { hashCode } from '../crypto/code-hash.js'
import { runMigrations } from '../db/migrate.js'
import { LogPushSender } from '../push/push-sender.js'
import { buildApp } from '../server/app.js'
import { LogCapture } from '../testing/log-capture.js'
import { TEST_ENV, announceDbSkip, resetSchema, scratchPool, testConfig, testDbUrl } from '../testing/fixtures.js'
import type { GroupPermissions } from './group-store.js'

// The admin-only blockScreenshotters flag (MSGR-33.18-SERVER), against Postgres:
// plaintext group metadata like inviteLinkApproval, returned by GET, settable
// by POST and PATCH, and refused with 403 for any non-admin whatever editInfo says.

const DB_SUITE = 'group screenshot flag routes (database: MSGR_TEST_DATABASE_URL)'
announceDbSkip(DB_SUITE)

const GROUPS = '/v1/groups'
const PASSWORD = 'device-password-0123456789abcdef'
const OPEN: GroupPermissions = { addMembers: 'members', sendMessages: 'members', editInfo: 'members', pinMessages: 'members' }

interface ErrorBody {
  error: { code: string, message: string, requestId: string }
}

interface GroupBody {
  revision: number
  blockScreenshotters?: unknown
}

function basic(aci: string, deviceId: number, password: string): string {
  return `Basic ${Buffer.from(`${aci}.${deviceId}:${password}`).toString('base64')}`
}

describe.skipIf(testDbUrl === undefined)(DB_SUITE, () => {
  const schema = 'msgr_test_group_screenshot_routes'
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
      accounts: { pool },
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
    method: 'GET' | 'POST' | 'PATCH',
    url: string,
    caller: string,
    payload?: object,
  ): Promise<LightMyRequestResponse> {
    if (app === undefined) throw new Error('no app')
    return app.inject({ method, url, headers: { authorization: basic(caller, 1, PASSWORD) }, ...(payload === undefined ? {} : { payload }) })
  }

  /** Create a group as `admin` (members listed as plain members) and return its id. */
  async function create(admin: string, members: readonly string[], extra: object = {}): Promise<string> {
    const res = await inject('POST', GROUPS, admin, {
      members: members.map((aci) => ({ aci, role: 'member' })),
      stateCiphertext: randomBytes(64).toString('base64'),
      permissions: OPEN,
      ...extra,
    })
    expect(res.statusCode, res.body).toBe(200)
    return (res.json() as { id: string }).id
  }

  async function read(id: string, caller: string): Promise<GroupBody> {
    const res = await inject('GET', `${GROUPS}/${id}`, caller)
    expect(res.statusCode, res.body).toBe(200)
    return res.json() as GroupBody
  }

  async function stored(id: string): Promise<{ block_screenshotters: boolean, revision: number, state_ciphertext: Buffer }> {
    const { rows } = await pool.query<{ block_screenshotters: boolean, revision: number, state_ciphertext: Buffer }>(
      'SELECT block_screenshotters, revision, state_ciphertext FROM groups WHERE id = $1',
      [id],
    )
    const row = rows[0]
    if (row === undefined) throw new Error('no such group row')
    return row
  }

  it('MSGR-33.18 AC1: a group created without blockScreenshotters reads back false', async () => {
    const admin = await account()
    const id = await create(admin, [])

    const body = await read(id, admin)
    expect(Object.hasOwn(body, 'blockScreenshotters')).toBe(true)
    expect(body.blockScreenshotters).toBe(false)
    expect(body.revision).toBe(1)
  })

  it('MSGR-33.18 AC1: a create with blockScreenshotters true reads back true at revision 1', async () => {
    const admin = await account()
    const id = await create(admin, [], { blockScreenshotters: true })

    const body = await read(id, admin)
    expect(body.blockScreenshotters).toBe(true)
    expect(body.revision).toBe(1)
  })

  it('MSGR-33.18 AC1: an admin PATCH sets it, GET returns it, and each change bumps the revision by one', async () => {
    const admin = await account()
    const id = await create(admin, [])

    const on = await inject('PATCH', `${GROUPS}/${id}`, admin, { revision: 1, blockScreenshotters: true })
    expect(on.statusCode, on.body).toBe(200)
    expect(on.json()).toEqual({ revision: 2 })
    const afterOn = await read(id, admin)
    expect(afterOn.blockScreenshotters).toBe(true)
    expect(afterOn.revision).toBe(2)
    expect(await stored(id)).toMatchObject({ block_screenshotters: true, revision: 2 })

    const off = await inject('PATCH', `${GROUPS}/${id}`, admin, { revision: 2, blockScreenshotters: false })
    expect(off.statusCode, off.body).toBe(200)
    expect(off.json()).toEqual({ revision: 3 })
    const afterOff = await read(id, admin)
    expect(afterOff.blockScreenshotters).toBe(false)
    expect(afterOff.revision).toBe(3)
  })

  it('MSGR-33.18 AC1: an admin PATCH carrying only the current value changes nothing (400, revision unchanged)', async () => {
    const admin = await account()
    const id = await create(admin, [])

    const res = await inject('PATCH', `${GROUPS}/${id}`, admin, { revision: 1, blockScreenshotters: false })
    expect(res.statusCode, res.body).toBe(400)
    expect((res.json() as ErrorBody).error.message).toBe('the change leaves the group as it is')
    expect(await stored(id)).toMatchObject({ block_screenshotters: false, revision: 1 })
  })

  it('MSGR-33.18 AC1: a non-boolean blockScreenshotters is rejected by the schema', async () => {
    const admin = await account()
    const id = await create(admin, [])

    for (const bad of [null, 'true', 1]) {
      const res = await inject('PATCH', `${GROUPS}/${id}`, admin, { revision: 1, blockScreenshotters: bad })
      expect(res.statusCode, res.body).toBe(400)
    }
    expect((await stored(id)).block_screenshotters).toBe(false)
  })

  it('MSGR-33.18 AC2: with editInfo members, a member PATCH of blockScreenshotters is 403 and nothing changes', async () => {
    const admin = await account()
    const member = await account()
    const id = await create(admin, [member])

    const res = await inject('PATCH', `${GROUPS}/${id}`, member, { revision: 1, blockScreenshotters: true })
    expect(res.statusCode, res.body).toBe(403)
    const error = (res.json() as ErrorBody).error
    expect(error.code).toBe('FORBIDDEN')
    expect(error.message).toContain('blockScreenshotters')

    expect((await read(id, admin)).blockScreenshotters).toBe(false)
    expect(await stored(id)).toMatchObject({ block_screenshotters: false, revision: 1 })

    // The role check is what refused it: the admin's identical request is accepted.
    const admitted = await inject('PATCH', `${GROUPS}/${id}`, admin, { revision: 1, blockScreenshotters: true })
    expect(admitted.statusCode, admitted.body).toBe(200)
    expect(admitted.json()).toEqual({ revision: 2 })
  })

  it('MSGR-33.18 AC2: editInfo admits the member for state, yet the same member is refused the flag, even in one combined PATCH', async () => {
    const admin = await account()
    const member = await account()
    const id = await create(admin, [member])

    const state = randomBytes(32)
    const editOnly = await inject('PATCH', `${GROUPS}/${id}`, member, { revision: 1, stateCiphertext: state.toString('base64') })
    expect(editOnly.statusCode, editOnly.body).toBe(200)
    expect(editOnly.json()).toEqual({ revision: 2 })

    const other = randomBytes(32)
    const combined = await inject('PATCH', `${GROUPS}/${id}`, member, {
      revision: 2,
      stateCiphertext: other.toString('base64'),
      blockScreenshotters: true,
    })
    expect(combined.statusCode, combined.body).toBe(403)
    const row = await stored(id)
    expect(row.revision).toBe(2)
    expect(row.block_screenshotters).toBe(false)
    expect(row.state_ciphertext.equals(state)).toBe(true)
  })

  it('MSGR-33.18 AC2: a member sending the flag is refused even with its current value, and so is a pending joiner', async () => {
    const admin = await account()
    const member = await account()
    const pending = await account()
    const id = await create(admin, [member], { inviteLinkApproval: true })
    const minted = await inject('POST', `${GROUPS}/${id}/invite-link`, admin)
    const { linkId } = minted.json() as { linkId: string }
    expect((await inject('POST', `${GROUPS}/join/${linkId}`, pending)).json()).toMatchObject({ role: 'pending' })
    const on = await inject('PATCH', `${GROUPS}/${id}`, admin, { revision: 2, blockScreenshotters: true })
    expect(on.statusCode, on.body).toBe(200)

    const sameValue = await inject('PATCH', `${GROUPS}/${id}`, member, { revision: 3, blockScreenshotters: true })
    expect(sameValue.statusCode, sameValue.body).toBe(403)

    const asPending = await inject('PATCH', `${GROUPS}/${id}`, pending, { revision: 3, blockScreenshotters: true })
    expect(asPending.statusCode, asPending.body).toBe(403)

    expect(await stored(id)).toMatchObject({ block_screenshotters: true, revision: 3 })
  })
})

import { randomBytes, randomUUID } from 'node:crypto'
import type { Pool } from 'pg'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { AccountStore } from '../accounts/account-store.js'
import { runMigrations } from '../db/migrate.js'
import { ENVELOPE_TYPE_CODES } from '../messages/envelope-type.js'
import { LOCK_CLASS_MAILBOX, MAILBOX_LOCK_BUCKETS, mailboxLockKey } from '../messages/message-store.js'
import { announceDbSkip, resetSchema, scratchPool, testConfig, testDbUrl } from '../testing/fixtures.js'
import { GroupStore, MAX_GROUP_ENVELOPES, MAX_GROUP_MEMBERS } from './group-store.js'
import type { GroupBatch, GroupMember, GroupPermissions } from './group-store.js'

const DB_SUITE = 'group store (database: MSGR_TEST_DATABASE_URL)'
announceDbSkip(DB_SUITE)

const OPEN: GroupPermissions = { addMembers: 'members', sendMessages: 'members', editInfo: 'members', pinMessages: 'members' }

describe('group limits', () => {
  it('sizes a group batch for every device of a full group', () => {
    expect(MAX_GROUP_MEMBERS).toBe(1000)
    expect(MAX_GROUP_ENVELOPES).toBe(5000)
  })
})

describe.skipIf(testDbUrl === undefined)(DB_SUITE, () => {
  const schema = 'msgr_test_group_store'
  let pool: Pool
  let groups: GroupStore
  let accounts: AccountStore

  beforeAll(async () => {
    await resetSchema(schema)
    pool = scratchPool(schema)
    await runMigrations(pool)
    groups = new GroupStore(pool)
    accounts = new AccountStore(pool, testConfig())
  })

  afterAll(async () => {
    await pool.end()
  })

  beforeEach(async () => {
    await pool.query('TRUNCATE registration_sessions, messages, groups, accounts CASCADE')
  })

  /** An account with devices id -> registrationId (rows only: these tests never authenticate). */
  async function account(devices: Record<number, number> = { 1: 1 }): Promise<string> {
    const aci = randomUUID()
    await pool.query('INSERT INTO accounts (aci, number_hash) VALUES ($1, $2)', [aci, randomBytes(32)])
    for (const [deviceId, registrationId] of Object.entries(devices)) {
      await pool.query(
        `INSERT INTO devices (aci, device_id, password_hash, registration_id) VALUES ($1, $2, 'unused', $3)`,
        [aci, Number(deviceId), registrationId],
      )
    }
    return aci
  }

  async function created(creator: string, members: GroupMember[], permissions = OPEN): Promise<string> {
    const result = await groups.create(creator, { members, permissions, stateCiphertext: randomBytes(16), inviteLinkApproval: false })
    if (result.kind !== 'created') throw new Error(`expected created, got ${result.kind}`)
    return result.id
  }

  function batch(groupId: string, sourceAci: string, targets: [string, number][]): GroupBatch {
    return {
      groupId,
      sourceAci,
      sourceDeviceId: 1,
      clientTimestamp: 7,
      messages: targets.map(([destinationAci, destinationDeviceId]) => ({
        destinationAci,
        destinationDeviceId,
        destinationRegistrationId: 1,
        type: ENVELOPE_TYPE_CODES.ciphertext,
        content: randomBytes(8),
      })),
    }
  }

  /**
   * Hold aci's mailbox advisory lock on a second connection until release(),
   * as a concurrent 1:1 send to that mailbox would.
   */
  async function holdMailboxLock(aci: string): Promise<() => Promise<void>> {
    const client = await pool.connect()
    await client.query('BEGIN')
    await client.query(`SELECT pg_advisory_xact_lock($1, ${mailboxLockKey('$2::text')})`, [LOCK_CLASS_MAILBOX, aci])
    return async () => {
      try {
        await client.query('ROLLBACK')
      } finally {
        client.release()
      }
    }
  }

  /**
   * A fresh aci whose mailbox lock bucket differs from every one of `taken`'s,
   * so holding its lock blocks only a send that wrongly locks it (buckets are
   * shared: a random aci lands in a locked one 1 time in MAILBOX_LOCK_BUCKETS).
   */
  async function aciOutsideBuckets(taken: string[]): Promise<string> {
    const keyOf = async (aci: string): Promise<number> => {
      const { rows } = await pool.query<{ k: number }>(`SELECT ${mailboxLockKey('$1::text')} AS k`, [aci])
      return rows[0]?.k ?? -1
    }
    const used = new Set(await Promise.all(taken.map(keyOf)))
    for (;;) {
      const aci = randomUUID()
      if (!used.has(await keyOf(aci))) return aci
    }
  }

  /**
   * Settle a group send while some mailbox lock it must not need is held: the
   * send has to answer within 2 s (the lock is never released before then),
   * and the held lock is always released and the send awaited before return.
   */
  async function sendWhileLocked(heldAci: string, send: () => Promise<unknown>): Promise<unknown> {
    const release = await holdMailboxLock(heldAci)
    const pending = send()
    let timer: NodeJS.Timeout | undefined
    const deadline = new Promise<'blocked on a held mailbox lock'>((resolve) => {
      timer = setTimeout(() => resolve('blocked on a held mailbox lock'), 2000)
    })
    try {
      return await Promise.race([pending, deadline])
    } finally {
      clearTimeout(timer)
      await release()
      await pending.catch(() => undefined)
    }
  }

  it('group send to a missing group answers not-found without locking any caller-named mailbox', async () => {
    const a = await account()
    const held = randomUUID()
    const bogus = [held, ...Array.from({ length: 50 }, () => randomUUID())]
    const result = await sendWhileLocked(held, () => groups.storeGroupBatch(batch(randomUUID(), a, bogus.map((aci) => [aci, 1]))))
    expect(result).toEqual({ kind: 'not-found' })
  })

  it('group send by a sender without permission answers forbidden without locking any addressed mailbox', async () => {
    const a = await account()
    const b = await account()
    const outsider = await account()
    const g = await created(a, [{ aci: b, role: 'member' }], { ...OPEN, sendMessages: 'admins' })
    const held = randomUUID()
    expect(await sendWhileLocked(held, () => groups.storeGroupBatch(batch(g, b, [[a, 1], [held, 1]]))))
      .toEqual({ kind: 'forbidden' })
    expect(await sendWhileLocked(held, () => groups.storeGroupBatch(batch(g, outsider, [[a, 1], [b, 1], [held, 1]]))))
      .toEqual({ kind: 'forbidden' })
  })

  it('a member addressing a non-roster aci gets it back as an extra device without locking its mailbox', async () => {
    const a = await account()
    const b = await account()
    const g = await created(a, [{ aci: b, role: 'member' }])
    const held = await aciOutsideBuckets([b])
    expect(await sendWhileLocked(held, () => groups.storeGroupBatch(batch(g, a, [[b, 1], [held, 1]]))))
      .toEqual({ kind: 'device-mismatch', missingDevices: [], extraDevices: [{ aci: held, deviceId: 1 }] })
    const { rows } = await pool.query<{ n: number }>('SELECT count(*)::int AS n FROM messages')
    expect(rows[0]?.n).toBe(0)
  })

  it('create forces the creator to admin and refuses an aci with no account, storing nothing', async () => {
    const a = await account()
    const g = await created(a, [{ aci: a, role: 'member' }])
    const got = await groups.get(g, a)
    expect(got.kind === 'found' ? got.group.members : []).toEqual([{ aci: a, role: 'admin' }])
    expect(await groups.create(a, { members: [{ aci: randomUUID(), role: 'member' }], permissions: OPEN, stateCiphertext: randomBytes(1), inviteLinkApproval: false }))
      .toEqual({ kind: 'unknown-member' })
    const { rows } = await pool.query<{ n: number }>('SELECT count(*)::int AS n FROM groups')
    expect(rows[0]?.n).toBe(1)
  })

  it('patch: a new member cannot be added as pending, and an added aci with no account is unknown-member', async () => {
    const a = await account()
    const g = await created(a, [])
    expect(await groups.patch(g, a, { revision: 1, members: [{ aci: a, role: 'admin' }, { aci: await account(), role: 'pending' }] }))
      .toMatchObject({ kind: 'invalid' })
    expect(await groups.patch(g, a, { revision: 1, members: [{ aci: a, role: 'admin' }, { aci: randomUUID(), role: 'member' }] }))
      .toEqual({ kind: 'unknown-member' })
    const { rows } = await pool.query<{ revision: number }>('SELECT revision FROM groups WHERE id = $1', [g])
    expect(rows[0]?.revision).toBe(1)
  })

  it('patch: a pending joiner may only remove itself; an admin keeps pending rows by echoing them', async () => {
    const a = await account()
    const b = await account()
    const d = await account()
    const g = await created(a, [{ aci: b, role: 'member' }])
    await pool.query(`INSERT INTO group_members (group_id, aci, role) VALUES ($1, $2, 'pending')`, [g, d])
    const echoed: GroupMember[] = [{ aci: a, role: 'admin' }, { aci: b, role: 'member' }, { aci: d, role: 'pending' }]
    expect(await groups.patch(g, d, { revision: 1, stateCiphertext: randomBytes(4) })).toMatchObject({ kind: 'forbidden' })
    // A member edits state (editInfo members) while echoing the pending row: allowed, the row stays pending.
    expect(await groups.patch(g, b, { revision: 1, members: echoed, stateCiphertext: randomBytes(4) })).toEqual({ kind: 'patched', revision: 2 })
    // A member rejecting someone else's pending join is not allowed.
    expect(await groups.patch(g, b, { revision: 2, members: echoed.slice(0, 2) })).toMatchObject({ kind: 'forbidden' })
    expect(await groups.patch(g, d, { revision: 2, members: echoed.slice(0, 2) })).toEqual({ kind: 'patched', revision: 3 })
    const got = await groups.get(g, a)
    expect(got.kind === 'found' ? got.group.members.map((m) => m.aci) : []).not.toContain(d)
  })

  it('patch: a pending caller cannot bump the revision with a no-op, and every refusal reads the same', async () => {
    const a = await account()
    const b = await account()
    const d = await account()
    const g = await created(a, [{ aci: b, role: 'member' }])
    await pool.query(`INSERT INTO group_members (group_id, aci, role) VALUES ($1, $2, 'pending')`, [g, d])
    const same = { kind: 'forbidden', reason: 'a pending joiner may only remove itself' }
    expect(await groups.patch(g, d, { revision: 1, inviteLinkApproval: false })).toEqual(same)
    // Naming an absent aci, a present aci, or changing a present aci's role: one reason, so no roster probe.
    expect(await groups.patch(g, d, { revision: 1, members: [{ aci: randomUUID(), role: 'member' }] })).toEqual(same)
    expect(await groups.patch(g, d, { revision: 1, members: [{ aci: b, role: 'member' }] })).toEqual(same)
    expect(await groups.patch(g, d, { revision: 1, members: [{ aci: b, role: 'admin' }] })).toEqual(same)
    const { rows } = await pool.query<{ revision: number }>('SELECT revision FROM groups WHERE id = $1', [g])
    expect(rows[0]?.revision).toBe(1)
  })

  it('patch: a member echoing the current permissions is invalid and the revision is unchanged', async () => {
    const a = await account()
    const b = await account()
    const g = await created(a, [{ aci: b, role: 'member' }])
    expect(await groups.patch(g, b, { revision: 1, permissions: OPEN }))
      .toEqual({ kind: 'invalid', reason: 'the change leaves the group as it is' })
    expect(await groups.patch(g, b, { revision: 1, members: [{ aci: a, role: 'admin' }, { aci: b, role: 'member' }], inviteLinkApproval: false }))
      .toEqual({ kind: 'invalid', reason: 'the change leaves the group as it is' })
    const { rows } = await pool.query<{ revision: number }>('SELECT revision FROM groups WHERE id = $1', [g])
    expect(rows[0]?.revision).toBe(1)
  })

  it('a send to a large group holds at most MAILBOX_LOCK_BUCKETS mailbox advisory locks (bounded shared lock table use)', async () => {
    const members = await Promise.all(Array.from({ length: 300 }, () => account()))
    const [a] = members
    if (a === undefined) throw new Error('no creator')
    const g = await created(a, members.slice(1).map((aci) => ({ aci, role: 'member' as const })))
    // Count this transaction's mailbox-class advisory locks right after the
    // lock query, on the same connection, while they are all still held.
    const held: number[] = []
    const spyPool = {
      connect: async () => {
        const client = await pool.connect()
        const query = client.query.bind(client) as (text: string, values?: unknown[]) => Promise<{ rows: unknown[] }>
        const release = client.release.bind(client)
        Object.assign(client, {
          query: async (text: string, values?: unknown[]) => {
            const result = await query(text, values)
            if (typeof text === 'string' && text.includes('pg_advisory_xact_lock')) {
              const { rows } = await query(
                `SELECT count(*)::int AS n FROM pg_locks
                 WHERE locktype = 'advisory' AND classid = $1 AND pid = pg_backend_pid() AND granted`,
                [LOCK_CLASS_MAILBOX],
              )
              held.push((rows[0] as { n: number }).n)
            }
            return result
          },
          release: (err?: Error | boolean) => {
            Object.assign(client, { query, release })
            release(err)
          },
        })
        return client
      },
    } as unknown as Pool
    const result = await new GroupStore(spyPool).storeGroupBatch(batch(g, a, members.slice(1).map((aci) => [aci, 1])))
    expect(result.kind).toBe('stored')
    expect(held.length).toBeGreaterThan(0)
    expect(Math.max(...held)).toBeGreaterThan(0)
    expect(Math.max(...held)).toBeLessThanOrEqual(MAILBOX_LOCK_BUCKETS)
  })

  it('two group sends over overlapping rosters, many at once, all settle without a deadlock', async () => {
    const members = await Promise.all(Array.from({ length: 12 }, () => account()))
    const [a, b] = [members[0] ?? '', members[1] ?? '']
    const g1 = await created(a, members.slice(1).map((aci) => ({ aci, role: 'member' as const })))
    const g2 = await created(b, members.filter((aci) => aci !== b).map((aci) => ({ aci, role: 'member' as const })))
    const sends = Array.from({ length: 16 }, (_, i) => i % 2 === 0
      ? groups.storeGroupBatch(batch(g1, a, members.slice(1).reverse().map((aci) => [aci, 1])))
      : groups.storeGroupBatch(batch(g2, b, members.filter((aci) => aci !== b).map((aci) => [aci, 1]))))
    const results = await Promise.all(sends)
    expect(results.every((r) => r.kind === 'stored')).toBe(true)
    const { rows } = await pool.query<{ n: number }>('SELECT count(*)::int AS n FROM messages')
    expect(rows[0]?.n).toBe(16 * 11)
  })

  it('deleteAccount racing a PATCH and a group send on a shared group: all settle, no deadlock, no foreign-key error', async () => {
    for (let round = 0; round < 5; round += 1) {
      const a = await account()
      const b = await account()
      const leaver = await account()
      const newcomer = await account()
      const g = await created(a, [{ aci: b, role: 'member' }, { aci: leaver, role: 'member' }])
      const [deleted, patched, sent] = await Promise.all([
        accounts.deleteAccount(leaver),
        groups.patch(g, a, {
          revision: 1,
          members: [{ aci: a, role: 'admin' }, { aci: b, role: 'member' }, { aci: leaver, role: 'member' }, { aci: newcomer, role: 'member' }],
        }),
        groups.storeGroupBatch(batch(g, a, [[b, 1], [leaver, 1]])),
      ])
      expect(deleted).toEqual({ kind: 'deleted', avatarKeys: [] })
      // The PATCH either ran first (then deleteAccount bumped past it) or saw the bump.
      expect(['patched', 'revision-mismatch']).toContain(patched.kind)
      // The send either ran before the delete (stored) or saw the leaver gone (extra device).
      expect(['stored', 'device-mismatch']).toContain(sent.kind)
      const { rows } = await pool.query<{ n: number }>('SELECT count(*)::int AS n FROM group_members WHERE aci = $1', [leaver])
      expect(rows[0]?.n).toBe(0)
      const { rows: rev } = await pool.query<{ revision: number }>('SELECT revision FROM groups WHERE id = $1', [g])
      expect(rev[0]?.revision).toBe(patched.kind === 'patched' ? 3 : 2)
    }
  })
})

import { randomBytes, randomUUID } from 'node:crypto'
import type { Pool } from 'pg'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { AccountStore } from '../accounts/account-store.js'
import { runMigrations } from '../db/migrate.js'
import { ENVELOPE_TYPE_CODES } from '../messages/envelope-type.js'
import { MAILBOX_LOCK_SLOTS, MessageStore, lockMailboxes, mailboxLockSlot } from '../messages/message-store.js'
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
    const result = await groups.create(creator, { members, permissions, stateCiphertext: randomBytes(16), inviteLinkApproval: false, blockScreenshotters: false })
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
   * Hold aci's mailbox lock on a second connection until release(), exactly
   * as a concurrent 1:1 send to that mailbox takes it (its slot row FOR UPDATE).
   */
  async function holdMailboxLock(aci: string): Promise<() => Promise<void>> {
    const client = await pool.connect()
    await client.query('BEGIN')
    await lockMailboxes(client, [aci])
    return async () => {
      try {
        await client.query('ROLLBACK')
      } finally {
        client.release()
      }
    }
  }

  async function slotOf(aci: string): Promise<number> {
    const { rows } = await pool.query<{ k: number }>(`SELECT ${mailboxLockSlot('$1::text')} AS k`, [aci])
    const k = rows[0]?.k
    if (k === undefined) throw new Error('no slot')
    return k
  }

  /**
   * A fresh aci whose mailbox lock slot differs from every one of `taken`'s,
   * so holding its lock blocks only a send that wrongly locks it.
   */
  async function aciOutsideSlots(taken: string[]): Promise<string> {
    const used = new Set(await Promise.all(taken.map(slotOf)))
    for (;;) {
      const aci = randomUUID()
      if (!used.has(await slotOf(aci))) return aci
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
    const held = await aciOutsideSlots([b])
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
    expect(await groups.create(a, { members: [{ aci: randomUUID(), role: 'member' }], permissions: OPEN, stateCiphertext: randomBytes(1), inviteLinkApproval: false, blockScreenshotters: false }))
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

  /**
   * A pool whose connections record, after every mailbox lock statement, how
   * many entries the transaction holds in Postgres' shared lock table, and how
   * many of them are advisory (counted on the same connection, while every
   * mailbox lock is still held).
   */
  function lockCountingPool(held: { total: number, advisory: number }[]): Pool {
    return {
      connect: async () => {
        const client = await pool.connect()
        const query = client.query.bind(client) as (text: string, values?: unknown[]) => Promise<{ rows: unknown[] }>
        const release = client.release.bind(client)
        Object.assign(client, {
          query: async (text: string, values?: unknown[]) => {
            const result = await query(text, values)
            if (typeof text === 'string' && text.includes('mailbox_lock_slots')) {
              const { rows } = await query(
                `SELECT count(*)::int AS total, (count(*) FILTER (WHERE locktype = 'advisory'))::int AS advisory
                 FROM pg_locks WHERE pid = pg_backend_pid() AND granted`,
              )
              held.push(rows[0] as { total: number, advisory: number })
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
  }

  /** A group of `size` members (creator first) and its creator. */
  async function groupOf(size: number): Promise<{ g: string, members: string[], creator: string }> {
    const members = await Promise.all(Array.from({ length: size }, () => account()))
    const [creator] = members
    if (creator === undefined) throw new Error('no creator')
    const g = await created(creator, members.slice(1).map((aci) => ({ aci, role: 'member' as const })))
    return { g, members, creator }
  }

  /** Settle `pending` against a bounded wait: 'blocked' if it has not settled within 1 s. */
  async function blockedFor1s<T>(pending: Promise<T>): Promise<T | 'blocked'> {
    let timer: NodeJS.Timeout | undefined
    const deadline = new Promise<'blocked'>((resolve) => {
      timer = setTimeout(() => resolve('blocked'), 1000)
    })
    try {
      return await Promise.race([pending, deadline])
    } finally {
      clearTimeout(timer)
    }
  }

  it('a send to a large group locks one slot row per member and holds no advisory and only a few shared lock table entries', async () => {
    const { g, members, creator } = await groupOf(300)
    const held: { total: number, advisory: number }[] = []
    const result = await new GroupStore(lockCountingPool(held)).storeGroupBatch(batch(g, creator, members.slice(1).map((aci) => [aci, 1])))
    expect(result.kind).toBe('stored')
    expect(held.length).toBe(1)
    expect(held[0]?.advisory).toBe(0)
    // Relation and virtual-xid locks only: nothing per member (row locks live in the tuple).
    expect(held[0]?.total).toBeLessThan(16)
    const { rows } = await pool.query<{ n: number }>('SELECT count(*)::int AS n FROM mailbox_lock_slots')
    expect(rows[0]?.n).toBe(MAILBOX_LOCK_SLOTS)
  })

  it('every mailbox lock slot exists: slots lie in [0, MAILBOX_LOCK_SLOTS)', async () => {
    const acis = Array.from({ length: 200 }, () => randomUUID())
    const { rows } = await pool.query<{ slot: number, present: boolean }>(
      `SELECT ${mailboxLockSlot('a')} AS slot, EXISTS (SELECT 1 FROM mailbox_lock_slots s WHERE s.slot = ${mailboxLockSlot('a')}) AS present
       FROM unnest($1::text[]) AS t (a)`,
      [acis],
    )
    expect(rows.length).toBe(200)
    for (const row of rows) {
      expect(row.slot).toBeGreaterThanOrEqual(0)
      expect(row.slot).toBeLessThan(MAILBOX_LOCK_SLOTS)
      expect(row.present).toBe(true)
    }
  })

  it('a large group send does not wait on a 1:1 send to an unrelated mailbox, even one in a 64-key bucket its members fill', async () => {
    const { g, members, creator } = await groupOf(300)
    // The bucketed advisory lock this replaced (hashtext(aci) & 63) put the
    // neighbour in a bucket a member holds, so the send waited until commit.
    const { rows } = await pool.query<{ b: number }>('SELECT DISTINCT hashtext(a) & 63 AS b FROM unnest($1::text[]) AS t (a)', [members.slice(1)])
    const memberBuckets = new Set(rows.map((r) => r.b))
    const memberSlots = new Set(await Promise.all(members.slice(1).map(slotOf)))
    let neighbour = ''
    for (;;) {
      const aci = randomUUID()
      const { rows: [row] } = await pool.query<{ b: number }>('SELECT hashtext($1::text) & 63 AS b', [aci])
      if (row !== undefined && memberBuckets.has(row.b) && !memberSlots.has(await slotOf(aci))) {
        neighbour = aci
        break
      }
    }
    const result = await sendWhileLocked(neighbour, () => groups.storeGroupBatch(batch(g, creator, members.slice(1).map((aci) => [aci, 1]))))
    expect(result).toMatchObject({ kind: 'stored' })
  })

  it('a 1:1 send to an unrelated mailbox does not wait on a large group send in flight', async () => {
    const { g, members, creator } = await groupOf(300)
    const memberSlots = new Set(await Promise.all(members.map(slotOf)))
    let neighbour = await account()
    while (memberSlots.has(await slotOf(neighbour))) neighbour = await account()
    const sender = await account()
    // Hold the group send's own locks, as a group send in flight does, on a second connection.
    const client = await pool.connect()
    try {
      await client.query('BEGIN')
      await lockMailboxes(client, members.slice(1))
      const direct = new MessageStore(pool).storeBatch({
        destinationAci: neighbour,
        sourceAci: sender,
        sourceDeviceId: 1,
        clientTimestamp: 7,
        messages: [{ destinationDeviceId: 1, destinationRegistrationId: 1, type: ENVELOPE_TYPE_CODES.ciphertext, content: randomBytes(8) }],
      })
      expect(await blockedFor1s(direct)).toMatchObject({ kind: 'stored' })
    } finally {
      await client.query('ROLLBACK').catch(() => undefined)
      client.release()
    }
    expect(await groups.storeGroupBatch(batch(g, creator, members.slice(1).map((aci) => [aci, 1])))).toMatchObject({ kind: 'stored' })
  })

  it('a small group send waits for a 1:1 send to one of its members, then stores', async () => {
    const { g, members, creator } = await groupOf(4)
    const release = await holdMailboxLock(members[2] ?? '')
    const pending = groups.storeGroupBatch(batch(g, creator, members.slice(1).map((aci) => [aci, 1])))
    try {
      expect(await blockedFor1s(pending)).toBe('blocked')
    } finally {
      await release()
    }
    expect(await pending).toMatchObject({ kind: 'stored' })
  })

  it('a large group send waits for a 1:1 send to one of its members, then stores', async () => {
    const { g, members, creator } = await groupOf(300)
    const release = await holdMailboxLock(members[150] ?? '')
    const pending = groups.storeGroupBatch(batch(g, creator, members.slice(1).map((aci) => [aci, 1])))
    try {
      expect(await blockedFor1s(pending)).toBe('blocked')
    } finally {
      await release()
    }
    expect(await pending).toMatchObject({ kind: 'stored' })
  })

  it('small and large group sends and 1:1 sends to shared members, many at once, all settle without a deadlock', async () => {
    const { g: large, members, creator } = await groupOf(40)
    const smallMembers = members.slice(0, 6)
    const small = await created(creator, smallMembers.slice(1).map((aci) => ({ aci, role: 'member' as const })))
    const sender = await account()
    const direct = new MessageStore(pool)
    const sends: Promise<{ kind: string }>[] = []
    for (let i = 0; i < 24; i += 1) {
      if (i % 3 === 0) sends.push(groups.storeGroupBatch(batch(large, creator, members.slice(1).reverse().map((aci) => [aci, 1]))))
      else if (i % 3 === 1) sends.push(groups.storeGroupBatch(batch(small, creator, smallMembers.slice(1).map((aci) => [aci, 1]))))
      else {
        sends.push(direct.storeBatch({
          destinationAci: smallMembers[1 + (i % 5)] ?? '',
          sourceAci: sender,
          sourceDeviceId: 1,
          clientTimestamp: 7,
          messages: [{ destinationDeviceId: 1, destinationRegistrationId: 1, type: ENVELOPE_TYPE_CODES.ciphertext, content: randomBytes(8) }],
        }))
      }
    }
    const results = await Promise.all(sends)
    expect(results.every((r) => r.kind === 'stored')).toBe(true)
    const { rows } = await pool.query<{ n: number }>('SELECT count(*)::int AS n FROM messages')
    expect(rows[0]?.n).toBe(8 * 39 + 8 * 5 + 8)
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

  /**
   * Resolve once a backend running `sqlPrefix` is blocked by backend `holderPid`; reject after 10 s, naming what never showed.
   * Polls are paced 25 ms apart: back-to-back pg_stat_activity queries would monopolize the shared pool
   * while the operation under test is itself waiting on a connection from it.
   */
  async function untilBlockedBy(holderPid: number, sqlPrefix: string): Promise<void> {
    const deadline = Date.now() + 10_000
    for (;;) {
      const { rows } = await pool.query(
        'SELECT 1 FROM pg_stat_activity WHERE $1 = ANY (pg_blocking_pids(pid)) AND starts_with(query, $2)',
        [holderPid, sqlPrefix],
      )
      if (rows.length > 0) return
      if (Date.now() > deadline) throw new Error(`no backend blocked by ${holderPid} ran: ${sqlPrefix}`)
      await new Promise((resolve) => setTimeout(resolve, 25))
    }
  }

  it('MSGR-33.1: disbandGroup waits on a PATCH holding the group row, then deletes; a later PATCH is not-found', async () => {
    const a = await account()
    const b = await account()
    const g = await created(a, [{ aci: b, role: 'member' }])
    // A PATCH in flight: the groups row FOR UPDATE, then its write, uncommitted.
    const patcher = await pool.connect()
    try {
      const { rows: me } = await patcher.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')
      const patcherPid = me[0]?.pid ?? -1
      await patcher.query('BEGIN')
      await patcher.query('SELECT 1 FROM groups WHERE id = $1 FOR UPDATE', [g])
      await patcher.query('UPDATE groups SET revision = 2 WHERE id = $1', [g])
      const disband = groups.disbandGroup(g, a)
      await untilBlockedBy(patcherPid, 'SELECT 1 FROM groups WHERE id = $1 FOR UPDATE')
      await patcher.query('COMMIT')
      expect(await disband).toEqual({ kind: 'disbanded' })
    } finally {
      // A no-op after the COMMIT; after a failure it frees the row before the client returns to the pool.
      await patcher.query('ROLLBACK')
      patcher.release()
    }
    expect(await groups.patch(g, a, { revision: 2, inviteLinkApproval: true })).toEqual({ kind: 'not-found' })
    const { rows } = await pool.query<{ n: number }>('SELECT count(*)::int AS n FROM group_members WHERE group_id = $1', [g])
    expect(rows[0]?.n).toBe(0)
  })

  it('MSGR-33.1: disbandGroup racing a PATCH: the PATCH lands first or is not-found, and the group is gone', async () => {
    for (let round = 0; round < 5; round += 1) {
      const a = await account()
      const b = await account()
      const g = await created(a, [{ aci: b, role: 'member' }])
      const [disbanded, patched] = await Promise.all([
        groups.disbandGroup(g, a),
        groups.patch(g, a, { revision: 1, inviteLinkApproval: true }),
      ])
      expect(disbanded).toEqual({ kind: 'disbanded' })
      expect(['patched', 'not-found']).toContain(patched.kind)
      const { rows } = await pool.query<{ n: number }>('SELECT count(*)::int AS n FROM groups WHERE id = $1', [g])
      expect(rows[0]?.n).toBe(0)
    }
  })
})

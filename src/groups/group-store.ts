import { createHash, randomBytes, randomUUID } from 'node:crypto'
import type { Pool, PoolClient } from 'pg'
import { queueGroupDisband } from '../conversations/disbands.js'
import { withTransaction } from '../db/pool.js'
import { MAX_DEVICES } from '../devices/device-store.js'
import { insertEnvelopes, lockMailboxes, trimMailboxes } from '../messages/message-store.js'
import type { EnvelopeRow, MailboxAddress, MailboxTrim } from '../messages/message-store.js'

// Groups (MSGR-6.1-SERVER). The relay holds a roster of acis with roles, four
// permission levels and a revision counter: exactly what it needs to decide
// who may change the group and which devices a group batch must address.
// Everything else about a group (name, description, avatar pointer,
// disappearing timer) is stateCiphertext, stored and returned unread.
//
// Lock order, which every writer below and AccountStore.deleteAccount follow
// so no two of them can deadlock (no new advisory class is introduced):
// - PATCH / join / invite-link mint: the groups row FOR UPDATE first; then,
//   only for acis not yet on that group's roster, accounts FOR SHARE.
// - disband (MSGR-33.1): the groups row FOR UPDATE, then its delete, which
//   cascades into the roster and the invite link; it never locks accounts.
// - create: accounts FOR SHARE (no group row exists yet to lock).
// - group send: an unlocked groups/roster read (404/403 answered there, before
//   any lock), then the mailbox lock slot rows (lockMailboxes,
//   MAILBOX_LOCK_SLOTS: row locks, so a full group needs no shared lock table
//   entry per member) only for the addressed acis that are active roster
//   members, ascending, FOR UPDATE: a send of any size waits only for 1:1
//   sends to its own members' mailboxes (MSGR-11.11),
//   then the groups row FOR SHARE, then the members' devices FOR SHARE. It
//   never locks accounts, and never locks a mailbox the request body names
//   but the roster does not.
// - deleteAccount: accounts FOR UPDATE, then its groups FOR UPDATE in id
//   order, and only then the accounts delete that cascades into devices.
// A membership writer waits on deleteAccount only for an aci it is adding,
// which deleteAccount's group set cannot contain, so the wait never closes a
// cycle; a group send never waits on accounts, and deleteAccount holds no
// device lock while it waits for a group.

/** Most roster rows one group holds, pending joins included (ticket MSGR-6.1). */
export const MAX_GROUP_MEMBERS = 1000

/** Largest decoded stateCiphertext in bytes: 64 KiB (ticket MSGR-6.1). */
export const MAX_STATE_CIPHERTEXT_BYTES = 64 * 1024

/** Random bytes in an invite link id; 32 hex characters on the wire (MSGR-6.1, a 128-bit secret like MSGR-2.4's username link). */
export const INVITE_LINK_ID_BYTES = 16

/** The permissions record's keys, in wire order (ticket MSGR-6.1). */
export const GROUP_PERMISSION_KEYS = ['addMembers', 'sendMessages', 'editInfo', 'pinMessages'] as const

/** Transactions one group send tries when a member joins mid-send (MSGR-6.1 review: the lock set is read before the locks). */
const GROUP_SEND_ATTEMPTS = 3

/** Most envelopes one group batch can carry: every device of a full group (MSGR-6.1 cap x MSGR-7.1 MAX_DEVICES). */
export const MAX_GROUP_ENVELOPES = MAX_GROUP_MEMBERS * MAX_DEVICES

export type GroupRole = 'admin' | 'member' | 'pending'
/** Who a permission admits: only admins, or every (non-pending) member. */
export type PermissionLevel = 'admins' | 'members'
export type GroupPermissions = { readonly [K in (typeof GROUP_PERMISSION_KEYS)[number]]: PermissionLevel }

export interface GroupMember {
  readonly aci: string
  readonly role: GroupRole
}

export interface GroupRecord {
  readonly id: string
  readonly revision: number
  /** Ascending by aci. */
  readonly members: readonly GroupMember[]
  readonly permissions: GroupPermissions
  readonly stateCiphertext: Buffer
  readonly inviteLinkApproval: boolean
  /** Admin-only plaintext flag (MSGR-33.18): clients block screenshots of the group's chat. */
  readonly blockScreenshotters: boolean
}

/** POST /groups, already validated: roles are admin/member, no aci repeats. */
export interface NewGroup {
  readonly members: readonly GroupMember[]
  readonly permissions: GroupPermissions
  readonly stateCiphertext: Buffer
  readonly inviteLinkApproval: boolean
  readonly blockScreenshotters: boolean
}

/** PATCH /groups/{id}, already validated: no aci repeats in members. */
export interface GroupChange {
  /** The revision the caller last saw; anything else is 'revision-mismatch'. */
  readonly revision: number
  /** The full replacement roster. Pending rows that stay pending are echoed back as 'pending'. */
  readonly members?: readonly GroupMember[]
  readonly permissions?: GroupPermissions
  readonly stateCiphertext?: Buffer
  readonly inviteLinkApproval?: boolean
  readonly blockScreenshotters?: boolean
}

export type CreateGroupResult =
  | { readonly kind: 'created', readonly id: string, readonly revision: number }
  /** A listed aci has no account; nothing was stored. */
  | { readonly kind: 'unknown-member' }
  /** The roster, creator included, exceeds MAX_GROUP_MEMBERS. */
  | { readonly kind: 'too-many-members' }

export type GetGroupResult =
  | { readonly kind: 'found', readonly group: GroupRecord }
  | { readonly kind: 'not-found' }
  /** The caller is not an active (admin or member) member. */
  | { readonly kind: 'forbidden' }

export type PatchGroupResult =
  | { readonly kind: 'patched', readonly revision: number }
  /** The last active member left; the group and its link are gone. */
  | { readonly kind: 'deleted', readonly revision: number }
  | { readonly kind: 'not-found' }
  | { readonly kind: 'forbidden', readonly reason: string }
  | { readonly kind: 'revision-mismatch', readonly revision: number }
  /** The change is well-formed JSON but not a valid roster (named in reason); nothing was written. */
  | { readonly kind: 'invalid', readonly reason: string }
  | { readonly kind: 'unknown-member' }

export type JoinGroupResult =
  | { readonly kind: 'joined', readonly id: string, readonly role: GroupRole, readonly revision: number }
  /** No group has that link (never minted, replaced by a re-mint, or the group is gone). */
  | { readonly kind: 'not-found' }
  | { readonly kind: 'group-full' }

export type MintLinkResult =
  | { readonly kind: 'minted', readonly linkId: string }
  | { readonly kind: 'not-found' }
  | { readonly kind: 'forbidden' }

/** DELETE /groups/{id} (MSGR-33.1): distinct from PATCH's 'deleted', which answers 200 {revision}. */
export type DisbandGroupResult =
  | { readonly kind: 'disbanded' }
  | { readonly kind: 'not-found' }
  /** The caller is not an admin (a member, a pending joiner, or not on the roster). */
  | { readonly kind: 'forbidden' }

/** One envelope of a group batch, already validated (decoded content, known type code, unique (aci, device)). */
export interface GroupEnvelope {
  readonly destinationAci: string
  readonly destinationDeviceId: number
  readonly destinationRegistrationId: number
  readonly type: number
  readonly content: Buffer
}

/** One PUT /groups/{id}/messages: the sender comes from device auth, never from the body. */
export interface GroupBatch {
  readonly groupId: string
  readonly sourceAci: string
  readonly sourceDeviceId: number
  readonly clientTimestamp: number
  readonly messages: readonly GroupEnvelope[]
}

export type GroupBatchResult =
  /** Stored for these mailboxes (recipients that blocked the sender are left out); committed. */
  | { readonly kind: 'stored', readonly stored: readonly MailboxAddress[], readonly dropped: readonly MailboxTrim[] }
  | { readonly kind: 'not-found' }
  /** The sender is not an active member, or sendMessages is admins and it is not an admin. */
  | { readonly kind: 'forbidden' }
  /** The batch is not the roster's live device set; both lists sorted by (aci, deviceId). */
  | { readonly kind: 'device-mismatch', readonly missingDevices: readonly MailboxAddress[], readonly extraDevices: readonly MailboxAddress[] }
  /** Every device is addressed, but these registration ids are out of date. */
  | { readonly kind: 'stale-devices', readonly staleDevices: readonly MailboxAddress[] }

interface GroupRow {
  id: string
  revision: number
  state_ciphertext: Buffer
  perm_add_members: PermissionLevel
  perm_send_messages: PermissionLevel
  perm_edit_info: PermissionLevel
  perm_pin_messages: PermissionLevel
  invite_link_approval: boolean
  block_screenshotters: boolean
}

const GROUP_COLUMNS = `id, revision, state_ciphertext, perm_add_members, perm_send_messages,
  perm_edit_info, perm_pin_messages, invite_link_approval, block_screenshotters`

function permissionsOf(row: GroupRow): GroupPermissions {
  return {
    addMembers: row.perm_add_members,
    sendMessages: row.perm_send_messages,
    editInfo: row.perm_edit_info,
    pinMessages: row.perm_pin_messages,
  }
}

/** Whether a roster role satisfies a permission level; a pending row satisfies none. */
function satisfies(role: GroupRole | undefined, level: PermissionLevel): boolean {
  if (role === 'admin') return true
  return role === 'member' && level === 'members'
}

/**
 * Whether a pending caller's change is exactly "remove me": no other field, and
 * a members list echoing every other row with its current role.
 */
function removesOnlySelf(current: Map<string, GroupRole>, callerAci: string, change: GroupChange): boolean {
  if (change.permissions !== undefined || change.stateCiphertext !== undefined || change.inviteLinkApproval !== undefined) return false
  if (change.blockScreenshotters !== undefined) return false
  const members = change.members
  if (members === undefined || members.length !== current.size - 1) return false
  if (new Set(members.map((m) => m.aci)).size !== members.length) return false
  return members.every((m) => m.aci !== callerAci && current.get(m.aci) === m.role)
}

function byAddress(a: MailboxAddress, b: MailboxAddress): number {
  return a.aci < b.aci ? -1 : a.aci > b.aci ? 1 : a.deviceId - b.deviceId
}

function addressKey(aci: string, deviceId: number): string {
  return `${aci}.${deviceId}`
}

/** sha256 of the link id bytes: the only form an invite link is stored in. */
function linkHash(linkId: Buffer): Buffer {
  return createHash('sha256').update(linkId).digest()
}

async function rosterOf(tx: PoolClient, groupId: string): Promise<Map<string, GroupRole>> {
  const { rows } = await tx.query<{ aci: string, role: GroupRole }>(
    'SELECT aci, role FROM group_members WHERE group_id = $1 ORDER BY aci',
    [groupId],
  )
  return new Map(rows.map((row) => [row.aci, row.role]))
}

/** Lock these accounts FOR SHARE in aci order; false when any no longer exists. */
async function shareAccounts(tx: PoolClient, acis: readonly string[]): Promise<boolean> {
  if (acis.length === 0) return true
  const { rows } = await tx.query(
    'SELECT aci FROM accounts WHERE aci = ANY ($1::uuid[]) ORDER BY aci FOR SHARE',
    [acis],
  )
  return rows.length === new Set(acis).size
}

/**
 * Groups in Postgres (MSGR-6.1). Every method is one transaction, and every
 * refusal is decided before the first write, so a refused call changes nothing.
 */
export class GroupStore {
  constructor(private readonly pool: Pool) {}

  /** POST /groups: a random id at revision 1; the creator is always an admin, whatever the body said. */
  async create(creatorAci: string, group: NewGroup): Promise<CreateGroupResult> {
    const roster = new Map<string, GroupRole>(group.members.map((m) => [m.aci, m.role]))
    roster.set(creatorAci, 'admin')
    if (roster.size > MAX_GROUP_MEMBERS) return { kind: 'too-many-members' }
    const acis = [...roster.keys()].sort()
    return withTransaction(this.pool, async (tx) => {
      if (!(await shareAccounts(tx, acis))) return { kind: 'unknown-member' }
      const id = randomUUID()
      await tx.query(
        `INSERT INTO groups (id, revision, state_ciphertext, perm_add_members, perm_send_messages,
                             perm_edit_info, perm_pin_messages, invite_link_approval, block_screenshotters)
         VALUES ($1, 1, $2, $3, $4, $5, $6, $7, $8)`,
        [
          id,
          group.stateCiphertext,
          group.permissions.addMembers,
          group.permissions.sendMessages,
          group.permissions.editInfo,
          group.permissions.pinMessages,
          group.inviteLinkApproval,
          group.blockScreenshotters,
        ],
      )
      await tx.query(
        'INSERT INTO group_members (group_id, aci, role) SELECT $1, a, r FROM unnest($2::uuid[], $3::text[]) AS m (a, r)',
        [id, acis, acis.map((aci) => roster.get(aci))],
      )
      return { kind: 'created', id, revision: 1 }
    })
  }

  /** GET /groups/{id}: the whole record, for an active member only. */
  async get(groupId: string, callerAci: string): Promise<GetGroupResult> {
    return withTransaction(this.pool, async (tx) => {
      // FOR SHARE so the roster read below belongs to this revision.
      const { rows } = await tx.query<GroupRow>(`SELECT ${GROUP_COLUMNS} FROM groups WHERE id = $1 FOR SHARE`, [groupId])
      const row = rows[0]
      if (row === undefined) return { kind: 'not-found' }
      const roster = await rosterOf(tx, groupId)
      const role = roster.get(callerAci)
      if (role === undefined || role === 'pending') return { kind: 'forbidden' }
      return {
        kind: 'found',
        group: {
          id: row.id,
          revision: row.revision,
          members: [...roster].map(([aci, r]) => ({ aci, role: r })),
          permissions: permissionsOf(row),
          stateCiphertext: row.state_ciphertext,
          inviteLinkApproval: row.invite_link_approval,
          blockScreenshotters: row.block_screenshotters,
        },
      }
    })
  }

  /**
   * PATCH /groups/{id}. Checked in this order, all before any write: unknown
   * group (not-found), caller not on the roster (forbidden), stale revision
   * (revision-mismatch, carrying the current one), then each change against
   * the caller's role:
   * - adding an aci needs addMembers (and admin to add it as an admin);
   * - promoting, demoting, approving a pending join, rejecting another's
   *   pending join, or removing anyone else needs admin;
   * - removing yourself is always allowed;
   * - changing permissions or inviteLinkApproval needs admin;
   * - sending blockScreenshotters at all needs admin (MSGR-33.18), even with
   *   its current value and whatever editInfo says;
   * - stateCiphertext needs editInfo.
   * A pending caller may only remove itself: any other change is refused with
   * one fixed reason before the members are looked at, so a pending joiner can
   * neither bump the revision nor probe who is on the roster. A change that
   * leaves the group as it is (no roster, permission, inviteLinkApproval,
   * blockScreenshotters or state change) is invalid and writes nothing. A roster with active members
   * but no admin is invalid. The revision goes up by one; when no active
   * member remains the group is deleted.
   */
  async patch(groupId: string, callerAci: string, change: GroupChange): Promise<PatchGroupResult> {
    return withTransaction(this.pool, async (tx) => {
      const { rows } = await tx.query<GroupRow>(`SELECT ${GROUP_COLUMNS} FROM groups WHERE id = $1 FOR UPDATE`, [groupId])
      const row = rows[0]
      if (row === undefined) return { kind: 'not-found' }
      const current = await rosterOf(tx, groupId)
      const callerRole = current.get(callerAci)
      if (callerRole === undefined) return { kind: 'forbidden', reason: 'not a member of this group' }
      if (change.revision !== row.revision) return { kind: 'revision-mismatch', revision: row.revision }
      if (callerRole === 'pending' && !removesOnlySelf(current, callerAci, change)) {
        return { kind: 'forbidden', reason: 'a pending joiner may only remove itself' }
      }

      const permissions = permissionsOf(row)
      const isAdmin = callerRole === 'admin'
      const added: GroupMember[] = []
      const removed: string[] = []
      const changed: GroupMember[] = []
      const next = change.members === undefined ? current : new Map(change.members.map((m) => [m.aci, m.role]))
      if (change.members !== undefined) {
        for (const member of change.members) {
          const was = current.get(member.aci)
          if (was === undefined) {
            if (member.role === 'pending') return { kind: 'invalid', reason: 'a new member cannot be added as pending' }
            if (!satisfies(callerRole, permissions.addMembers)) return { kind: 'forbidden', reason: 'adding members needs addMembers' }
            if (member.role === 'admin' && !isAdmin) return { kind: 'forbidden', reason: 'only an admin can add an admin' }
            added.push(member)
          } else if (was !== member.role) {
            if (member.role === 'pending') return { kind: 'invalid', reason: 'a member cannot be made pending' }
            if (!isAdmin) return { kind: 'forbidden', reason: 'only an admin can change a role or approve a join' }
            changed.push(member)
          }
        }
        for (const aci of current.keys()) {
          if (next.has(aci)) continue
          if (aci !== callerAci && !isAdmin) return { kind: 'forbidden', reason: 'only an admin can remove another member' }
          removed.push(aci)
        }
      }
      if (change.permissions !== undefined && GROUP_PERMISSION_KEYS.some((k) => change.permissions?.[k] !== permissions[k]) && !isAdmin) {
        return { kind: 'forbidden', reason: 'only an admin can change permissions' }
      }
      if (change.inviteLinkApproval !== undefined && change.inviteLinkApproval !== row.invite_link_approval && !isAdmin) {
        return { kind: 'forbidden', reason: 'only an admin can change inviteLinkApproval' }
      }
      // Strict by design: a non-admin who names the flag at all is refused, never
      // judged by editInfo, so the 403 does not depend on the stored value.
      if (change.blockScreenshotters !== undefined && !isAdmin) {
        return { kind: 'forbidden', reason: 'only an admin can change blockScreenshotters' }
      }
      if (change.stateCiphertext !== undefined && !satisfies(callerRole, permissions.editInfo)) {
        return { kind: 'forbidden', reason: 'editing group state needs editInfo' }
      }
      const changesSomething = added.length > 0 || removed.length > 0 || changed.length > 0
        || (change.permissions !== undefined && GROUP_PERMISSION_KEYS.some((k) => change.permissions?.[k] !== permissions[k]))
        || (change.inviteLinkApproval !== undefined && change.inviteLinkApproval !== row.invite_link_approval)
        || (change.blockScreenshotters !== undefined && change.blockScreenshotters !== row.block_screenshotters)
        || (change.stateCiphertext !== undefined && !change.stateCiphertext.equals(row.state_ciphertext))
      if (!changesSomething) return { kind: 'invalid', reason: 'the change leaves the group as it is' }
      const roles = [...next.values()]
      const active = roles.filter((role) => role !== 'pending').length
      if (active > 0 && !roles.includes('admin')) return { kind: 'invalid', reason: 'a group with members needs at least one admin' }
      if (next.size > MAX_GROUP_MEMBERS) return { kind: 'invalid', reason: `at most ${MAX_GROUP_MEMBERS} members` }

      // Only now, after every refusal: newly added acis must still be accounts.
      // Locked FOR SHARE after the group row (the module's lock order).
      if (!(await shareAccounts(tx, added.map((m) => m.aci).sort()))) return { kind: 'unknown-member' }

      const revision = row.revision + 1
      if (active === 0) {
        await tx.query('DELETE FROM groups WHERE id = $1', [groupId])
        return { kind: 'deleted', revision }
      }
      if (removed.length > 0) {
        await tx.query('DELETE FROM group_members WHERE group_id = $1 AND aci = ANY ($2::uuid[])', [groupId, removed])
      }
      if (changed.length > 0) {
        await tx.query(
          `UPDATE group_members g SET role = c.r
           FROM unnest($2::uuid[], $3::text[]) AS c (a, r)
           WHERE g.group_id = $1 AND g.aci = c.a`,
          [groupId, changed.map((m) => m.aci), changed.map((m) => m.role)],
        )
      }
      if (added.length > 0) {
        await tx.query(
          'INSERT INTO group_members (group_id, aci, role) SELECT $1, a, r FROM unnest($2::uuid[], $3::text[]) AS m (a, r)',
          [groupId, added.map((m) => m.aci), added.map((m) => m.role)],
        )
      }
      const perms = change.permissions ?? permissions
      await tx.query(
        `UPDATE groups SET revision = $2, state_ciphertext = $3, perm_add_members = $4, perm_send_messages = $5,
                           perm_edit_info = $6, perm_pin_messages = $7, invite_link_approval = $8,
                           block_screenshotters = $9
         WHERE id = $1`,
        [
          groupId,
          revision,
          change.stateCiphertext ?? row.state_ciphertext,
          perms.addMembers,
          perms.sendMessages,
          perms.editInfo,
          perms.pinMessages,
          change.inviteLinkApproval ?? row.invite_link_approval,
          change.blockScreenshotters ?? row.block_screenshotters,
        ],
      )
      return { kind: 'patched', revision }
    })
  }

  /**
   * POST /groups/{id}/invite-link: an admin mints a fresh 128-bit link id,
   * replacing (and so revoking) any earlier link. Only its SHA-256 is stored;
   * the hex id is returned once.
   */
  async mintInviteLink(groupId: string, callerAci: string): Promise<MintLinkResult> {
    return withTransaction(this.pool, async (tx) => {
      const { rows } = await tx.query('SELECT 1 FROM groups WHERE id = $1 FOR UPDATE', [groupId])
      if (rows.length === 0) return { kind: 'not-found' }
      const { rows: caller } = await tx.query<{ role: GroupRole }>(
        'SELECT role FROM group_members WHERE group_id = $1 AND aci = $2',
        [groupId, callerAci],
      )
      if (caller[0]?.role !== 'admin') return { kind: 'forbidden' }
      const linkId = randomBytes(INVITE_LINK_ID_BYTES)
      await tx.query(
        `INSERT INTO group_invite_links (group_id, link_hash) VALUES ($1, $2)
         ON CONFLICT (group_id) DO UPDATE SET link_hash = EXCLUDED.link_hash, created_at = now()`,
        [groupId, linkHash(linkId)],
      )
      return { kind: 'minted', linkId: linkId.toString('hex') }
    })
  }

  /**
   * DELETE /groups/{id} (MSGR-33.1): an admin disbands the group. The groups
   * row is locked first, so a concurrent PATCH either commits before the
   * delete or then finds no row (not-found). The roster and the invite link
   * go by ON DELETE CASCADE; group-tagged envelopes already queued stay in
   * their mailboxes (messages.group_id carries no foreign key).
   */
  async disbandGroup(groupId: string, callerAci: string): Promise<DisbandGroupResult> {
    return withTransaction(this.pool, async (tx) => {
      const { rows } = await tx.query('SELECT 1 FROM groups WHERE id = $1 FOR UPDATE', [groupId])
      if (rows.length === 0) return { kind: 'not-found' }
      const { rows: caller } = await tx.query<{ role: GroupRole }>(
        'SELECT role FROM group_members WHERE group_id = $1 AND aci = $2',
        [groupId, callerAci],
      )
      if (caller[0]?.role !== 'admin') return { kind: 'forbidden' }
      await queueGroupDisband(tx, groupId)
      await tx.query('DELETE FROM groups WHERE id = $1', [groupId])
      return { kind: 'disbanded' }
    })
  }

  /**
   * POST /groups/join/{linkId}: add the caller as pending when the group's
   * inviteLinkApproval is on, else as member, and bump the revision. A caller
   * already on the roster gets its current role back and nothing changes.
   */
  async join(linkIdHex: string, callerAci: string): Promise<JoinGroupResult> {
    const hash = linkHash(Buffer.from(linkIdHex, 'hex'))
    return withTransaction(this.pool, async (tx) => {
      const { rows: link } = await tx.query<{ group_id: string }>(
        'SELECT group_id FROM group_invite_links WHERE link_hash = $1',
        [hash],
      )
      const groupId = link[0]?.group_id
      if (groupId === undefined) return { kind: 'not-found' }
      const { rows } = await tx.query<{ revision: number, invite_link_approval: boolean }>(
        'SELECT revision, invite_link_approval FROM groups WHERE id = $1 FOR UPDATE',
        [groupId],
      )
      const group = rows[0]
      if (group === undefined) return { kind: 'not-found' }
      // Re-read under the group lock: a re-mint that committed while this join
      // waited has revoked the link it looked up.
      const { rows: still } = await tx.query('SELECT 1 FROM group_invite_links WHERE group_id = $1 AND link_hash = $2', [groupId, hash])
      if (still.length === 0) return { kind: 'not-found' }

      const roster = await rosterOf(tx, groupId)
      const existing = roster.get(callerAci)
      if (existing !== undefined) return { kind: 'joined', id: groupId, role: existing, revision: group.revision }
      if (roster.size >= MAX_GROUP_MEMBERS) return { kind: 'group-full' }
      if (!(await shareAccounts(tx, [callerAci]))) return { kind: 'not-found' }
      const role: GroupRole = group.invite_link_approval ? 'pending' : 'member'
      const revision = group.revision + 1
      await tx.query('INSERT INTO group_members (group_id, aci, role) VALUES ($1, $2, $3)', [groupId, callerAci, role])
      await tx.query('UPDATE groups SET revision = $2 WHERE id = $1', [groupId, revision])
      return { kind: 'joined', id: groupId, role, revision }
    })
  }

  /**
   * PUT /groups/{id}/messages: the 1:1 mailbox rules (MSGR-1.6) computed over
   * the whole roster. The batch must address every device of every active
   * member; the sending device is optional (leaving it out or addressing it
   * are both valid), and anything else is extra (missing/extra wins over
   * stale); pending joiners are not members for fan-out. Each envelope is stored
   * tagged with the group id. A recipient that has blocked the sender
   * (MSGR-2.5) is dropped silently, after every check, so the reply never
   * tells the sender who blocked it.
   */
  async storeGroupBatch(batch: GroupBatch): Promise<GroupBatchResult> {
    for (let attempt = 1; ; attempt += 1) {
      const result = await this.tryStoreGroupBatch(batch, attempt === GROUP_SEND_ATTEMPTS)
      if (result !== 'retry') return result
    }
  }

  /**
   * One transaction of storeGroupBatch. Returns 'retry' when an addressed aci
   * became an active member between the unlocked pre-check and the locked
   * re-check, so its mailbox lock was never taken; on the last attempt that
   * case answers a device mismatch instead (never a false success).
   */
  private async tryStoreGroupBatch(batch: GroupBatch, lastAttempt: boolean): Promise<GroupBatchResult | 'retry'> {
    return withTransaction(this.pool, async (tx) => {
      // Unlocked pre-check: plain reads take no row or advisory lock, so a
      // missing group or a sender who may not send is answered before any
      // lock, and the lock set below comes from server state, never from the
      // request body (which may name thousands of made-up acis).
      const { rows: pre } = await tx.query<{ perm_send_messages: PermissionLevel }>(
        'SELECT perm_send_messages FROM groups WHERE id = $1',
        [batch.groupId],
      )
      const preLevel = pre[0]?.perm_send_messages
      if (preLevel === undefined) return { kind: 'not-found' }
      const preRoster = await rosterOf(tx, batch.groupId)
      if (!satisfies(preRoster.get(batch.sourceAci), preLevel)) return { kind: 'forbidden' }

      // Mailbox locks only for addressed acis that are active roster members,
      // before any other row lock (see MAILBOX_LOCK_SLOTS): one slot row per
      // member however large the group, so a large group send never holds
      // the lock of an unrelated mailbox beyond a rare slot collision. An
      // addressed aci off the roster is never locked; the locked re-check
      // reports it as an extra device.
      const addressed = [...new Set(batch.messages.map((m) => m.destinationAci))]
      const lockAcis = addressed.filter((aci) => {
        const role = preRoster.get(aci)
        return role !== undefined && role !== 'pending'
      })
      await lockMailboxes(tx, lockAcis)
      const locked = new Set(lockAcis)

      // The authoritative check, under the group row lock.
      const { rows: group } = await tx.query<{ perm_send_messages: PermissionLevel }>(
        'SELECT perm_send_messages FROM groups WHERE id = $1 FOR SHARE',
        [batch.groupId],
      )
      const sendLevel = group[0]?.perm_send_messages
      if (sendLevel === undefined) return { kind: 'not-found' }
      const roster = await rosterOf(tx, batch.groupId)
      if (!satisfies(roster.get(batch.sourceAci), sendLevel)) return { kind: 'forbidden' }

      const members = [...roster].filter(([, role]) => role !== 'pending').map(([aci]) => aci)
      const { rows: devices } = await tx.query<{ aci: string, device_id: number, registration_id: number }>(
        'SELECT aci, device_id, registration_id FROM devices WHERE aci = ANY ($1::uuid[]) ORDER BY aci, device_id FOR SHARE',
        [members],
      )
      const expected = new Map<string, { aci: string, deviceId: number, registrationId: number }>()
      const optional = new Map<string, { aci: string, deviceId: number, registrationId: number }>()
      for (const device of devices) {
        const record = { aci: device.aci, deviceId: device.device_id, registrationId: device.registration_id }
        const sending = device.aci === batch.sourceAci && device.device_id === batch.sourceDeviceId
        ;(sending ? optional : expected).set(addressKey(device.aci, device.device_id), record)
      }
      const submitted = new Map(batch.messages.map((m) => [addressKey(m.destinationAci, m.destinationDeviceId), m]))
      const missingDevices = [...expected].filter(([key]) => !submitted.has(key)).map(([, d]) => ({ aci: d.aci, deviceId: d.deviceId }))
      const extraDevices = [...submitted]
        .filter(([key]) => !expected.has(key) && !optional.has(key))
        .map(([, m]) => ({ aci: m.destinationAci, deviceId: m.destinationDeviceId }))
        .sort(byAddress)
      if (missingDevices.length > 0 || extraDevices.length > 0) {
        return { kind: 'device-mismatch', missingDevices, extraDevices }
      }
      const staleDevices = batch.messages
        .filter((m) => {
          const key = addressKey(m.destinationAci, m.destinationDeviceId)
          return (expected.get(key) ?? optional.get(key))?.registrationId !== m.destinationRegistrationId
        })
        .map((m) => ({ aci: m.destinationAci, deviceId: m.destinationDeviceId }))
        .sort(byAddress)
      if (staleDevices.length > 0) return { kind: 'stale-devices', staleDevices }

      const { rows: blockers } = await tx.query<{ blocker_aci: string }>(
        'SELECT blocker_aci FROM blocks WHERE blocked_aci = $1 AND blocker_aci = ANY ($2::uuid[])',
        [batch.sourceAci, addressed],
      )
      const blocked = new Set(blockers.map((row) => row.blocker_aci))
      const rows: EnvelopeRow[] = batch.messages
        .filter((m) => !blocked.has(m.destinationAci))
        .map((m) => ({
          guid: randomUUID(),
          destinationAci: m.destinationAci,
          destinationDeviceId: m.destinationDeviceId,
          type: m.type,
          content: m.content,
        }))
      if (rows.length === 0) return { kind: 'stored', stored: [], dropped: [] }
      // A destination that joined after the pre-check has no mailbox lock, and
      // taking it now would break the ascending order: retry the whole
      // transaction (the next pre-check locks it), or on the last attempt
      // report those addresses as extra rather than store without the lock.
      const unlocked = rows.filter((row) => !locked.has(row.destinationAci))
      if (unlocked.length > 0) {
        if (!lastAttempt) return 'retry'
        return {
          kind: 'device-mismatch',
          missingDevices: [],
          extraDevices: unlocked.map((row) => ({ aci: row.destinationAci, deviceId: row.destinationDeviceId })).sort(byAddress),
        }
      }
      await insertEnvelopes(
        tx,
        { sourceAci: batch.sourceAci, sourceDeviceId: batch.sourceDeviceId, clientTimestamp: batch.clientTimestamp, groupId: batch.groupId },
        rows,
      )
      const stored = rows.map((row) => ({ aci: row.destinationAci, deviceId: row.destinationDeviceId }))
      const dropped = await trimMailboxes(tx, stored)
      return { kind: 'stored', stored, dropped }
    })
  }
}

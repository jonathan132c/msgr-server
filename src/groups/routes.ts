import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import { MAX_DEVICE_ID, authenticatedDevice } from '../auth/device-auth.js'
import { ENVELOPE_TYPES, ENVELOPE_TYPE_CODES } from '../messages/envelope-type.js'
import type { EnvelopeType } from '../messages/envelope-type.js'
import { MAILBOX_CAP } from '../messages/message-store.js'
import type { MailboxNotifier } from '../messages/notifier.js'
import {
  ACI_PATTERN,
  BASE64_PATTERN,
  EnvelopeFieldError,
  MAX_CONTENT_CHARS,
  MAX_REGISTRATION_ID,
  MESSAGES_BODY_LIMIT,
  decodeContent,
  wakeKindOf,
} from '../messages/routes.js'
import { API_PREFIX, envelopeError, errorSchema, noQuery, rateLimitedSchema, sendError } from '../server/http.js'
import {
  GROUP_PERMISSION_KEYS,
  INVITE_LINK_ID_BYTES,
  MAX_GROUP_ENVELOPES,
  MAX_GROUP_MEMBERS,
  MAX_STATE_CIPHERTEXT_BYTES,
} from './group-store.js'
import type { GroupEnvelope, GroupMember, GroupPermissions, GroupRole, GroupStore, PermissionLevel } from './group-store.js'

/** Body limit for PUT /groups/{id}/messages: the 1:1 batch bound (MSGR-1.6), which sender-key-sized group envelopes fit (MSGR-6.1). */
export const GROUP_MESSAGES_BODY_LIMIT = MESSAGES_BODY_LIMIT

/** What the group routes need from the composition root. */
export interface GroupRouteDeps {
  readonly groups: GroupStore
  /** Told about each stored (aci, device) once its group batch has committed. */
  readonly notifier: MailboxNotifier
}

const GROUPS_PATH = `${API_PREFIX}/groups`

// The schema bound of a stateCiphertext; the exact 64 KiB is checked after
// decoding (65537 bytes still fit this many characters), so it answers 400 too.
const MAX_STATE_CHARS = Math.ceil(MAX_STATE_CIPHERTEXT_BYTES / 3) * 4

/** A link id on the wire: INVITE_LINK_ID_BYTES as hex, any case (handlers lowercase it). */
const LINK_ID_PATTERN = `^[0-9a-fA-F]{${INVITE_LINK_ID_BYTES * 2}}$`

// Fastify's info-level access lines carry the URL, and here the URL is a
// group id (who talks to whom) or an invite link id (a capability). warn
// keeps every failure line and drops only those two, as MSGR-2.5's routes do.
const IDS_IN_URL_LOG_LEVEL = 'warn'

const authedErrors = { 400: errorSchema, 401: errorSchema, 429: rateLimitedSchema }

const noContent = { type: 'null' } as const

// Wire facts the schemas below are built from. contracts/msgr-1-14-server.yaml publishes
// them, and src/groups/group-contract.test.ts pins the lane-parsed contract to these values.
/** POST /v1/groups body fields in schema order (MSGR-6.1, blockScreenshotters MSGR-33.18); only members, stateCiphertext and permissions are required. */
export const CREATE_GROUP_FIELDS = ['members', 'stateCiphertext', 'permissions', 'inviteLinkApproval', 'blockScreenshotters'] as const
/** The required POST /v1/groups body fields (MSGR-6.1). */
export const CREATE_GROUP_REQUIRED = ['members', 'stateCiphertext', 'permissions'] as const
/** PATCH /v1/groups/:id body fields in schema order (MSGR-6.1, blockScreenshotters MSGR-33.18); only revision is required, with at least one other. */
export const PATCH_GROUP_FIELDS = ['revision', 'members', 'permissions', 'stateCiphertext', 'inviteLinkApproval', 'blockScreenshotters'] as const
/** The required PATCH /v1/groups/:id body fields (MSGR-6.1). */
export const PATCH_GROUP_REQUIRED = ['revision'] as const
/** GET /v1/groups/:id 200 body fields (MSGR-6.1, blockScreenshotters MSGR-33.18), all required and never null. */
export const GROUP_RECORD_FIELDS = ['id', 'revision', 'members', 'permissions', 'stateCiphertext', 'inviteLinkApproval', 'blockScreenshotters'] as const
/** Member roles a create body may name (MSGR-6.1): pending exists only through an invite-link join. */
export const CREATE_MEMBER_ROLES = ['admin', 'member'] as const satisfies readonly GroupRole[]
/** Member roles a PATCH roster and a GET record carry (MSGR-6.1): a pending join is echoed as pending. */
export const ROSTER_MEMBER_ROLES = ['admin', 'member', 'pending'] as const satisfies readonly GroupRole[]
/** The level each permission key takes (MSGR-6.1), exact lowercase spellings. */
export const PERMISSION_LEVELS = ['admins', 'members'] as const satisfies readonly PermissionLevel[]

const level = { type: 'string', enum: [...PERMISSION_LEVELS] } as const

const permissionsSchema = {
  type: 'object',
  additionalProperties: false,
  required: [...GROUP_PERMISSION_KEYS],
  properties: Object.fromEntries(GROUP_PERMISSION_KEYS.map((key) => [key, level])),
} as const

const aciString = { type: 'string', pattern: ACI_PATTERN } as const

function memberSchema(roles: readonly GroupRole[]) {
  return {
    type: 'object',
    additionalProperties: false,
    required: ['aci', 'role'],
    properties: { aci: aciString, role: { type: 'string', enum: [...roles] } },
  } as const
}

const stateCiphertextSchema = { type: 'string', minLength: 1, maxLength: MAX_STATE_CHARS, pattern: BASE64_PATTERN } as const

const groupParams = {
  type: 'object',
  additionalProperties: false,
  required: ['id'],
  properties: { id: aciString },
} as const

const addressList = {
  type: 'array',
  items: {
    type: 'object',
    additionalProperties: false,
    required: ['aci', 'deviceId'],
    properties: { aci: { type: 'string' }, deviceId: { type: 'integer' } },
  },
} as const

interface WireMember {
  aci: string
  role: GroupRole
}

interface CreateBody {
  members: WireMember[]
  stateCiphertext: string
  permissions: GroupPermissions
  inviteLinkApproval?: boolean
  blockScreenshotters?: boolean
}

interface PatchBody {
  revision: number
  members?: WireMember[]
  permissions?: GroupPermissions
  stateCiphertext?: string
  inviteLinkApproval?: boolean
  blockScreenshotters?: boolean
}

interface WireGroupEnvelope {
  destinationAci: string
  destinationDeviceId: number
  destinationRegistrationId: number
  type: EnvelopeType
  content: string
}

interface GroupBatchBody {
  timestamp: number
  messages: WireGroupEnvelope[]
}

/** Lowercase every aci and refuse a repeated one; the message names the index, never the aci. */
function toMembers(members: readonly WireMember[]): GroupMember[] {
  const seen = new Set<string>()
  return members.map((member, i) => {
    const aci = member.aci.toLowerCase()
    if (seen.has(aci)) throw new EnvelopeFieldError(`members[${i}].aci repeats an earlier member`)
    seen.add(aci)
    return { aci, role: member.role }
  })
}

function decodeState(value: string): Buffer {
  return decodeContent(value, 'stateCiphertext', MAX_STATE_CIPHERTEXT_BYTES)
}

function toGroupEnvelopes(messages: readonly WireGroupEnvelope[]): GroupEnvelope[] {
  const seen = new Set<string>()
  // No valid batch names more accounts than a group can hold.
  const destinations = new Set(messages.map((message) => message.destinationAci.toLowerCase()))
  if (destinations.size > MAX_GROUP_MEMBERS) {
    throw new EnvelopeFieldError(`messages name more than ${MAX_GROUP_MEMBERS} distinct destinationAci values`)
  }
  return messages.map((message, i) => {
    const destinationAci = message.destinationAci.toLowerCase()
    const key = `${destinationAci}.${message.destinationDeviceId}`
    if (seen.has(key)) throw new EnvelopeFieldError(`messages[${i}] repeats an earlier (destinationAci, destinationDeviceId)`)
    seen.add(key)
    return {
      destinationAci,
      destinationDeviceId: message.destinationDeviceId,
      destinationRegistrationId: message.destinationRegistrationId,
      type: ENVELOPE_TYPE_CODES[message.type],
      content: decodeContent(message.content, `messages[${i}].content`),
    }
  })
}

/** Run a post-schema validation step; an EnvelopeFieldError becomes the 400 envelope. */
function validated<T>(request: FastifyRequest, reply: FastifyReply, fn: () => T): T | undefined {
  try {
    return fn()
  } catch (err) {
    if (err instanceof EnvelopeFieldError) {
      void sendError(request, reply, 400, 'VALIDATION_FAILED', err.message)
      return undefined
    }
    throw err
  }
}

/**
 * Groups (MSGR-6.1-SERVER), all device-authenticated:
 * - POST /v1/groups {members: [{aci, role: admin|member}], stateCiphertext,
 *   permissions: {addMembers, sendMessages, editInfo, pinMessages: admins|members},
 *   inviteLinkApproval?, blockScreenshotters?} -> 200 {id, revision}. The
 *   caller is always an admin; blockScreenshotters defaults to false.
 * - GET /v1/groups/:id -> 200 {id, revision, members: [{aci, role}],
 *   permissions, stateCiphertext, inviteLinkApproval, blockScreenshotters}
 *   for an active member; clients refetch it after a 409 and build their
 *   fan-out from it.
 * - PATCH /v1/groups/:id {revision, members?, permissions?, stateCiphertext?,
 *   inviteLinkApproval?, blockScreenshotters?} -> 200 {revision}; members is
 *   the full replacement roster (a pending join that stays pending is echoed
 *   as role 'pending'); a stale revision -> 409 {error: REVISION_MISMATCH,
 *   revision: <current>}. blockScreenshotters (MSGR-33.18) is admin-only: any
 *   other caller who sends it, even with its current value and whatever
 *   editInfo says, gets 403; a change bumps the revision.
 * - DELETE /v1/groups/:id -> 204, admins only (MSGR-33.1): the group, its
 *   roster and its invite link go in one transaction, and every group route
 *   answers 404 for that id from then on; 403 for a member, pending or
 *   non-member caller; 404 for an unknown id.
 * - PUT /v1/groups/:id/messages {timestamp, messages: [{destinationAci,
 *   destinationDeviceId, destinationRegistrationId, type, content}]} -> 200 {},
 *   or 409 {error, missingDevices, extraDevices} / 410 {error, staleDevices},
 *   each a list of {aci, deviceId}. Delivered envelopes carry groupId.
 * - POST /v1/groups/:id/invite-link -> 200 {linkId} (32 hex chars), admins only.
 * - POST /v1/groups/join/:linkId -> 200 {id, role: member|pending, revision},
 *   404 for an unknown or replaced link, 409 GROUP_FULL.
 * These shapes are this ticket's choice (the spec preamble names no group
 * routes); MSGR-6.2-ANDROID and MSGR-6.3-IOS code against them. MSGR-1.14
 * publishes the create, PATCH and GET bodies as the server-owned contracts in
 * contracts/msgr-1-14-server.yaml; change them together with that file.
 *
 * Group ids and link ids never reach a log line, and neither does any
 * ciphertext. Register these only inside the scope that installs device auth
 * and the rate limiter (buildApp does).
 */
export function registerGroupRoutes(scope: FastifyInstance, deps: GroupRouteDeps): void {
  scope.post<{ Body: CreateBody }>(
    GROUPS_PATH,
    {
      logLevel: IDS_IN_URL_LOG_LEVEL,
      schema: {
        querystring: noQuery,
        body: {
          type: 'object',
          additionalProperties: false,
          required: [...CREATE_GROUP_REQUIRED],
          properties: {
            members: { type: 'array', maxItems: MAX_GROUP_MEMBERS, items: memberSchema(CREATE_MEMBER_ROLES) },
            stateCiphertext: stateCiphertextSchema,
            permissions: permissionsSchema,
            inviteLinkApproval: { type: 'boolean' },
            blockScreenshotters: { type: 'boolean' },
          },
        },
        response: {
          200: {
            type: 'object',
            additionalProperties: false,
            required: ['id', 'revision'],
            properties: { id: { type: 'string' }, revision: { type: 'integer' } },
          },
          ...authedErrors,
        },
      },
    },
    async (request, reply) => {
      const input = validated(request, reply, () => ({
        members: toMembers(request.body.members),
        stateCiphertext: decodeState(request.body.stateCiphertext),
      }))
      if (input === undefined) return reply
      const device = authenticatedDevice(request)
      const result = await deps.groups.create(device.aci, {
        members: input.members,
        stateCiphertext: input.stateCiphertext,
        permissions: request.body.permissions,
        inviteLinkApproval: request.body.inviteLinkApproval ?? false,
        blockScreenshotters: request.body.blockScreenshotters ?? false,
      })
      switch (result.kind) {
        case 'unknown-member':
          return sendError(request, reply, 400, 'VALIDATION_FAILED', 'a listed member has no account')
        case 'too-many-members':
          return sendError(request, reply, 400, 'VALIDATION_FAILED', `at most ${MAX_GROUP_MEMBERS} members, the creator included`)
        case 'created':
          return reply.status(200).send({ id: result.id, revision: result.revision })
      }
    },
  )

  scope.get<{ Params: { id: string } }>(
    `${GROUPS_PATH}/:id`,
    {
      logLevel: IDS_IN_URL_LOG_LEVEL,
      schema: {
        querystring: noQuery,
        params: groupParams,
        response: {
          200: {
            type: 'object',
            additionalProperties: false,
            required: [...GROUP_RECORD_FIELDS],
            properties: {
              id: { type: 'string' },
              revision: { type: 'integer' },
              members: { type: 'array', items: memberSchema(ROSTER_MEMBER_ROLES) },
              permissions: permissionsSchema,
              stateCiphertext: { type: 'string' },
              inviteLinkApproval: { type: 'boolean' },
              blockScreenshotters: { type: 'boolean' },
            },
          },
          403: errorSchema,
          404: errorSchema,
          ...authedErrors,
        },
      },
    },
    async (request, reply) => {
      const device = authenticatedDevice(request)
      const result = await deps.groups.get(request.params.id.toLowerCase(), device.aci)
      switch (result.kind) {
        case 'not-found':
          return sendError(request, reply, 404, 'NOT_FOUND', 'no such group')
        case 'forbidden':
          return sendError(request, reply, 403, 'FORBIDDEN', 'not a member of this group')
        case 'found':
          return reply.status(200).send({
            id: result.group.id,
            revision: result.group.revision,
            members: result.group.members,
            permissions: result.group.permissions,
            stateCiphertext: result.group.stateCiphertext.toString('base64'),
            inviteLinkApproval: result.group.inviteLinkApproval,
            blockScreenshotters: result.group.blockScreenshotters,
          })
      }
    },
  )

  scope.patch<{ Params: { id: string }, Body: PatchBody }>(
    `${GROUPS_PATH}/:id`,
    {
      logLevel: IDS_IN_URL_LOG_LEVEL,
      schema: {
        querystring: noQuery,
        params: groupParams,
        body: {
          type: 'object',
          additionalProperties: false,
          required: [...PATCH_GROUP_REQUIRED],
          // revision alone changes nothing: at least one change must ride with it.
          minProperties: 2,
          properties: {
            revision: { type: 'integer', minimum: 1, maximum: 2_147_483_647 },
            members: { type: 'array', maxItems: MAX_GROUP_MEMBERS, items: memberSchema(ROSTER_MEMBER_ROLES) },
            permissions: permissionsSchema,
            stateCiphertext: stateCiphertextSchema,
            inviteLinkApproval: { type: 'boolean' },
            blockScreenshotters: { type: 'boolean' },
          },
        },
        response: {
          200: {
            type: 'object',
            additionalProperties: false,
            required: ['revision'],
            properties: { revision: { type: 'integer' } },
          },
          403: errorSchema,
          404: errorSchema,
          409: {
            type: 'object',
            additionalProperties: false,
            required: ['error', 'revision'],
            properties: { error: envelopeError, revision: { type: 'integer' } },
          },
          ...authedErrors,
        },
      },
    },
    async (request, reply) => {
      const body = request.body
      const input = validated(request, reply, () => ({
        ...(body.members === undefined ? {} : { members: toMembers(body.members) }),
        ...(body.stateCiphertext === undefined ? {} : { stateCiphertext: decodeState(body.stateCiphertext) }),
      }))
      if (input === undefined) return reply
      const device = authenticatedDevice(request)
      const result = await deps.groups.patch(request.params.id.toLowerCase(), device.aci, {
        revision: body.revision,
        ...input,
        ...(body.permissions === undefined ? {} : { permissions: body.permissions }),
        ...(body.inviteLinkApproval === undefined ? {} : { inviteLinkApproval: body.inviteLinkApproval }),
        ...(body.blockScreenshotters === undefined ? {} : { blockScreenshotters: body.blockScreenshotters }),
      })
      switch (result.kind) {
        case 'not-found':
          return sendError(request, reply, 404, 'NOT_FOUND', 'no such group')
        case 'forbidden':
          return sendError(request, reply, 403, 'FORBIDDEN', result.reason)
        case 'revision-mismatch':
          return reply.status(409).send({
            error: { code: 'REVISION_MISMATCH', message: 'the group changed since that revision', requestId: request.id },
            revision: result.revision,
          })
        case 'invalid':
          return sendError(request, reply, 400, 'VALIDATION_FAILED', result.reason)
        case 'unknown-member':
          return sendError(request, reply, 400, 'VALIDATION_FAILED', 'a listed member has no account')
        case 'patched':
        case 'deleted':
          return reply.status(200).send({ revision: result.revision })
      }
    },
  )

  scope.delete<{ Params: { id: string } }>(
    `${GROUPS_PATH}/:id`,
    {
      logLevel: IDS_IN_URL_LOG_LEVEL,
      schema: {
        querystring: noQuery,
        params: groupParams,
        response: { 204: noContent, 403: errorSchema, 404: errorSchema, ...authedErrors },
      },
    },
    async (request, reply) => {
      const device = authenticatedDevice(request)
      const result = await deps.groups.disbandGroup(request.params.id.toLowerCase(), device.aci)
      switch (result.kind) {
        case 'not-found':
          return sendError(request, reply, 404, 'NOT_FOUND', 'no such group')
        case 'forbidden':
          return sendError(request, reply, 403, 'FORBIDDEN', 'only an admin can disband the group')
        case 'disbanded':
          return reply.status(204).send()
      }
    },
  )

  scope.put<{ Params: { id: string }, Body: GroupBatchBody }>(
    `${GROUPS_PATH}/:id/messages`,
    {
      logLevel: IDS_IN_URL_LOG_LEVEL,
      bodyLimit: GROUP_MESSAGES_BODY_LIMIT,
      schema: {
        querystring: noQuery,
        params: groupParams,
        body: {
          type: 'object',
          additionalProperties: false,
          required: ['timestamp', 'messages'],
          properties: {
            timestamp: { type: 'integer', minimum: 0, maximum: Number.MAX_SAFE_INTEGER },
            messages: {
              type: 'array',
              minItems: 1,
              maxItems: MAX_GROUP_ENVELOPES,
              items: {
                type: 'object',
                additionalProperties: false,
                required: ['destinationAci', 'destinationDeviceId', 'destinationRegistrationId', 'type', 'content'],
                properties: {
                  destinationAci: aciString,
                  destinationDeviceId: { type: 'integer', minimum: 1, maximum: MAX_DEVICE_ID },
                  destinationRegistrationId: { type: 'integer', minimum: 0, maximum: MAX_REGISTRATION_ID },
                  type: { type: 'string', enum: [...ENVELOPE_TYPES] },
                  content: { type: 'string', minLength: 1, maxLength: MAX_CONTENT_CHARS, pattern: BASE64_PATTERN },
                },
              },
            },
          },
        },
        response: {
          200: { type: 'object', additionalProperties: false, properties: {} },
          403: errorSchema,
          404: errorSchema,
          409: {
            type: 'object',
            additionalProperties: false,
            required: ['error', 'missingDevices', 'extraDevices'],
            properties: { error: envelopeError, missingDevices: addressList, extraDevices: addressList },
          },
          410: {
            type: 'object',
            additionalProperties: false,
            required: ['error', 'staleDevices'],
            properties: { error: envelopeError, staleDevices: addressList },
          },
          ...authedErrors,
        },
      },
    },
    async (request, reply) => {
      const messages = validated(request, reply, () => toGroupEnvelopes(request.body.messages))
      if (messages === undefined) return reply
      const sender = authenticatedDevice(request)
      const result = await deps.groups.storeGroupBatch({
        groupId: request.params.id.toLowerCase(),
        sourceAci: sender.aci,
        sourceDeviceId: sender.deviceId,
        clientTimestamp: request.body.timestamp,
        messages,
      })
      switch (result.kind) {
        case 'not-found':
          return sendError(request, reply, 404, 'NOT_FOUND', 'no such group')
        case 'forbidden':
          return sendError(request, reply, 403, 'FORBIDDEN', 'not allowed to send to this group')
        case 'device-mismatch':
          return reply.status(409).send({
            error: { code: 'MISMATCHED_DEVICES', message: 'the batch does not address the group\'s current devices', requestId: request.id },
            missingDevices: result.missingDevices,
            extraDevices: result.extraDevices,
          })
        case 'stale-devices':
          return reply.status(410).send({
            error: { code: 'STALE_DEVICES', message: 'some destinationRegistrationIds are out of date', requestId: request.id },
            staleDevices: result.staleDevices,
          })
        case 'stored':
          // Device ids and counts only: neither content nor a member's aci reaches a log line.
          for (const trim of result.dropped) {
            request.log.warn(
              { destinationDeviceId: trim.deviceId, dropped: trim.dropped, cap: MAILBOX_CAP },
              'mailbox cap reached; dropped oldest envelopes',
            )
          }
          // storeGroupBatch has returned, so its transaction has committed. Only
          // stored mailboxes are notified: a recipient that blocked the sender
          // gets no drain and no push wake. Each mailbox's wake follows its own
          // envelope's type, so a group typing indicator wakes no one (MSGR-5.16-SERVER);
          // toGroupEnvelopes refused repeated addresses, so the key is unique.
          const wireEnvelopes = new Map(request.body.messages.map((message) => [
            `${message.destinationAci.toLowerCase()}.${message.destinationDeviceId}`, message,
          ]))
          for (const mailbox of result.stored) {
            deps.notifier.notify(mailbox.aci, mailbox.deviceId, (err) => {
              request.log.error({ err }, 'mailbox listener failed')
            }, wakeKindOf(wireEnvelopes.get(`${mailbox.aci.toLowerCase()}.${mailbox.deviceId}`)))
          }
          return reply.status(200).send({})
      }
    },
  )

  scope.post<{ Params: { id: string } }>(
    `${GROUPS_PATH}/:id/invite-link`,
    {
      logLevel: IDS_IN_URL_LOG_LEVEL,
      schema: {
        querystring: noQuery,
        params: groupParams,
        response: {
          200: {
            type: 'object',
            additionalProperties: false,
            required: ['linkId'],
            properties: { linkId: { type: 'string' } },
          },
          403: errorSchema,
          404: errorSchema,
          ...authedErrors,
        },
      },
    },
    async (request, reply) => {
      const device = authenticatedDevice(request)
      const result = await deps.groups.mintInviteLink(request.params.id.toLowerCase(), device.aci)
      switch (result.kind) {
        case 'not-found':
          return sendError(request, reply, 404, 'NOT_FOUND', 'no such group')
        case 'forbidden':
          return sendError(request, reply, 403, 'FORBIDDEN', 'only an admin can mint an invite link')
        case 'minted':
          return reply.status(200).send({ linkId: result.linkId })
      }
    },
  )

  scope.post<{ Params: { linkId: string } }>(
    `${GROUPS_PATH}/join/:linkId`,
    {
      logLevel: IDS_IN_URL_LOG_LEVEL,
      schema: {
        querystring: noQuery,
        params: {
          type: 'object',
          additionalProperties: false,
          required: ['linkId'],
          properties: { linkId: { type: 'string', pattern: LINK_ID_PATTERN } },
        },
        response: {
          200: {
            type: 'object',
            additionalProperties: false,
            required: ['id', 'role', 'revision'],
            properties: {
              id: { type: 'string' },
              role: { type: 'string', enum: ['admin', 'member', 'pending'] },
              revision: { type: 'integer' },
            },
          },
          404: errorSchema,
          409: errorSchema,
          ...authedErrors,
        },
      },
    },
    async (request, reply) => {
      const device = authenticatedDevice(request)
      const result = await deps.groups.join(request.params.linkId.toLowerCase(), device.aci)
      switch (result.kind) {
        case 'not-found':
          return sendError(request, reply, 404, 'NOT_FOUND', 'no such invite link')
        case 'group-full':
          return sendError(request, reply, 409, 'GROUP_FULL', `the group already has ${MAX_GROUP_MEMBERS} members`)
        case 'joined':
          return reply.status(200).send({ id: result.id, role: result.role, revision: result.revision })
      }
    },
  )
}

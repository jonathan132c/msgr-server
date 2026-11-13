import type { FastifyInstance } from 'fastify'
import { MAX_DEVICE_ID, authenticatedDevice } from '../auth/device-auth.js'
import { API_PREFIX, envelopeError, errorSchema, noQuery, rateLimitedSchema, sendError } from '../server/http.js'
import { ENVELOPE_CALL, ENVELOPE_CIPHERTEXT, ENVELOPE_PREKEY, ENVELOPE_TYPES, ENVELOPE_TYPE_CODES, ENVELOPE_TYPING } from './envelope-type.js'
import type { EnvelopeType } from './envelope-type.js'
import type { DeliveryMetrics } from '../metrics/registry.js'
import { MAILBOX_CAP, deliveredEnvelopeSchema } from './message-store.js'
import type { MessageStore, OutgoingEnvelope } from './message-store.js'
import type { MailboxNotifier, WakeKind } from './notifier.js'

/** Fewest and most envelopes in one PUT /messages batch (ticket MSGR-1.6). */
export const MAX_BATCH_MESSAGES = 50

/** Most envelopes one GET /messages page returns (ticket MSGR-1.7: "oldest-first, up to 100"). */
export const GET_MESSAGES_LIMIT = 100

/** Largest decoded envelope content in bytes: 256 KiB (ticket MSGR-1.6). */
export const MAX_CONTENT_BYTES = 256 * 1024

/**
 * Base64 length of MAX_CONTENT_BYTES, padded. The schema bound only keeps a
 * hostile body from carrying more; the exact decoded size is checked after
 * decoding, so the 400 names the envelope that is too large. Shared with the
 * MSGR-6.1 group batch route.
 */
export const MAX_CONTENT_CHARS = Math.ceil(MAX_CONTENT_BYTES / 3) * 4

/** The schema pattern of a base64 field; decodeContent then checks it is canonical. */
export const BASE64_PATTERN = '^[A-Za-z0-9+/]*={0,2}$'

/**
 * Body limit for PUT /messages: a full batch of maximum-size envelopes plus
 * JSON overhead. Fastify's 1 MiB default would answer a valid batch with 413
 * before validation ever ran (ticket MSGR-1.6).
 */
export const MESSAGES_BODY_LIMIT = MAX_BATCH_MESSAGES * (MAX_CONTENT_CHARS + 1024) + 64 * 1024

/** Largest destinationRegistrationId accepted: devices.registration_id is a Postgres integer. */
export const MAX_REGISTRATION_ID = 2_147_483_647

/** What the message routes need from the composition root. */
export interface MessageRouteDeps {
  readonly messages: MessageStore
  /** Told about each addressed device once its batch has committed. */
  readonly notifier: MailboxNotifier
  /** Delivery counters for /metrics; DELETE /messages/:guid counts as an ack. */
  readonly metrics: DeliveryMetrics
}

interface WireEnvelope {
  destinationDeviceId: number
  destinationRegistrationId: number
  type: EnvelopeType
  content: string
  /**
   * MSGR-8.1-SERVER wire contract: true marks a `call` envelope that carries a
   * call OFFER, the one call message that warrants a VoIP / high-priority wake.
   * Offer, answer, ICE, hangup and busy all share the cleartext type `call`
   * and the server cannot read the ciphertext, so the sender has to say so;
   * MSGR-8.2-ANDROID and MSGR-8.3-IOS set it on the offer envelope only.
   * Absent or false means the ordinary wake: a missed offer degrades to an
   * ordinary wake, whereas an iOS VoIP push that never reports a CallKit call
   * gets the app killed and its VoIP delivery revoked. It only drives the push
   * decision and is never stored or redelivered.
   */
  callOffer?: boolean
}

interface SubmitBody {
  timestamp: number
  messages: WireEnvelope[]
}

/** An aci path parameter: a UUID, any case (handlers lowercase it); shared by the MSGR-2.5 block routes. */
export const ACI_PATTERN = '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$'

/** An envelope guid: the same UUID shape as an aci (messages.guid is a uuid column). */
export const GUID_PATTERN = ACI_PATTERN

const deviceList = { type: 'array', items: { type: 'integer' } } as const

/** A field that failed post-schema validation; its message names the field and index, never its value. */
export class EnvelopeFieldError extends Error {}

/**
 * Decode one base64 field (an envelope's content; MSGR-6.1's group
 * stateCiphertext with its own maxBytes). The bytes stay opaque: only their
 * length and that the base64 is canonical are checked (Buffer.from silently
 * drops stray trailing characters, so the value must round-trip, padding aside).
 */
export function decodeContent(value: string, field: string, maxBytes: number = MAX_CONTENT_BYTES): Buffer {
  const buf = Buffer.from(value, 'base64')
  const canonical = buf.toString('base64').replace(/=+$/, '') === value.replace(/=+$/, '')
  if (!canonical || buf.length === 0) throw new EnvelopeFieldError(`${field} must be non-empty base64`)
  if (buf.length > maxBytes) throw new EnvelopeFieldError(`${field} must decode to at most ${maxBytes} bytes`)
  return buf
}

/**
 * The wake one wire envelope asks for: a call offer only when the sender
 * flagged it (MSGR-8.1); none at all for a typing indicator (MSGR-5.16-SERVER),
 * which is worthless by the time a woken app could show it and must never
 * surface as an alert before a message is sent. The schema refuses callOffer
 * on anything but a call envelope, so the two never collide.
 *
 * Only a prekey or ciphertext envelope is 'alertable' (MSGR-1.17-SERVER): a
 * sync, receipt or non-offer call wake is background-only, so a Desktop draft
 * sync never re-alerts the phone for older mail it was already alerted for.
 * A story (MSGR-23.1-SERVER) is 'ordinary' for the same reason: posting one
 * must never ring a phone, even while older alert-worthy mail is pending, so
 * it is deliberately left on the background (content-available / FCM
 * data-only) fallthrough below rather than joining prekey/ciphertext.
 */
export function wakeKindOf(
  message: { readonly type?: string, readonly callOffer?: boolean } | undefined,
): WakeKind {
  if (message?.callOffer === true) return 'call-offer'
  if (message?.type === ENVELOPE_TYPING) return 'none'
  if (message?.type === ENVELOPE_PREKEY || message?.type === ENVELOPE_CIPHERTEXT) return 'alertable'
  return 'ordinary'
}

function toEnvelopes(messages: readonly WireEnvelope[]): OutgoingEnvelope[] {
  const seen = new Set<number>()
  return messages.map((message, i) => {
    if (seen.has(message.destinationDeviceId)) {
      throw new EnvelopeFieldError(`messages[${i}].destinationDeviceId repeats an earlier device`)
    }
    seen.add(message.destinationDeviceId)
    return {
      destinationDeviceId: message.destinationDeviceId,
      destinationRegistrationId: message.destinationRegistrationId,
      type: ENVELOPE_TYPE_CODES[message.type],
      content: decodeContent(message.content, `messages[${i}].content`),
    }
  })
}

/**
 * PUT /v1/messages/:aci (MSGR-1.6): one ciphertext per recipient device; and
 * the pull fallback for clients that cannot hold a socket (MSGR-1.7):
 * GET /v1/messages (oldest first, up to GET_MESSAGES_LIMIT, with a more flag)
 * and DELETE /v1/messages/:guid (ack one envelope, 404 when it is not in the
 * caller's own mailbox). Register them only inside the scope that installs
 * device auth and the rate limiter (buildApp does): the sender and the
 * mailbox owner are always the authenticated device, and the PUT schema
 * refuses any source field in the body. An item's optional `callOffer` flag
 * (MSGR-8.1-SERVER, `call` envelopes only) makes the recipient's push wake a
 * VoIP / high-priority one; it is never stored.
 */
export function registerMessageRoutes(scope: FastifyInstance, deps: MessageRouteDeps): void {
  scope.put<{ Params: { aci: string }, Body: SubmitBody }>(
    `${API_PREFIX}/messages/:aci`,
    {
      bodyLimit: MESSAGES_BODY_LIMIT,
      schema: {
        querystring: noQuery,
        params: {
          type: 'object',
          additionalProperties: false,
          required: ['aci'],
          properties: { aci: { type: 'string', pattern: ACI_PATTERN } },
        },
        body: {
          type: 'object',
          additionalProperties: false,
          required: ['timestamp', 'messages'],
          properties: {
            timestamp: { type: 'integer', minimum: 0, maximum: Number.MAX_SAFE_INTEGER },
            messages: {
              type: 'array',
              minItems: 1,
              maxItems: MAX_BATCH_MESSAGES,
              items: {
                type: 'object',
                additionalProperties: false,
                required: ['destinationDeviceId', 'destinationRegistrationId', 'type', 'content'],
                properties: {
                  destinationDeviceId: { type: 'integer', minimum: 1, maximum: MAX_DEVICE_ID },
                  destinationRegistrationId: { type: 'integer', minimum: 0, maximum: MAX_REGISTRATION_ID },
                  type: { type: 'string', enum: [...ENVELOPE_TYPES] },
                  content: { type: 'string', minLength: 1, maxLength: MAX_CONTENT_CHARS, pattern: BASE64_PATTERN },
                  callOffer: { type: 'boolean' },
                },
                // MSGR-8.1: an offer flag on anything but a call envelope is a client bug, refused loudly.
                if: { required: ['callOffer'], properties: { callOffer: { const: true } } },
                then: { properties: { type: { const: ENVELOPE_CALL } } },
              },
            },
          },
        },
        response: {
          // The spec fixes no 200 body; an empty object leaves room to add fields.
          200: { type: 'object', additionalProperties: false, properties: {} },
          400: errorSchema,
          401: errorSchema,
          404: errorSchema,
          409: {
            type: 'object',
            additionalProperties: false,
            required: ['error', 'missingDevices', 'extraDevices'],
            properties: { error: envelopeError, missingDevices: deviceList, extraDevices: deviceList },
          },
          410: {
            type: 'object',
            additionalProperties: false,
            required: ['error', 'staleDevices'],
            properties: { error: envelopeError, staleDevices: deviceList },
          },
          429: rateLimitedSchema,
        },
      },
    },
    async (request, reply) => {
      let messages: OutgoingEnvelope[]
      try {
        messages = toEnvelopes(request.body.messages)
      } catch (err) {
        if (err instanceof EnvelopeFieldError) return sendError(request, reply, 400, 'VALIDATION_FAILED', err.message)
        throw err
      }

      const sender = authenticatedDevice(request)
      const destinationAci = request.params.aci.toLowerCase()
      const result = await deps.messages.storeBatch({
        destinationAci,
        sourceAci: sender.aci,
        sourceDeviceId: sender.deviceId,
        clientTimestamp: request.body.timestamp,
        messages,
      })
      switch (result.kind) {
        case 'unknown-recipient':
          return sendError(request, reply, 404, 'NOT_FOUND', 'no account with that aci')
        case 'device-mismatch':
          return reply.status(409).send({
            error: { code: 'MISMATCHED_DEVICES', message: 'the batch does not address the recipient\'s current devices', requestId: request.id },
            missingDevices: result.missingDevices,
            extraDevices: result.extraDevices,
          })
        case 'stale-devices':
          return reply.status(410).send({
            error: { code: 'STALE_DEVICES', message: 'some destinationRegistrationIds are out of date', requestId: request.id },
            staleDevices: result.staleDevices,
          })
        case 'blocked':
          // MSGR-2.5: the recipient has blocked the sender. Nothing was stored,
          // so nothing is notified (no WebSocket drain, no push wake) and
          // nothing is logged; the reply must stay byte-identical to the
          // 'stored' reply below, or the sender could detect the block.
          // storeBatch ran (and rolled back) the same INSERT and trim, so the
          // database share of the latency matches too (MSGR-11.5).
          return reply.status(200).send({})
        case 'stored':
          // Counts and device ids only: an envelope's content never reaches a log line.
          for (const trim of result.dropped) {
            request.log.warn(
              { destinationDeviceId: trim.destinationDeviceId, dropped: trim.dropped, cap: MAILBOX_CAP },
              'mailbox cap reached; dropped oldest envelopes',
            )
          }
          // storeBatch has returned, so its transaction has committed: listeners
          // never learn of rows that could still roll back. toEnvelopes kept the
          // body's order, so messages[i] is request.body.messages[i].
          messages.forEach((message, i) => {
            deps.notifier.notify(
              destinationAci,
              message.destinationDeviceId,
              (err) => {
                request.log.error({ err }, 'mailbox listener failed')
              },
              wakeKindOf(request.body.messages[i]),
            )
          })
          return reply.status(200).send({})
      }
    },
  )

  scope.get(
    `${API_PREFIX}/messages`,
    {
      schema: {
        querystring: noQuery,
        response: {
          200: {
            type: 'object',
            additionalProperties: false,
            required: ['messages', 'more'],
            properties: {
              messages: { type: 'array', maxItems: GET_MESSAGES_LIMIT, items: deliveredEnvelopeSchema },
              more: { type: 'boolean' },
            },
          },
          400: errorSchema,
          401: errorSchema,
          429: rateLimitedSchema,
        },
      },
    },
    async (request, reply) => {
      const device = authenticatedDevice(request)
      const page = await deps.messages.listPending(device.aci, device.deviceId, GET_MESSAGES_LIMIT)
      return reply.status(200).send({ messages: page.messages, more: page.more })
    },
  )

  scope.delete<{ Params: { guid: string } }>(
    `${API_PREFIX}/messages/:guid`,
    {
      schema: {
        querystring: noQuery,
        params: {
          type: 'object',
          additionalProperties: false,
          required: ['guid'],
          properties: { guid: { type: 'string', pattern: GUID_PATTERN } },
        },
        response: {
          // Like PUT: the spec fixes no body, so an empty object leaves room to add fields.
          200: { type: 'object', additionalProperties: false, properties: {} },
          400: errorSchema,
          401: errorSchema,
          404: errorSchema,
          429: rateLimitedSchema,
        },
      },
    },
    async (request, reply) => {
      const device = authenticatedDevice(request)
      const guid = request.params.guid.toLowerCase()
      const result = await deps.messages.deleteByGuid(guid, device.aci, device.deviceId)
      switch (result.kind) {
        case 'not-found':
          return sendError(request, reply, 404, 'NOT_FOUND', 'no such envelope')
        case 'deleted':
          deps.metrics.recordAck(guid)
          return reply.status(200).send({})
      }
    },
  )
}

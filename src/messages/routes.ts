import type { FastifyInstance } from 'fastify'
import { MAX_DEVICE_ID, authenticatedDevice } from '../auth/device-auth.js'
import { API_PREFIX, envelopeError, errorSchema, noQuery, rateLimitedSchema, sendError } from '../server/http.js'
import { ENVELOPE_TYPES, ENVELOPE_TYPE_CODES } from './envelope-type.js'
import type { EnvelopeType } from './envelope-type.js'
import { MAILBOX_CAP } from './message-store.js'
import type { MessageStore, OutgoingEnvelope } from './message-store.js'
import type { MailboxNotifier } from './notifier.js'

/** Fewest and most envelopes in one PUT /messages batch (ticket MSGR-1.6). */
export const MAX_BATCH_MESSAGES = 50

/** Largest decoded envelope content in bytes: 256 KiB (ticket MSGR-1.6). */
export const MAX_CONTENT_BYTES = 256 * 1024

// Base64 of MAX_CONTENT_BYTES, padded. The schema bound only keeps a hostile
// body from carrying more; the exact decoded size is checked after decoding,
// so the 400 names the envelope that is too large.
const MAX_CONTENT_CHARS = Math.ceil(MAX_CONTENT_BYTES / 3) * 4

/**
 * Body limit for PUT /messages: a full batch of maximum-size envelopes plus
 * JSON overhead. Fastify's 1 MiB default would answer a valid batch with 413
 * before validation ever ran (ticket MSGR-1.6).
 */
export const MESSAGES_BODY_LIMIT = MAX_BATCH_MESSAGES * (MAX_CONTENT_CHARS + 1024) + 64 * 1024

/** Largest destinationRegistrationId accepted: devices.registration_id is a Postgres integer. */
const MAX_REGISTRATION_ID = 2_147_483_647

/** What the message routes need from the composition root. */
export interface MessageRouteDeps {
  readonly messages: MessageStore
  /** Told about each addressed device once its batch has committed. */
  readonly notifier: MailboxNotifier
}

interface WireEnvelope {
  destinationDeviceId: number
  destinationRegistrationId: number
  type: EnvelopeType
  content: string
}

interface SubmitBody {
  timestamp: number
  messages: WireEnvelope[]
}

const aciPattern = '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$'

const deviceList = { type: 'array', items: { type: 'integer' } } as const

/** A field that failed post-schema validation; its message names the field and index, never its value. */
class EnvelopeFieldError extends Error {}

/**
 * Decode one envelope's content. The bytes stay opaque: only their length and
 * that the base64 is canonical are checked (Buffer.from silently drops stray
 * trailing characters, so the value must round-trip, padding aside).
 */
function decodeContent(value: string, field: string): Buffer {
  const buf = Buffer.from(value, 'base64')
  const canonical = buf.toString('base64').replace(/=+$/, '') === value.replace(/=+$/, '')
  if (!canonical || buf.length === 0) throw new EnvelopeFieldError(`${field} must be non-empty base64`)
  if (buf.length > MAX_CONTENT_BYTES) throw new EnvelopeFieldError(`${field} must decode to at most ${MAX_CONTENT_BYTES} bytes`)
  return buf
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
 * PUT /v1/messages/:aci (MSGR-1.6): one ciphertext per recipient device.
 * Register it only inside the scope that installs device auth and the rate
 * limiter (buildApp does): the sender is always the authenticated device, and
 * the schema refuses any source field in the body.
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
          properties: { aci: { type: 'string', pattern: aciPattern } },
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
                  content: { type: 'string', minLength: 1, maxLength: MAX_CONTENT_CHARS, pattern: '^[A-Za-z0-9+/]*={0,2}$' },
                },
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
        case 'stored':
          // Counts and device ids only: an envelope's content never reaches a log line.
          for (const trim of result.dropped) {
            request.log.warn(
              { destinationDeviceId: trim.destinationDeviceId, dropped: trim.dropped, cap: MAILBOX_CAP },
              'mailbox cap reached; dropped oldest envelopes',
            )
          }
          // storeBatch has returned, so its transaction has committed: listeners
          // never learn of rows that could still roll back.
          for (const message of messages) {
            deps.notifier.notify(destinationAci, message.destinationDeviceId, (err) => {
              request.log.error({ err }, 'mailbox listener failed')
            })
          }
          return reply.status(200).send({})
      }
    },
  )
}

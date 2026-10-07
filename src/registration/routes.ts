import { isIP } from 'node:net'
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import { normalizeE164 } from './e164.js'
import type { RegistrationSessionStore } from './session-store.js'
import type { VerificationSenderPort } from './verification-sender.js'

/** Every client-facing route lives under /v1 (MSGR spec wire contract); /healthz stays unprefixed for probes. */
export const API_PREFIX = '/v1'

/** What the registration routes need from the composition root. */
export interface RegistrationRouteDeps {
  readonly store: RegistrationSessionStore
  readonly sender: VerificationSenderPort
}

const envelopeError = {
  type: 'object',
  additionalProperties: false,
  required: ['code', 'message', 'requestId'],
  properties: {
    code: { type: 'string' },
    message: { type: 'string' },
    requestId: { type: 'string' },
  },
} as const

const errorSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['error'],
  properties: { error: envelopeError },
} as const

/**
 * A 429 body: the global envelope plus a top-level integer retryAfter
 * (seconds), the field MSGR clients read — e.g. {"error": {...}, "retryAfter": 60}.
 */
export const rateLimitedSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['error', 'retryAfter'],
  properties: { error: envelopeError, retryAfter: { type: 'integer', minimum: 1 } },
} as const

const sessionParams = {
  type: 'object',
  additionalProperties: false,
  required: ['id'],
  properties: { id: { type: 'string', format: 'uuid' } },
} as const

const noQuery = { type: 'object', additionalProperties: false, properties: {} } as const

const errorResponses = { 400: errorSchema, 403: errorSchema, 404: errorSchema, 409: errorSchema, 410: errorSchema, 502: errorSchema }

/** Epoch milliseconds: the wire form of nextCodeAt. */
const nextCodeAtSchema = { type: 'integer', minimum: 0 } as const

function sendError(
  request: FastifyRequest,
  reply: FastifyReply,
  status: number,
  code: string,
  message: string,
): FastifyReply {
  return reply.status(status).send({ error: { code, message, requestId: request.id } })
}

function sendRateLimited(request: FastifyRequest, reply: FastifyReply, retryAfter: number): FastifyReply {
  reply.header('retry-after', String(retryAfter))
  return reply.status(429).send({
    error: { code: 'RATE_LIMITED', message: 'too many requests', requestId: request.id },
    retryAfter,
  })
}

// request.ip honours TRUSTED_PROXY_HOPS (app.ts). If a forwarded header ever
// yields something that is not an address, fall back to the socket peer rather
// than failing the inet cast with a 500.
function clientIp(request: FastifyRequest): string {
  if (isIP(request.ip) !== 0) return request.ip
  return request.socket.remoteAddress ?? '0.0.0.0'
}

/**
 * The phone-number registration session routes (MSGR-1.3):
 * POST /v1/registration/session, POST /v1/registration/session/:id/code and
 * PUT /v1/registration/session/:id/verify. Every body, params and query is
 * schema-validated (unknown keys 400) before a handler runs.
 */
export function registerRegistrationRoutes(app: FastifyInstance, deps: RegistrationRouteDeps): void {
  app.post<{ Body: { number: string } }>(
    `${API_PREFIX}/registration/session`,
    {
      schema: {
        querystring: noQuery,
        body: {
          type: 'object',
          additionalProperties: false,
          required: ['number'],
          properties: { number: { type: 'string', minLength: 1, maxLength: 32 } },
        },
        response: {
          200: {
            type: 'object',
            additionalProperties: false,
            required: ['sessionId', 'nextCodeAt'],
            properties: { sessionId: { type: 'string' }, nextCodeAt: nextCodeAtSchema },
          },
          429: rateLimitedSchema,
          ...errorResponses,
        },
      },
    },
    async (request, reply) => {
      // Throws InvalidNumberError (400 INVALID_NUMBER) before anything is stored.
      const e164 = normalizeE164(request.body.number)
      const result = await deps.store.create(e164, clientIp(request))
      if (result.kind === 'rate-limited') return sendRateLimited(request, reply, result.retryAfter)
      return { sessionId: result.sessionId, nextCodeAt: result.nextCodeAt.getTime() }
    },
  )

  app.post<{ Params: { id: string }, Body: { transport: 'sms' } }>(
    `${API_PREFIX}/registration/session/:id/code`,
    {
      schema: {
        params: sessionParams,
        querystring: noQuery,
        body: {
          type: 'object',
          additionalProperties: false,
          required: ['transport'],
          properties: { transport: { type: 'string', enum: ['sms'] } },
        },
        response: {
          200: {
            type: 'object',
            additionalProperties: false,
            required: ['nextCodeAt'],
            properties: { nextCodeAt: nextCodeAtSchema },
          },
          429: rateLimitedSchema,
          ...errorResponses,
        },
      },
    },
    async (request, reply) => {
      const result = await deps.store.requestCode(request.params.id)
      switch (result.kind) {
        case 'not-found':
          return sendError(request, reply, 404, 'SESSION_NOT_FOUND', 'registration session not found or expired')
        case 'burned':
          return sendError(request, reply, 410, 'SESSION_BURNED', 'too many wrong codes; start a new session')
        case 'already-verified':
          return sendError(request, reply, 409, 'SESSION_VERIFIED', 'registration session is already verified')
        case 'rate-limited':
          return sendRateLimited(request, reply, result.retryAfter)
        case 'minted':
          break
      }
      try {
        await deps.sender.send(result.e164, result.code)
      } catch (err) {
        // The sender's error carries a status only; never the number or the code.
        request.log.error({ err }, 'verification code send failed')
        return sendError(request, reply, 502, 'VERIFICATION_SEND_FAILED', 'verification code could not be sent')
      }
      return { nextCodeAt: result.nextCodeAt.getTime() }
    },
  )

  app.put<{ Params: { id: string }, Body: { code: string } }>(
    `${API_PREFIX}/registration/session/:id/verify`,
    {
      schema: {
        params: sessionParams,
        querystring: noQuery,
        body: {
          type: 'object',
          additionalProperties: false,
          required: ['code'],
          properties: { code: { type: 'string', pattern: '^[0-9]{6}$' } },
        },
        response: {
          200: {
            type: 'object',
            additionalProperties: false,
            required: ['verified'],
            properties: { verified: { type: 'boolean', const: true } },
          },
          ...errorResponses,
        },
      },
    },
    async (request, reply) => {
      const result = await deps.store.verify(request.params.id, request.body.code)
      switch (result.kind) {
        case 'verified':
          return { verified: true }
        case 'incorrect':
          return sendError(request, reply, 403, 'INCORRECT_CODE', 'incorrect verification code')
        case 'not-found':
          return sendError(request, reply, 404, 'SESSION_NOT_FOUND', 'registration session not found or expired')
        case 'burned':
          return sendError(request, reply, 410, 'SESSION_BURNED', 'too many wrong codes; start a new session')
        case 'already-verified':
          return sendError(request, reply, 409, 'SESSION_VERIFIED', 'registration session is already verified')
        case 'no-code':
          return sendError(request, reply, 409, 'NO_CODE_REQUESTED', 'no verification code has been requested')
      }
    },
  )
}

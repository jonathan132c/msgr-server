import { isIP } from 'node:net'
import type { FastifyReply, FastifyRequest } from 'fastify'

// Shared reply helpers and response schemas. They lived route-local in
// registration/routes.ts until the auth plugins (MSGR-1.4) became a second caller.

/** Every client-facing route lives under /v1 (MSGR spec wire contract); /healthz stays unprefixed for probes. */
export const API_PREFIX = '/v1'

/** The inner object of the global error envelope. */
export const envelopeError = {
  type: 'object',
  additionalProperties: false,
  required: ['code', 'message', 'requestId'],
  properties: {
    code: { type: 'string' },
    message: { type: 'string' },
    requestId: { type: 'string' },
  },
} as const

/** A non-2xx body: {error: {code, message, requestId}}. */
export const errorSchema = {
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

/** A querystring that accepts no keys at all. */
export const noQuery = { type: 'object', additionalProperties: false, properties: {} } as const

/** Reply with the global error envelope. */
export function sendError(
  request: FastifyRequest,
  reply: FastifyReply,
  status: number,
  code: string,
  message: string,
): FastifyReply {
  return reply.status(status).send({ error: { code, message, requestId: request.id } })
}

/** Reply 429 with retry-after in both the header and the body (whole seconds, at least 1). */
export function sendRateLimited(request: FastifyRequest, reply: FastifyReply, retryAfter: number): FastifyReply {
  reply.header('retry-after', String(retryAfter))
  return reply.status(429).send({
    error: { code: 'RATE_LIMITED', message: 'too many requests', requestId: request.id },
    retryAfter,
  })
}

/**
 * The caller's address. request.ip honours TRUSTED_PROXY_HOPS (app.ts). If a
 * forwarded header ever yields something that is not an address, fall back to
 * the socket peer rather than failing an inet cast with a 500.
 */
export function clientIp(request: FastifyRequest): string {
  if (isIP(request.ip) !== 0) return request.ip
  return request.socket.remoteAddress ?? '0.0.0.0'
}

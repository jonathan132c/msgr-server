import { randomUUID } from 'node:crypto'
import Fastify from 'fastify'
import type { FastifyError, FastifyInstance } from 'fastify'
import { configDigest } from '../config.js'
import type { Config } from '../config.js'

/** Field names that must never reach a log line (phone number, credentials, verification codes). */
export const REDACTED_FIELDS: readonly string[] = ['number', 'password', 'pin', 'code', 'authorization']

// pino's redact paths are literal with single-segment wildcards, so each field is
// listed at the top level and one/two levels deep (e.g. { body: { password } },
// req.headers.authorization) — the shapes a handler or serializer actually logs.
const REDACT_PATHS: string[] = REDACTED_FIELDS.flatMap((field) => [
  field,
  `*.${field}`,
  `*.*.${field}`,
])

/** Options a caller (main.ts or a test) may pass to buildApp. */
export interface BuildAppOptions {
  /** Where JSON log lines go; stdout (pino's default) when absent. Tests inject a capture stream. */
  readonly logStream?: NodeJS.WritableStream
  /** pino level; 'info' when absent. */
  readonly logLevel?: string
}

interface ErrorEnvelope {
  error: { code: string, message: string, requestId: string }
}

/** The global error envelope schema every non-2xx response follows. */
export const errorEnvelopeSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['error'],
  properties: {
    error: {
      type: 'object',
      additionalProperties: false,
      required: ['code', 'message', 'requestId'],
      properties: {
        code: { type: 'string' },
        message: { type: 'string' },
        requestId: { type: 'string' },
      },
    },
  },
} as const

/**
 * Build the fastify app without listening, so tests can app.inject() against
 * the exact production wiring: redacting JSON logger with a per-request id,
 * strict schema validation, the global error envelope, and GET /healthz.
 */
export function buildApp(config: Config, opts: BuildAppOptions = {}): FastifyInstance {
  const app = Fastify({
    logger: {
      level: opts.logLevel ?? 'info',
      redact: { paths: REDACT_PATHS, censor: '[Redacted]' },
      ...(opts.logStream === undefined ? {} : { stream: opts.logStream }),
    },
    // Server-minted ids only: a client-supplied id header is never trusted into the logs.
    requestIdHeader: false,
    genReqId: () => randomUUID(),
    ajv: {
      // Fastify's defaults silently strip unknown keys, coerce types and fill
      // defaults; with these off, a schema's additionalProperties: false turns
      // an unknown key into a 400 instead of a quietly-accepted request.
      customOptions: { removeAdditional: false, coerceTypes: false, useDefaults: false },
    },
  })

  app.setErrorHandler((error: FastifyError, request, reply) => {
    const isValidation = error.validation !== undefined
    const status = isValidation
      ? 400
      : error.statusCode !== undefined && error.statusCode >= 400 && error.statusCode < 600
        ? error.statusCode
        : 500
    if (status >= 500) request.log.error({ err: error }, 'request failed')
    const body: ErrorEnvelope = {
      error: {
        code: isValidation ? 'VALIDATION_FAILED' : status >= 500 ? 'INTERNAL' : (error.code ?? 'BAD_REQUEST'),
        // 5xx messages can carry internals (SQL, paths); clients get a fixed string.
        message: status >= 500 ? 'Internal Server Error' : error.message,
        requestId: request.id,
      },
    }
    return reply.status(status).send(body)
  })

  app.setNotFoundHandler((request, reply) => {
    const body: ErrorEnvelope = {
      error: { code: 'NOT_FOUND', message: `route ${request.method} ${request.url} not found`, requestId: request.id },
    }
    return reply.status(404).send(body)
  })

  const digest = configDigest(config)

  app.get(
    '/healthz',
    {
      schema: {
        querystring: { type: 'object', additionalProperties: false, properties: {} },
        response: {
          200: {
            type: 'object',
            additionalProperties: false,
            required: ['buildSha', 'configDigest', 'uptimeSeconds'],
            properties: {
              buildSha: { type: 'string', minLength: 1 },
              configDigest: { type: 'string', minLength: 1 },
              uptimeSeconds: { type: 'integer', minimum: 0 },
            },
          },
        },
      },
    },
    async () => ({
      buildSha: config.buildSha,
      configDigest: digest,
      uptimeSeconds: Math.round(process.uptime()),
    }),
  )

  return app
}

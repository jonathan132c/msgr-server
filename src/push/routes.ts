import type { FastifyInstance } from 'fastify'
import { authenticatedDevice } from '../auth/device-auth.js'
import { API_PREFIX, errorSchema, noQuery, rateLimitedSchema } from '../server/http.js'
import { PUSH_PLATFORMS } from './token-store.js'
import type { PushPlatform, PushTokenStore } from './token-store.js'

/** What the push routes need from the composition root. */
export interface PushRouteDeps {
  readonly tokens: PushTokenStore
}

/** Longest token accepted; FCM registration tokens run to a few hundred characters. */
export const MAX_PUSH_TOKEN_LENGTH = 4096

/**
 * PUT /v1/accounts/push body. An APNs device token, regular or PushKit
 * ('apns-voip', MSGR-8.1-SERVER), is hex (it becomes a URL path segment on
 * Apple's API, so nothing else may get in); an FCM token is the URL-safe
 * alphabet Google issues.
 */
export const pushTokenBody = {
  type: 'object',
  additionalProperties: false,
  required: ['platform', 'token'],
  properties: {
    platform: { type: 'string', enum: [...PUSH_PLATFORMS] },
    token: { type: 'string', minLength: 1, maxLength: MAX_PUSH_TOKEN_LENGTH, pattern: '^[A-Za-z0-9_:.-]+$' },
    alertNotifications: { type: 'boolean' },
  },
  if: { properties: { platform: { enum: ['apns', 'apns-voip'] } } },
  then: { properties: { token: { type: 'string', pattern: '^[0-9A-Fa-f]{64,200}$' } } },
  allOf: [{
    if: { required: ['alertNotifications'], properties: { alertNotifications: { const: true } } },
    then: { properties: { platform: { const: 'apns' } } },
  }],
} as const

const authedErrors = { 400: errorSchema, 401: errorSchema, 429: rateLimitedSchema }

const noContent = { type: 'null' } as const

/**
 * The push token routes (MSGR-1.8): PUT /v1/accounts/push stores the calling
 * device's {platform, token} and DELETE /v1/accounts/push removes it. Since
 * MSGR-8.1-SERVER a device holds two slots side by side: a regular token
 * (apns or fcm; a new one replaces the old whatever its provider) and an
 * 'apns-voip' PushKit token that only call offers use. DELETE removes both.
 * The device is always the
 * authenticated one, never a body field. Register them only inside the scope
 * that installs device auth and the rate limiter (buildApp does).
 */
export function registerPushRoutes(scope: FastifyInstance, deps: PushRouteDeps): void {
  scope.put<{ Body: { platform: PushPlatform, token: string, alertNotifications?: boolean } }>(
    `${API_PREFIX}/accounts/push`,
    {
      schema: {
        querystring: noQuery,
        body: pushTokenBody,
        response: { 204: noContent, ...authedErrors },
      },
    },
    async (request, reply) => {
      const device = authenticatedDevice(request)
      await deps.tokens.upsert(device.aci, device.deviceId, {
        platform: request.body.platform, token: request.body.token,
        alertNotifications: request.body.alertNotifications === true,
      })
      return reply.status(204).send()
    },
  )

  scope.delete(
    `${API_PREFIX}/accounts/push`,
    {
      schema: {
        querystring: noQuery,
        response: { 204: noContent, ...authedErrors },
      },
    },
    async (request, reply) => {
      const device = authenticatedDevice(request)
      await deps.tokens.delete(device.aci, device.deviceId)
      return reply.status(204).send()
    },
  )
}

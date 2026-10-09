import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import { PRIMARY_DEVICE_ID } from '../accounts/account-store.js'
import { authenticatedDevice } from '../auth/device-auth.js'
import { API_PREFIX, errorSchema, noQuery, rateLimitedSchema, sendError } from '../server/http.js'
import { LINK_CODE_LENGTH } from './device-store.js'
import type { DeviceStore } from './device-store.js'

/** Close code sent to an unlinked device's live delivery socket. */
export const CLOSE_UNLINKED = 4403

/** What the authenticated device routes need from the composition root. */
export interface DeviceRouteDeps {
  readonly devices: Pick<DeviceStore, 'mintLinkCode' | 'listDevices' | 'unlinkDevice'>
  /** Closes an unlinked device's delivery socket (ConnectionRegistry.closeDevice); nothing is closed when absent. */
  readonly closeDevice?: (aci: string, deviceId: number, code: number, reason: string) => void
}

/** What PUT /v1/devices/link needs: it sits outside device auth, so it brings its own per-IP limit. */
export interface DeviceLinkRouteDeps {
  readonly devices: Pick<DeviceStore, 'link'>
  /** onRequest per-IP limit (rateLimitHooks().perIp), run before validation and any Argon2id work. */
  readonly rateLimit?: (request: FastifyRequest, reply: FastifyReply) => Promise<FastifyReply | undefined>
}

/** PUT /v1/devices/link's body; field names mirror POST /v1/registration's. */
interface LinkBody {
  linkCode: string
  registrationId: number
  device: { name: string, password: string }
}

const authedErrors = { 400: errorSchema, 401: errorSchema, 403: errorSchema, 429: rateLimitedSchema }

const noContent = { type: 'null' } as const

function notPrimary(request: FastifyRequest, reply: FastifyReply): FastifyReply {
  return sendError(request, reply, 403, 'NOT_PRIMARY_DEVICE', 'only the primary device may do this')
}

/**
 * The authenticated device routes (MSGR-7.1): POST /v1/devices/link-code,
 * GET /v1/devices and DELETE /v1/devices/:deviceId. Minting and listing are
 * the primary's alone; a linked device may unlink itself but never another
 * device. Every refusal happens before any store call. Register them only
 * inside the scope that installs device auth and the rate limiter.
 */
export function registerDeviceRoutes(scope: FastifyInstance, deps: DeviceRouteDeps): void {
  scope.post(
    `${API_PREFIX}/devices/link-code`,
    {
      schema: {
        querystring: noQuery,
        response: {
          200: {
            type: 'object',
            additionalProperties: false,
            required: ['linkCode'],
            properties: { linkCode: { type: 'string' } },
          },
          ...authedErrors,
        },
      },
    },
    async (request, reply) => {
      const device = authenticatedDevice(request)
      if (device.deviceId !== PRIMARY_DEVICE_ID) return notPrimary(request, reply)
      return { linkCode: await deps.devices.mintLinkCode(device.aci, device.deviceId) }
    },
  )

  scope.get(
    `${API_PREFIX}/devices`,
    {
      schema: {
        querystring: noQuery,
        response: {
          200: {
            type: 'object',
            additionalProperties: false,
            required: ['devices'],
            properties: {
              devices: {
                type: 'array',
                items: {
                  type: 'object',
                  additionalProperties: false,
                  required: ['deviceId', 'name', 'created', 'lastSeen'],
                  properties: {
                    deviceId: { type: 'integer' },
                    name: { type: ['string', 'null'] },
                    created: { type: 'integer' },
                    lastSeen: { type: 'integer' },
                  },
                },
              },
            },
          },
          ...authedErrors,
        },
      },
    },
    async (request, reply) => {
      const device = authenticatedDevice(request)
      if (device.deviceId !== PRIMARY_DEVICE_ID) return notPrimary(request, reply)
      return { devices: await deps.devices.listDevices(device.aci) }
    },
  )

  scope.delete<{ Params: { deviceId: string } }>(
    `${API_PREFIX}/devices/:deviceId`,
    {
      schema: {
        querystring: noQuery,
        params: {
          type: 'object',
          additionalProperties: false,
          required: ['deviceId'],
          // coerceTypes is off, so a path segment is always a string: a device id without leading zeros.
          properties: { deviceId: { type: 'string', pattern: '^[1-9][0-9]{0,4}$' } },
        },
        response: { 204: noContent, 404: errorSchema, ...authedErrors },
      },
    },
    async (request, reply) => {
      const device = authenticatedDevice(request)
      const target = Number(request.params.deviceId)
      // Checked before any lookup, so a linked device learns nothing about the others.
      if (device.deviceId !== PRIMARY_DEVICE_ID && target !== device.deviceId) return notPrimary(request, reply)
      if (target === PRIMARY_DEVICE_ID) {
        return sendError(request, reply, 403, 'CANNOT_UNLINK_PRIMARY', 'the primary device cannot be unlinked; re-register instead')
      }
      const result = await deps.devices.unlinkDevice(device.aci, target)
      if (result.kind === 'not-found') return sendError(request, reply, 404, 'DEVICE_NOT_FOUND', 'no such device')
      deps.closeDevice?.(device.aci, target, CLOSE_UNLINKED, 'device unlinked')
      return reply.status(204).send()
    },
  )
}

/**
 * PUT /v1/devices/link (MSGR-7.1): the new device, authenticated only by the
 * one-time link code the primary minted, becomes device N (2-5) with its own
 * password and registration id. Registered on the root instance (like POST
 * /v1/registration) because the caller has no device credential yet.
 */
export function registerDeviceLinkRoute(app: FastifyInstance, deps: DeviceLinkRouteDeps): void {
  app.put<{ Body: LinkBody }>(
    `${API_PREFIX}/devices/link`,
    {
      // onRequest runs before body validation, so even a malformed body spends the IP's budget.
      ...(deps.rateLimit === undefined ? {} : { onRequest: deps.rateLimit }),
      schema: {
        querystring: noQuery,
        body: {
          type: 'object',
          additionalProperties: false,
          required: ['linkCode', 'registrationId', 'device'],
          properties: {
            linkCode: { type: 'string', pattern: `^[A-Za-z0-9_-]{${LINK_CODE_LENGTH}}$` },
            // libsignal registration ids are 14-bit and never 0.
            registrationId: { type: 'integer', minimum: 1, maximum: 16383 },
            device: {
              type: 'object',
              additionalProperties: false,
              required: ['name', 'password'],
              properties: {
                name: { type: 'string', maxLength: 256 },
                password: { type: 'string', minLength: 16, maxLength: 256 },
              },
            },
          },
        },
        response: {
          200: {
            type: 'object',
            additionalProperties: false,
            required: ['aci', 'deviceId'],
            properties: { aci: { type: 'string', format: 'uuid' }, deviceId: { type: 'integer', minimum: 2 } },
          },
          400: errorSchema,
          404: errorSchema,
          409: errorSchema,
          410: errorSchema,
          429: rateLimitedSchema,
        },
      },
    },
    async (request, reply) => {
      const { body } = request
      const result = await deps.devices.link({
        linkCode: body.linkCode,
        registrationId: body.registrationId,
        deviceName: body.device.name,
        devicePassword: body.device.password,
      })
      switch (result.kind) {
        case 'linked':
          return { aci: result.aci, deviceId: result.deviceId }
        case 'device-limit':
          return sendError(request, reply, 409, 'DEVICE_LIMIT', 'this account already has the maximum number of devices')
        case 'used':
          return sendError(request, reply, 410, 'LINK_CODE_USED', 'this link code has already been used')
        case 'expired':
          return sendError(request, reply, 410, 'LINK_CODE_EXPIRED', 'this link code has expired; mint a new one')
        case 'not-found':
          return sendError(request, reply, 404, 'LINK_CODE_NOT_FOUND', 'unknown link code')
      }
    },
  )
}

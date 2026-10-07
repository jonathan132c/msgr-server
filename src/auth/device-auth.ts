import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import type { AccountStore } from '../accounts/account-store.js'
import { sendError } from '../server/http.js'

/** The device a request authenticated as, attached by the device-auth preHandler. */
export interface AuthenticatedDevice {
  readonly aci: string
  readonly deviceId: number
}

declare module 'fastify' {
  interface FastifyRequest {
    /** Set by the device-auth preHandler; null outside the authenticated scope. */
    device: AuthenticatedDevice | null
  }
}

/** The single 401 error code every authentication failure answers with (no distinguishing detail). */
export const UNAUTHORIZED_CODE = 'UNAUTHORIZED'
/** The single 401 message every authentication failure answers with. */
export const UNAUTHORIZED_MESSAGE = 'invalid credentials'
/** Longest password the preHandler will hand to Argon2id; anything longer is refused unhashed. */
export const MAX_PASSWORD_LENGTH = 256
/** Largest device id: devices.device_id is a smallint. */
export const MAX_DEVICE_ID = 32_767

/** The store calls the preHandler makes (an AccountStore in production). */
export type DeviceVerifier = Pick<AccountStore, 'verifyDevice' | 'touchLastSeen'>

/** A Basic credential split into its MSGR parts. */
export interface DeviceCredential {
  readonly aci: string
  readonly deviceId: number
  readonly password: string
}

const BASIC = /^basic ([A-Za-z0-9+/]+={0,2})$/i
const USERNAME = /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.([1-9][0-9]{0,4})$/i

/**
 * Parse `Authorization: Basic base64("<aci>.<deviceId>:<password>")` (MSGR
 * wire contract). The password is everything after the FIRST colon, so it may
 * itself contain one. Anything malformed is undefined — never a reason.
 */
export function parseDeviceCredential(header: string | undefined): DeviceCredential | undefined {
  const basic = BASIC.exec(header ?? '')
  if (basic?.[1] === undefined) return undefined
  const decoded = Buffer.from(basic[1], 'base64').toString('utf8')
  const colon = decoded.indexOf(':')
  if (colon < 0) return undefined
  const password = decoded.slice(colon + 1)
  if (password === '' || password.length > MAX_PASSWORD_LENGTH) return undefined
  const user = USERNAME.exec(decoded.slice(0, colon))
  if (user?.[1] === undefined || user[2] === undefined) return undefined
  const deviceId = Number(user[2])
  if (deviceId > MAX_DEVICE_ID) return undefined
  return { aci: user[1].toLowerCase(), deviceId, password }
}

function deny(request: FastifyRequest, reply: FastifyReply): FastifyReply {
  return sendError(request, reply, 401, UNAUTHORIZED_CODE, UNAUTHORIZED_MESSAGE)
}

/**
 * The device-auth preHandler: verify the Basic credential (Argon2id,
 * constant-time; unknown devices are checked against a dummy hash so they
 * cost the same), attach {aci, deviceId} as request.device, and touch
 * last_seen_at (throttled to once a minute in SQL). Every failure — missing
 * or malformed header, unknown account or device, wrong password — is the
 * same 401 body, so a caller learns nothing about which part was wrong.
 */
export function deviceAuthPreHandler(verifier: DeviceVerifier) {
  return async function deviceAuth(request: FastifyRequest, reply: FastifyReply): Promise<FastifyReply | undefined> {
    const credential = parseDeviceCredential(request.headers.authorization)
    if (credential === undefined) return deny(request, reply)
    const check = await verifier.verifyDevice(credential.aci, credential.deviceId, credential.password)
    if (check.kind !== 'ok') return deny(request, reply)
    request.device = { aci: credential.aci, deviceId: credential.deviceId }
    await verifier.touchLastSeen(credential.aci, credential.deviceId)
    return undefined
  }
}

/**
 * Install device auth on an encapsulated scope: every route registered in
 * that scope (now or by a later ticket) runs the preHandler first.
 */
export function installDeviceAuth(scope: FastifyInstance, verifier: DeviceVerifier): void {
  scope.decorateRequest('device', null)
  scope.addHook('preHandler', deviceAuthPreHandler(verifier))
}

/** The authenticated device; throws if called on a route outside the authenticated scope (a wiring bug, 500). */
export function authenticatedDevice(request: FastifyRequest): AuthenticatedDevice {
  // == null: outside the scope the decoration is absent (undefined), not null.
  if (request.device == null) throw new Error('route is not behind the device-auth preHandler')
  return request.device
}

import type { IncomingHttpHeaders } from 'node:http'
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import { MAX_COMPAT_PROTOCOL } from '../config.js'
import type { CompatConfig } from '../config.js'

// MSGR-1.11-SERVER: the messaging protocol compatibility decision. ONE pure
// function decides for every delivery path — the device-authenticated HTTP
// scope (send, pull, ack, group send) and the delivery WebSocket upgrade — so
// no alternate path can reach a different answer. The request headers only
// DECLARE what the client speaks: they never select server behavior, never
// widen the policy (the bounds come from loadConfig only) and never supply the
// update destination (that comes from MSGR_COMPAT_UPDATE_URL only).

/** Request header carrying the client's messaging protocol version, a decimal integer (wire contract msgr-protocol-compatibility-v1). */
export const PROTOCOL_HEADER = 'x-msgr-protocol'

/** Request header carrying bounded client/OS/version metadata; validated, never logged, never part of the decision. */
export const CLIENT_HEADER = 'x-msgr-client'

/**
 * The protocol a request WITHOUT x-msgr-protocol is taken to speak: every
 * shipped iOS/Android client (which sends no header) speaks protocol 1. WHY not
 * "absent = always compatible": once MSGR_COMPAT_MIN_PROTOCOL is raised past 1,
 * dropping the header must not become a way around the floor (a downgrade).
 */
export const LEGACY_PROTOCOL_VERSION = 1

/** Canonical decimal protocol: 0..MAX_COMPAT_PROTOCOL, no sign, no leading zeros, at most 4 digits. */
export const PROTOCOL_PATTERN = /^(0|[1-9][0-9]{0,3})$/

/** Longest x-msgr-client value accepted (characters). */
export const MAX_CLIENT_METADATA_LENGTH = 64

/** x-msgr-client: space-separated product/version tokens, e.g. `msgr-desktop/1.4.0 macos/14.5`. */
export const CLIENT_PATTERN = /^[A-Za-z0-9._/+-]+( [A-Za-z0-9._/+-]+)*$/

/** HTTP status of the incompatibility result (426 Upgrade Required: the client must update). */
export const INCOMPATIBLE_STATUS = 426

/** error.code of the incompatibility result: exact, case-sensitive. */
export const INCOMPATIBLE_CODE = 'PROTOCOL_INCOMPATIBLE'

/** error.message of the incompatibility result; clients branch on the code, never on this text. */
export const INCOMPATIBLE_MESSAGE = 'this client speaks a messaging protocol version the server does not serve'

/** HTTP status and error.code of a malformed x-msgr-protocol / x-msgr-client header (the global validation answer). */
export const MALFORMED_STATUS = 400
/** error.code of a malformed compatibility header. */
export const MALFORMED_CODE = 'VALIDATION_FAILED'

/** What the compatibility check decided for one request. */
export type CompatDecision =
  | { readonly kind: 'compatible', readonly protocol: number, readonly legacy: boolean }
  | { readonly kind: 'malformed', readonly header: typeof PROTOCOL_HEADER | typeof CLIENT_HEADER }
  | { readonly kind: 'incompatible', readonly protocol: number }

/** A raw header as node hands it over: absent, one value, or (repeated) several. */
export type RawHeader = string | readonly string[] | undefined

/**
 * Decide whether a client may use the delivery paths. A repeated header is
 * malformed (node joins or arrays it; either way it is not one version), as is
 * anything outside PROTOCOL_PATTERN / CLIENT_PATTERN. Absent x-msgr-protocol
 * is LEGACY_PROTOCOL_VERSION, judged against the same bounds as a declared one.
 */
export function decideCompatibility(protocolHeader: RawHeader, clientHeader: RawHeader, policy: CompatConfig): CompatDecision {
  if (clientHeader !== undefined
    && (typeof clientHeader !== 'string' || clientHeader.length > MAX_CLIENT_METADATA_LENGTH || !CLIENT_PATTERN.test(clientHeader))) {
    return { kind: 'malformed', header: CLIENT_HEADER }
  }
  let protocol = LEGACY_PROTOCOL_VERSION
  const legacy = protocolHeader === undefined
  if (protocolHeader !== undefined) {
    if (typeof protocolHeader !== 'string' || !PROTOCOL_PATTERN.test(protocolHeader)) return { kind: 'malformed', header: PROTOCOL_HEADER }
    protocol = Number(protocolHeader)
  }
  if (protocol > MAX_COMPAT_PROTOCOL || protocol < policy.minProtocol || protocol > policy.maxProtocol) {
    return { kind: 'incompatible', protocol }
  }
  return { kind: 'compatible', protocol, legacy }
}

/** The incompatibility result's `compat` object: what the server accepts and where to update. */
export interface CompatAdvice {
  readonly acceptedMin: number
  readonly acceptedMax: number
  /** MSGR_COMPAT_UPDATE_URL, or null; never anything a request supplied. */
  readonly updateUrl: string | null
}

/** A refusal ready to send: the status and the exact JSON body. */
export interface CompatRefusal {
  readonly status: number
  readonly body: {
    readonly error: { readonly code: string, readonly message: string, readonly requestId: string }
    readonly compat?: CompatAdvice
  }
}

/**
 * The single encoder of the refusal wire (contract msgr-protocol-compatibility-v1),
 * or undefined when the decision lets the request through. Incompatible:
 * 426 {error: {code: PROTOCOL_INCOMPATIBLE, message, requestId}, compat:
 * {acceptedMin, acceptedMax, updateUrl}}. Malformed: 400 VALIDATION_FAILED
 * naming the header, never echoing its value.
 */
export function compatRefusal(decision: CompatDecision, policy: CompatConfig, requestId: string): CompatRefusal | undefined {
  switch (decision.kind) {
    case 'compatible':
      return undefined
    case 'malformed':
      return {
        status: MALFORMED_STATUS,
        body: { error: { code: MALFORMED_CODE, message: `${decision.header} header is malformed`, requestId } },
      }
    case 'incompatible':
      return {
        status: INCOMPATIBLE_STATUS,
        body: {
          error: { code: INCOMPATIBLE_CODE, message: INCOMPATIBLE_MESSAGE, requestId },
          compat: { acceptedMin: policy.minProtocol, acceptedMax: policy.maxProtocol, updateUrl: policy.updateUrl },
        },
      }
  }
}

/** Decide on a request's headers and encode the refusal, if any (shared by the HTTP gate and the socket upgrade). */
export function refusalFor(headers: IncomingHttpHeaders, policy: CompatConfig, requestId: string): CompatRefusal | undefined {
  return compatRefusal(decideCompatibility(headers[PROTOCOL_HEADER], headers[CLIENT_HEADER], policy), policy, requestId)
}

/**
 * Install the compatibility gate on the device-authenticated scope. Call it
 * AFTER installDeviceAuth: preHandlers run in registration order, so a caller
 * without a valid credential still gets the one fixed 401 and cannot use the
 * gate as an oracle; an authenticated, incompatible caller is refused before
 * any route handler (and so before any mailbox read or write) runs.
 */
export function installCompatGate(scope: FastifyInstance, policy: CompatConfig): void {
  scope.addHook('preHandler', async function compatGate(request: FastifyRequest, reply: FastifyReply): Promise<FastifyReply | undefined> {
    const refusal = refusalFor(request.headers, policy, request.id)
    if (refusal === undefined) return undefined
    return reply.status(refusal.status).send(refusal.body)
  })
}

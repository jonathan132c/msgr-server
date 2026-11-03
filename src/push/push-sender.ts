import { createPrivateKey, sign } from 'node:crypto'
import type { KeyObject } from 'node:crypto'
import { connect } from 'node:http2'
import type { ClientHttp2Session } from 'node:http2'
import type { FastifyBaseLogger } from 'fastify'
import type { ApnsConfig, ApnsEnv, Config, FcmConfig } from '../config.js'
import type { PushPlatform } from './token-store.js'

// Push wake (MSGR-1.8). A wake tells a backgrounded app "fetch your mailbox"
// and nothing else: no guid, sender, count or message content ever enters a payload,
// so a provider (Apple, Google) learns only that this device got some mail.

/**
 * The whole APNs body: a background (content-available) push with no alert,
 * sound or badge, so iOS wakes the app silently and shows the user nothing.
 */
export const APNS_WAKE_PAYLOAD: Readonly<Record<string, unknown>> = Object.freeze({
  aps: Object.freeze({ 'content-available': 1 }),
})

/**
 * Generic OS-displayed alert: no sender, identifier, message text or key leaves the relay.
 * mutable-content (MSGR-1.16) lets the iOS Notification Service Extension replace the
 * generic body with text it decrypts on the device; without the extension iOS shows it as-is.
 */
export const APNS_ALERT_PAYLOAD: Readonly<Record<string, unknown>> = Object.freeze({
  aps: Object.freeze({
    alert: Object.freeze({ title: 'msgr', body: 'New message' }),
    sound: 'default',
    'content-available': 1,
    'mutable-content': 1,
  }),
  'msgr.remote-alert': true,
})

/** Alert delivery is selected only for an opted-in APNs token with pending message envelopes. */
export interface PushOptions { readonly alert?: boolean }

/**
 * The whole APNs VoIP (PushKit) body for a call-offer wake (MSGR-8.1-SERVER):
 * an empty aps with no alert, sound, badge or data. PushKit wakes the app, and
 * the app reports the CallKit call itself from the offer it then decrypts,
 * naming the caller from its own contacts (MSGR-8.3-IOS); Apple learns only
 * that this device is being called.
 */
export const APNS_VOIP_PAYLOAD: Readonly<Record<string, unknown>> = Object.freeze({
  aps: Object.freeze({}),
})

/** The whole FCM data map: one key, so the payload says nothing beyond "wake". */
export const FCM_WAKE_DATA: Readonly<Record<string, string>> = Object.freeze({ wake: '1' })

/**
 * The FCM v1 messages:send body for one token: data-only (no notification
 * block), high priority so Android delivers it in Doze. Already the
 * high-priority wake a call offer needs (MSGR-8.1), so FCM has one wake shape.
 */
export function fcmWakeMessage(token: string): { message: { token: string, data: Record<string, string>, android: { priority: 'high' } } } {
  return { message: { token, data: { ...FCM_WAKE_DATA }, android: { priority: 'high' } } }
}

/** Sends one content-free wake to one provider token. */
export interface PushSender {
  send(token: string, options?: PushOptions): Promise<void>
  /** Release connections (APNs keeps an HTTP/2 session open); optional. */
  close?(): void
}

/** One sender per platform: a stored token is always routed by its platform. */
export type PushSenders = Readonly<Record<PushPlatform, PushSender>>

/**
 * A provider refused (or could not be reached for) a wake. Carries the HTTP
 * status and the provider's reason code only — never the token, which
 * addresses a phone. `unregistered` is the provider saying the token is dead
 * (APNs 410 Unregistered, FCM UNREGISTERED): the caller drops the row.
 */
export class PushSendError extends Error {
  readonly status: number
  readonly reason: string
  readonly unregistered: boolean

  constructor(status: number, reason: string, unregistered: boolean) {
    super(`push sender failed: HTTP ${status} ${reason}`)
    this.name = 'PushSendError'
    this.status = status
    this.reason = reason
    this.unregistered = unregistered
  }
}

/** The reason an UnconfiguredPushSender fails with. */
export const UNCONFIGURED_REASON = 'sender-unconfigured'

/**
 * The sender for a platform whose credentials are not configured. A stored
 * token for it cannot be woken, and that must be loud — a counted failure and
 * a warn line every time — never a wake that silently did nothing.
 */
export class UnconfiguredPushSender implements PushSender {
  constructor(readonly platform: PushPlatform) {}

  async send(_token: string): Promise<void> {
    throw new PushSendError(0, UNCONFIGURED_REASON, false)
  }
}

/** The log line message the log sender writes; tests and operators grep for it. */
export const LOG_PUSH_SENDER_MESSAGE = 'push wake (log sender, dev and tests only)'

/** What the log sender recorded for one wake: exactly the payload a real sender would have sent, minus the token. */
export interface RecordedWake {
  readonly platform: PushPlatform
  readonly payload: Readonly<Record<string, unknown>>
}

/**
 * Dev/test sender: records each wake's payload (so a test can pin its exact
 * shape) and logs one info line naming the platform — never the token.
 */
export class LogPushSender implements PushSender {
  readonly wakes: RecordedWake[] = []

  constructor(
    readonly platform: PushPlatform,
    private readonly logger?: FastifyBaseLogger,
  ) {}

  async send(_token: string, options: PushOptions = {}): Promise<void> {
    const payload = this.platform === 'apns-voip'
      ? APNS_VOIP_PAYLOAD
      : this.platform === 'apns' ? (options.alert === true ? APNS_ALERT_PAYLOAD : APNS_WAKE_PAYLOAD) : FCM_WAKE_DATA
    this.wakes.push({ platform: this.platform, payload })
    this.logger?.info({ platform: this.platform }, LOG_PUSH_SENDER_MESSAGE)
  }
}

/** One HTTP response as the senders need it. */
export interface PushHttpResponse {
  readonly status: number
  readonly body: string
}

/** One HTTP/2 POST (APNs speaks only HTTP/2); injected so tests never reach Apple. */
export type Http2Post = (origin: string, path: string, headers: Record<string, string>, body: string) => Promise<PushHttpResponse>

/** The fetch signature the FCM sender depends on (global fetch satisfies it); injected so tests never reach Google. */
export type PushFetch = (
  url: string,
  init: { method: string, headers: Record<string, string>, body: string, signal: AbortSignal },
) => Promise<{ status: number, text(): Promise<string> }>

/** Abandon one provider request after this long; a hung provider must not pile up wakes. */
export const PUSH_REQUEST_TIMEOUT_MS = 10_000

/**
 * The default Http2Post: one long-lived HTTP/2 session per origin (Apple asks
 * providers to keep connections open rather than reconnect per push),
 * re-dialled after it closes or errors. Sessions are unref'd so they never
 * keep a stopping process alive; close() ends them on shutdown.
 */
export class Http2Transport {
  private readonly sessions = new Map<string, ClientHttp2Session>()

  readonly post: Http2Post = (origin, path, headers, body) =>
    new Promise((resolve, reject) => {
      let settled = false
      let status = 0
      let text = ''
      const finish = (err?: Error): void => {
        if (settled) return
        settled = true
        if (err === undefined) resolve({ status, body: text })
        else reject(err)
      }
      let request
      try {
        request = this.session(origin).request({ ':method': 'POST', ':path': path, ...headers })
      } catch (err) {
        finish(err instanceof Error ? err : new Error('http2 request failed'))
        return
      }
      request.setEncoding('utf8')
      request.setTimeout(PUSH_REQUEST_TIMEOUT_MS, () => {
        request.close()
        finish(Object.assign(new Error('push request timed out'), { code: 'ETIMEDOUT' }))
      })
      request.on('response', (responseHeaders) => {
        status = Number(responseHeaders[':status'] ?? 0)
      })
      request.on('data', (chunk: string) => {
        text += chunk
      })
      request.on('end', () => finish())
      request.on('error', (err) => finish(err))
      request.on('close', () => finish(status === 0 ? new Error('push stream closed without a response') : undefined))
      request.end(body)
    })

  /** Close every session (shutdown). */
  close(): void {
    for (const session of this.sessions.values()) session.close()
    this.sessions.clear()
  }

  private session(origin: string): ClientHttp2Session {
    const existing = this.sessions.get(origin)
    if (existing !== undefined && !existing.closed && !existing.destroyed) return existing
    const session = connect(origin)
    const forget = (): void => {
      if (this.sessions.get(origin) === session) this.sessions.delete(origin)
    }
    // An error ends the session; the in-flight request rejects on its own, and the next send re-dials.
    session.on('error', forget)
    session.on('close', forget)
    session.unref()
    this.sessions.set(origin, session)
    return session
  }
}

/** The APNs gateway per APNS_ENV. */
export const APNS_ORIGINS: Readonly<Record<ApnsEnv, string>> = Object.freeze({
  sandbox: 'https://api.sandbox.push.apple.com',
  production: 'https://api.push.apple.com',
})

/**
 * How long one APNs provider JWT is reused. Apple rejects a token older than
 * an hour and throttles one refreshed more often than every 20 minutes.
 */
export const APNS_JWT_TTL_MS = 40 * 60_000

/** A compact JWS (header.claims.signature, base64url). ES256 uses the raw r||s signature JOSE requires, not DER. */
export function signJwt(header: Record<string, unknown>, claims: Record<string, unknown>, key: KeyObject): string {
  const input = `${Buffer.from(JSON.stringify(header)).toString('base64url')}.${Buffer.from(JSON.stringify(claims)).toString('base64url')}`
  const signature = header['alg'] === 'ES256'
    ? sign('sha256', Buffer.from(input), { key, dsaEncoding: 'ieee-p1363' })
    : sign('sha256', Buffer.from(input), key)
  return `${input}.${signature.toString('base64url')}`
}

// A provider reason goes into an error and a log line; keep it to a bare code
// so nothing a provider echoes back (a token, say) can ride along.
function reasonCode(raw: unknown): string {
  return typeof raw === 'string' && /^[A-Za-z_]{1,64}$/.test(raw) ? raw : 'unknown'
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text)
  } catch {
    return undefined
  }
}

function transportError(err: unknown): PushSendError {
  const code = typeof err === 'object' && err !== null ? (err as { code?: unknown }).code : undefined
  return new PushSendError(0, `transport_${reasonCode(code)}`, false)
}

/**
 * The APNs provider JWT (ES256, signed with the .p8 key), reused for
 * APNS_JWT_TTL_MS. One instance is shared by the background and VoIP senders
 * (MSGR-8.1-SERVER): they share one HTTP/2 connection, and two senders
 * alternating their own JWTs on it would draw TooManyProviderTokenUpdates.
 */
export class ApnsProviderToken {
  private readonly key: KeyObject
  private jwt: { value: string, issuedAt: number } | undefined

  constructor(
    private readonly apns: ApnsConfig,
    private readonly now: () => number = Date.now,
  ) {
    this.key = createPrivateKey(apns.keyP8)
  }

  /** The current JWT, signed afresh when none is cached or the cached one has aged out. */
  value(): string {
    const now = this.now()
    if (this.jwt !== undefined && now - this.jwt.issuedAt < APNS_JWT_TTL_MS) return this.jwt.value
    const value = signJwt(
      { alg: 'ES256', kid: this.apns.keyId },
      { iss: this.apns.teamId, iat: Math.floor(now / 1000) },
      this.key,
    )
    this.jwt = { value, issuedAt: now }
    return value
  }

  /** Forget the cached JWT, so the next send re-signs (Apple refused it). */
  reset(): void {
    this.jwt = undefined
  }
}

/** Which APNs push an ApnsPushSender sends: the silent mailbox wake, or the PushKit call-offer wake (MSGR-8.1). */
export type ApnsPushKind = 'background' | 'voip'

/** ApnsPushSender options beyond the transport; each defaults to the MSGR-1.8 background sender. */
export interface ApnsSenderOptions {
  /** 'background' when absent. */
  readonly kind?: ApnsPushKind
  /** A provider JWT shared with another sender on the same connection; a private one when absent. */
  readonly providerToken?: ApnsProviderToken
}

/**
 * APNs over HTTP/2 with token-based (.p8) auth. kind 'background' (the
 * default) sends a background push (apns-push-type background, priority 5,
 * which is what Apple requires for content-available) whose whole body is
 * APNS_WAKE_PAYLOAD. kind 'voip' (MSGR-8.1-SERVER) sends a PushKit push to a
 * VoIP token: apns-push-type voip, priority 10, topic `<bundle id>.voip`,
 * expiration 0 (a call offer that cannot be delivered now is worthless
 * later), and APNS_VOIP_PAYLOAD as the whole body.
 */
export class ApnsPushSender implements PushSender {
  private readonly origin: string
  private readonly kind: ApnsPushKind
  private readonly providerToken: ApnsProviderToken

  constructor(
    private readonly apns: ApnsConfig,
    private readonly post: Http2Post,
    private readonly now: () => number = Date.now,
    private readonly onClose: () => void = () => undefined,
    options: ApnsSenderOptions = {},
  ) {
    this.origin = APNS_ORIGINS[apns.env]
    this.kind = options.kind ?? 'background'
    this.providerToken = options.providerToken ?? new ApnsProviderToken(apns, now)
  }

  async send(token: string, options: PushOptions = {}): Promise<void> {
    const alert = this.kind !== 'voip' && options.alert === true
    const authorization = `bearer ${this.providerToken.value()}`
    const headers: Record<string, string> = this.kind === 'voip'
      ? {
          authorization,
          'apns-push-type': 'voip',
          'apns-priority': '10',
          'apns-topic': `${this.apns.topic}.voip`,
          'apns-expiration': '0',
          'content-type': 'application/json',
        }
      : {
          authorization,
          'apns-push-type': alert ? 'alert' : 'background',
          'apns-priority': alert ? '10' : '5',
          'apns-topic': this.apns.topic,
          'content-type': 'application/json',
        }
    const payload = this.kind === 'voip' ? APNS_VOIP_PAYLOAD : alert ? APNS_ALERT_PAYLOAD : APNS_WAKE_PAYLOAD
    if (alert) {
      // Keep one generic pending alert per device while offline, rather than an old banner for every queued message.
      headers['apns-collapse-id'] = 'msgr-messages'
      headers['apns-expiration'] = String(Math.floor(this.now() / 1000) + 24 * 60 * 60)
    }
    let res: PushHttpResponse
    try {
      // encodeURIComponent: the route already restricts APNs tokens to hex; this keeps the path one segment regardless.
      res = await this.post(this.origin, `/3/device/${encodeURIComponent(token)}`, headers, JSON.stringify(payload))
    } catch (err) {
      throw transportError(err)
    }
    if (res.status === 200) return
    const body = parseJson(res.body)
    const reason = reasonCode(typeof body === 'object' && body !== null ? (body as { reason?: unknown }).reason : undefined)
    // A rejected provider token is re-signed on the next send rather than reused for the rest of its TTL.
    if (res.status === 403) this.providerToken.reset()
    throw new PushSendError(res.status, reason, res.status === 410)
  }

  close(): void {
    this.onClose()
  }
}

/** The OAuth scope an FCM v1 send needs. */
export const FCM_SCOPE = 'https://www.googleapis.com/auth/firebase.messaging'

/** Base URL of the FCM HTTP v1 API. */
export const FCM_API_BASE = 'https://fcm.googleapis.com/v1'

// Refresh the access token this long before Google says it expires, so a send never races the expiry.
const ACCESS_TOKEN_SKEW_MS = 60_000

function fcmErrorCode(text: string): string {
  const body = parseJson(text)
  if (typeof body !== 'object' || body === null) return 'unknown'
  const error = (body as { error?: unknown }).error
  if (typeof error !== 'object' || error === null) return 'unknown'
  const details = (error as { details?: unknown }).details
  if (Array.isArray(details)) {
    for (const detail of details) {
      const code = typeof detail === 'object' && detail !== null ? (detail as { errorCode?: unknown }).errorCode : undefined
      if (typeof code === 'string') return reasonCode(code)
    }
  }
  return reasonCode((error as { status?: unknown }).status)
}

/**
 * FCM HTTP v1: a service-account JWT (RS256) exchanged for an OAuth access
 * token, then messages:send with fcmWakeMessage — data-only, high priority.
 */
export class FcmPushSender implements PushSender {
  private readonly key: KeyObject
  private access: { token: string, expiresAt: number } | undefined

  constructor(
    private readonly fcm: FcmConfig,
    private readonly fetchImpl: PushFetch = fetch,
    private readonly now: () => number = Date.now,
  ) {
    this.key = createPrivateKey(fcm.privateKey)
  }

  async send(token: string): Promise<void> {
    const accessToken = await this.accessToken()
    const url = `${FCM_API_BASE}/projects/${encodeURIComponent(this.fcm.projectId)}/messages:send`
    let res: { status: number, text(): Promise<string> }
    let text: string
    try {
      res = await this.fetchImpl(url, {
        method: 'POST',
        headers: { authorization: `Bearer ${accessToken}`, 'content-type': 'application/json' },
        body: JSON.stringify(fcmWakeMessage(token)),
        signal: AbortSignal.timeout(PUSH_REQUEST_TIMEOUT_MS),
      })
      text = await res.text()
    } catch (err) {
      throw transportError(err)
    }
    if (res.status >= 200 && res.status < 300) return
    if (res.status === 401) this.access = undefined
    const code = fcmErrorCode(text)
    throw new PushSendError(res.status, code, code === 'UNREGISTERED')
  }

  private async accessToken(): Promise<string> {
    const now = this.now()
    if (this.access !== undefined && now < this.access.expiresAt - ACCESS_TOKEN_SKEW_MS) return this.access.token
    const iat = Math.floor(now / 1000)
    const assertion = signJwt(
      { alg: 'RS256', typ: 'JWT' },
      { iss: this.fcm.clientEmail, scope: FCM_SCOPE, aud: this.fcm.tokenUri, iat, exp: iat + 3600 },
      this.key,
    )
    let status: number
    let text: string
    try {
      const res = await this.fetchImpl(this.fcm.tokenUri, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion }).toString(),
        signal: AbortSignal.timeout(PUSH_REQUEST_TIMEOUT_MS),
      })
      status = res.status
      text = await res.text()
    } catch (err) {
      throw transportError(err)
    }
    const body = parseJson(text)
    const accessToken = typeof body === 'object' && body !== null ? (body as { access_token?: unknown }).access_token : undefined
    const expiresIn = typeof body === 'object' && body !== null ? (body as { expires_in?: unknown }).expires_in : undefined
    // The token response is never echoed: on success it is a bearer credential.
    if (status < 200 || status >= 300 || typeof accessToken !== 'string' || accessToken === '') {
      throw new PushSendError(status, 'oauth_token_exchange_failed', false)
    }
    const ttlMs = typeof expiresIn === 'number' && expiresIn > 0 ? expiresIn * 1000 : 3600_000
    this.access = { token: accessToken, expiresAt: now + ttlMs }
    return accessToken
  }
}

/** Provider transports and clock, injected by tests; the real network and Date.now when absent. */
export interface PushTransports {
  readonly http2?: Http2Post
  readonly fetch?: PushFetch
  readonly now?: () => number
}

/**
 * One sender per platform from config: the real provider when its
 * credentials are configured, otherwise an UnconfiguredPushSender that fails
 * every send loudly. Push config is optional per provider, so a deploy with
 * no iOS app still boots; a token for a provider it cannot reach is a counted
 * failure, never a silent no-op. The 'apns-voip' sender (MSGR-8.1-SERVER)
 * uses the APNS_* credentials, and shares the background sender's HTTP/2
 * connection and provider JWT.
 */
export function createPushSenders(config: Pick<Config, 'apns' | 'fcm'>, transports: PushTransports = {}): PushSenders {
  const now = transports.now ?? Date.now
  let apns: PushSender = new UnconfiguredPushSender('apns')
  let apnsVoip: PushSender = new UnconfiguredPushSender('apns-voip')
  if (config.apns !== undefined) {
    const providerToken = new ApnsProviderToken(config.apns, now)
    let post = transports.http2
    let onClose: () => void = () => undefined
    if (post === undefined) {
      // Http2Transport.close() clears its sessions, so the second sender's close is a no-op.
      const transport = new Http2Transport()
      post = transport.post
      onClose = () => transport.close()
    }
    apns = new ApnsPushSender(config.apns, post, now, onClose, { kind: 'background', providerToken })
    apnsVoip = new ApnsPushSender(config.apns, post, now, onClose, { kind: 'voip', providerToken })
  }
  const fcm: PushSender = config.fcm === undefined
    ? new UnconfiguredPushSender('fcm')
    : new FcmPushSender(config.fcm, transports.fetch ?? fetch, now)
  return { apns, fcm, 'apns-voip': apnsVoip }
}

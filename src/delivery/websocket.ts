import { randomUUID } from 'node:crypto'
import { STATUS_CODES } from 'node:http'
import type { IncomingMessage } from 'node:http'
import { isIP } from 'node:net'
import type { Duplex } from 'node:stream'
import type { FastifyBaseLogger, FastifyInstance } from 'fastify'
import { WebSocket, WebSocketServer } from 'ws'
import type { RawData } from 'ws'
import { UNAUTHORIZED_CODE, UNAUTHORIZED_MESSAGE, parseDeviceCredential } from '../auth/device-auth.js'
import type { DeviceVerifier } from '../auth/device-auth.js'
import { TokenBuckets } from '../auth/rate-limit.js'
import { refusalFor } from '../compat/policy.js'
import type { CompatRefusal } from '../compat/policy.js'
import type { CompatConfig } from '../config.js'
import type { DeleteResult, MessageStore } from '../messages/message-store.js'
import type { MailboxNotifier } from '../messages/notifier.js'
import type { DeliveryMetrics } from '../metrics/registry.js'

/**
 * Paths the delivery socket upgrades on. WHY two: the wire contract lists
 * `WS /websocket` while saying every route lives under /v1, the Android client
 * (MSGR-3.7) dials /v1/websocket, the iOS client (MSGR-4.7) and the edge proxy
 * (MSGR-1.9) name /websocket. Both are the same endpoint; anything else is 404.
 */
export const WEBSOCKET_PATHS: readonly string[] = ['/v1/websocket', '/websocket']

/** Close code sent to a device's older socket when a newer one connects (ticket MSGR-1.7). */
export const CLOSE_REPLACED = 4409

/** Close code sent to every socket of an account that DELETE /v1/accounts/me just erased (ticket MSGR-2.10). */
export const CLOSE_ACCOUNT_DELETED = 4401

/**
 * How long a deleted account's aci refuses new sockets, in ms (ticket MSGR-2.10).
 * WHY: an upgrade that authenticated before the deletion committed can reach
 * the registry after closeAccount ran; the tombstone closes it with 4401 too.
 * One minute far outlasts an upgrade; re-registration mints a new aci anyway.
 */
export const DELETED_ACCOUNT_TOMBSTONE_MS = 60_000

/**
 * How long an unlinked device refuses sockets whose auth began before the
 * unlink, in ms (ticket MSGR-7.1). Same reasoning as the account tombstone.
 */
export const UNLINKED_DEVICE_TOMBSTONE_MS = DELETED_ACCOUNT_TOMBSTONE_MS

/** Server ping interval in ms (ticket MSGR-1.7: "heartbeat ping every 30 s"). */
export const HEARTBEAT_INTERVAL_MS = 30_000

/** Unanswered pings after which a socket is terminated (ticket MSGR-1.7: "close at 2 missed pongs"). */
export const MAX_MISSED_PONGS = 2

/** Most pushed-but-unacked frames per connection; sending pauses until acks catch up (ticket MSGR-1.7). */
export const MAX_IN_FLIGHT = 100

/** Largest client frame accepted: clients only ever send `{"ack": "<uuid>"}`, so 4 KiB is generous. */
export const MAX_CLIENT_FRAME_BYTES = 4096

const GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/** What WebSocket delivery needs from the composition root (buildApp). */
export interface WebsocketDeliveryDeps {
  readonly messages: Pick<MessageStore, 'listPending' | 'deleteByGuid'>
  readonly mailbox: MailboxNotifier
  readonly metrics: DeliveryMetrics
  /** Device auth for the upgrade request (an AccountStore in production). */
  readonly verifier: DeviceVerifier
  /** The protocol compatibility policy (MSGR-1.11-SERVER: config.compat); the same decision the HTTP scope applies. */
  readonly compat: CompatConfig
  /** Live sockets by device; shared with whoever needs "does this device have a socket" (MSGR-1.8 push wake). */
  readonly connections: ConnectionRegistry
  /** Per-IP upgrade budget per minute (config.rateLimitPerMin). */
  readonly rateLimitPerMin: number
  /** Proxy hops whose X-Forwarded-For entry is trusted (app.ts TRUSTED_PROXY_HOPS). */
  readonly trustedProxyHops: number
  /** Milliseconds clock for the upgrade limiter; Date.now when absent. */
  readonly now?: () => number
  /** Ping interval; HEARTBEAT_INTERVAL_MS when absent. Tests shorten it. */
  readonly heartbeatMs?: number
  /**
   * The unauthenticated provisioning upgrade (MSGR-7.1), routed by this same
   * 'upgrade' listener: a second listener would race this one and answer the
   * same socket twice. Its paths are refused with 404 when absent.
   */
  readonly provisioning?: UpgradeRoute
}

/** An upgrade endpoint the delivery listener dispatches to after its path, query and per-IP checks. */
export interface UpgradeRoute {
  readonly paths: readonly string[]
  /** Whether the route can take one more socket; false refuses the upgrade (503) before it completes. */
  hasCapacity(): boolean
  /** Complete the upgrade; called only once the request passed every shared check. */
  accept(request: IncomingMessage, socket: Duplex, head: Buffer): void
}

// acis are stored lowercase, so the key matches notifier.ts's mailboxKey.
function deviceKey(aci: string, deviceId: number): string {
  return `${aci.toLowerCase()}.${deviceId}`
}

/** `{"ack": "<guid>"}` and nothing else, or undefined. */
function parseAck(data: RawData, isBinary: boolean): string | undefined {
  if (isBinary || !Buffer.isBuffer(data)) return undefined
  let frame: unknown
  try {
    frame = JSON.parse(data.toString('utf8'))
  } catch {
    return undefined
  }
  if (typeof frame !== 'object' || frame === null || Array.isArray(frame)) return undefined
  const keys = Object.keys(frame)
  const ack: unknown = (frame as Record<string, unknown>)['ack']
  if (keys.length !== 1 || typeof ack !== 'string' || !GUID.test(ack)) return undefined
  return ack.toLowerCase()
}

/**
 * One device's live socket and its delivery loop: drain pending envelopes
 * oldest first, keep at most MAX_IN_FLIGHT unacked frames out, delete an
 * envelope only on its ack. Nothing is marked delivered in the database, so an
 * unacked envelope is simply sent again on the next connect.
 */
class DeviceConnection {
  readonly key: string
  /** Pings sent since the last pong. */
  missedPongs = 0
  private readonly inFlight = new Set<string>()
  private draining = false
  private rerun = false
  private stopped = false
  private unsubscribe: () => void = () => undefined

  constructor(
    readonly socket: WebSocket,
    readonly aci: string,
    readonly deviceId: number,
    /** ConnectionRegistry.epoch() read before this socket's device auth began. */
    readonly authEpoch: number,
    private readonly deps: WebsocketDeliveryDeps,
    private readonly log: FastifyBaseLogger,
  ) {
    this.key = deviceKey(aci, deviceId)
  }

  start(): void {
    this.socket.on('pong', () => {
      this.missedPongs = 0
    })
    this.socket.on('message', (data, isBinary) => {
      void this.onFrame(data, isBinary)
    })
    // The mailbox signal carries no payload: it only says "re-read the mailbox".
    this.unsubscribe = this.deps.mailbox.subscribe(this.aci, this.deviceId, () => {
      void this.drain()
    })
    void this.drain()
  }

  /** Stop delivering (the socket is closing or replaced); idempotent. */
  stop(): void {
    this.stopped = true
    this.unsubscribe()
  }

  /**
   * Send pending envelopes until none are left or MAX_IN_FLIGHT are unacked.
   * WHY the draining/rerun pair: a notify that lands while a drain awaits the
   * database must neither start a second, interleaved drain (double sends) nor
   * be dropped (a missed envelope until reconnect), so it asks the running
   * drain to read once more.
   */
  async drain(): Promise<void> {
    if (this.stopped) return
    if (this.draining) {
      this.rerun = true
      return
    }
    this.draining = true
    try {
      for (;;) {
        this.rerun = false
        const room = MAX_IN_FLIGHT - this.inFlight.size
        // Paused, not buffered: the next ack frees a slot and calls drain again.
        if (room <= 0) return
        const page = await this.deps.messages.listPending(this.aci, this.deviceId, room, [...this.inFlight])
        for (const envelope of page.messages) {
          if (this.stopped || this.socket.readyState !== WebSocket.OPEN) return
          this.inFlight.add(envelope.guid)
          this.deps.metrics.recordPush(envelope.guid)
          this.socket.send(JSON.stringify(envelope), (err) => {
            if (err !== undefined && err !== null) this.log.warn({ deviceId: this.deviceId }, 'websocket send failed')
          })
        }
        if (this.stopped) return
        if (!page.more && !this.rerun) return
      }
    } catch (err) {
      this.log.error({ err, deviceId: this.deviceId }, 'websocket drain failed')
      // A reconnect re-drains from the database, so dropping the socket is the recovery path.
      if (!this.stopped) this.socket.close(1011, 'internal error')
    } finally {
      this.draining = false
    }
  }

  // Malformed frames are ignored rather than closing the socket: a client bug
  // must not cut off delivery, and nothing but a well-formed ack can delete.
  private async onFrame(data: RawData, isBinary: boolean): Promise<void> {
    const guid = parseAck(data, isBinary)
    if (guid === undefined) {
      this.log.warn({ deviceId: this.deviceId }, 'ignored a websocket frame that is not {ack: guid}')
      return
    }
    let result: DeleteResult
    try {
      result = await this.deps.messages.deleteByGuid(guid, this.aci, this.deviceId)
      if (result.kind === 'deleted') this.deps.metrics.recordAck(guid)
    } catch (err) {
      // The row is still there, but its slot can never be freed on this socket (only a
      // successful ack releases it), so enough failures would stall delivery on a live
      // connection. Close instead: a reconnect re-drains from the database and resends it.
      this.log.error({ err, deviceId: this.deviceId }, 'websocket ack failed')
      if (!this.stopped) this.socket.close(1011, 'internal error')
      return
    }
    // Released even when not-found (already acked via DELETE, swept, trimmed), or a slot would leak.
    this.inFlight.delete(guid)
    // Debug only, and never the guid: it is the signal tests wait on before reconnecting.
    this.log.debug({ deviceId: this.deviceId, deleted: result.kind === 'deleted' }, 'websocket ack processed')
    await this.drain()
  }
}

/** What ConnectionRegistry.add did with a new connection. */
export type AddResult =
  | { readonly kind: 'ok' }
  | { readonly kind: 'account-deleted' }
  | { readonly kind: 'device-unlinked', readonly code: number, readonly reason: string }

/**
 * The live delivery sockets, one per device. A newer connection for a device
 * closes the older one with CLOSE_REPLACED. MSGR-1.8 asks has() before a push
 * wake; account deletion closes sockets through it.
 */
export class ConnectionRegistry {
  private readonly live = new Map<string, DeviceConnection>()
  /** Lowercase aci of a recently deleted account -> when its tombstone expires (ms). */
  private readonly deleted = new Map<string, number>()
  /** Bumped by every closeDevice, so an unlink is ordered against upgrades whose auth began before it. */
  private seq = 0
  /** Device key of a recently unlinked device -> the unlink's seq, its close, and when it expires (ms). */
  private readonly unlinked = new Map<string, { seq: number, code: number, reason: string, expires: number }>()

  /** now: milliseconds clock for the deletion tombstones; Date.now when absent. */
  constructor(private readonly now: () => number = Date.now) {}

  /** Whether the device has a live delivery socket. */
  has(aci: string, deviceId: number): boolean {
    return this.live.has(deviceKey(aci, deviceId))
  }

  /**
   * @internal The unlink sequence now. An upgrade reads it before device auth;
   * add() refuses it when its device was unlinked after that read.
   */
  epoch(): number {
    return this.seq
  }

  /** How many devices have a live socket. */
  get size(): number {
    return this.live.size
  }

  /**
   * Close one device's live socket with code and stop its delivery (MSGR-7.1:
   * an unlinked device must not keep receiving on a socket it opened before).
   * False when the device has no live socket. Either way the unlink is
   * tombstoned: a socket whose auth began before this call (its credential read
   * predates the unlink) is refused by add() with the same code, while a device
   * relinked into the same id authenticates afterwards and is accepted.
   */
  closeDevice(aci: string, deviceId: number, code: number, reason = ''): boolean {
    const now = this.now()
    // WHY oldest-first with an early break (ticket MSGR-11.4-SERVER, MSGR-7.1
    // review): the idle sweep (devices/sweep.ts) calls this once per swept device, so a
    // full scan made one sweep O(N^2) on the event loop. Every tombstone gets
    // the same TTL and is (re)inserted at the tail, so insertion order is expiry
    // order and the first live entry ends the purge: amortized O(1) per call.
    // add() ignores an expired entry on read, so correctness never rests on it.
    for (const [tombstoned, entry] of this.unlinked) {
      if (entry.expires > now) break
      this.unlinked.delete(tombstoned)
    }
    const key = deviceKey(aci, deviceId)
    // Delete first, so a re-unlinked device moves to the tail and keeps the order.
    this.unlinked.delete(key)
    this.unlinked.set(key, { seq: ++this.seq, code, reason, expires: now + UNLINKED_DEVICE_TOMBSTONE_MS })
    const connection = this.live.get(key)
    if (connection === undefined) return false
    this.live.delete(connection.key)
    connection.stop()
    connection.socket.close(code, reason)
    return true
  }

  /** Close every live socket with code and stop its delivery. */
  closeAll(code: number, reason = ''): void {
    for (const connection of [...this.live.values()]) {
      connection.stop()
      connection.socket.close(code, reason)
    }
    this.live.clear()
  }

  /**
   * Close every live socket of one account (all its devices) with code and
   * stop their delivery. Account deletion (MSGR-2.10) calls it after the 204,
   * so a deleted account keeps no socket that could still be fed. The aci is
   * also tombstoned for DELETED_ACCOUNT_TOMBSTONE_MS, so a socket whose upgrade
   * was already past auth is refused by add() instead of registering.
   */
  closeAccount(aci: string, code: number, reason = ''): void {
    const now = this.now()
    for (const [tombstoned, expires] of this.deleted) {
      if (expires <= now) this.deleted.delete(tombstoned)
    }
    this.deleted.set(aci.toLowerCase(), now + DELETED_ACCOUNT_TOMBSTONE_MS)
    const prefix = `${aci.toLowerCase()}.`
    for (const [key, connection] of [...this.live.entries()]) {
      if (!key.startsWith(prefix)) continue
      connection.stop()
      connection.socket.close(code, reason)
      this.live.delete(key)
    }
  }

  /** Whether the account was deleted within the last DELETED_ACCOUNT_TOMBSTONE_MS. */
  isDeleted(aci: string): boolean {
    const expires = this.deleted.get(aci.toLowerCase())
    return expires !== undefined && expires > this.now()
  }

  /**
   * @internal Track a new connection, replacing (and closing) the device's
   * previous one. Nothing is tracked when its account was just deleted, or its
   * device was unlinked after its auth began; the result says which close to send.
   */
  add(connection: DeviceConnection): AddResult {
    if (this.isDeleted(connection.aci)) return { kind: 'account-deleted' }
    const unlinked = this.unlinked.get(connection.key)
    if (unlinked !== undefined && unlinked.expires > this.now() && unlinked.seq > connection.authEpoch) {
      return { kind: 'device-unlinked', code: unlinked.code, reason: unlinked.reason }
    }
    const previous = this.live.get(connection.key)
    if (previous !== undefined) {
      // Stop first, so the old socket sends nothing more while its close handshake runs.
      previous.stop()
      previous.socket.close(CLOSE_REPLACED, 'replaced by a newer connection')
    }
    this.live.set(connection.key, connection)
    return { kind: 'ok' }
  }

  /** @internal Forget a closed connection, unless a newer one already holds its device. */
  remove(connection: DeviceConnection): void {
    if (this.live.get(connection.key) === connection) this.live.delete(connection.key)
  }

  /** @internal Every live connection (the heartbeat walks them). */
  connections(): DeviceConnection[] {
    return [...this.live.values()]
  }
}

/**
 * The upgrade request's caller address, resolved the way fastify's trustProxy
 * resolves request.ip: hop 0 is the socket peer, and each trusted hop moves
 * one X-Forwarded-For entry leftwards. Anything that is not an address falls
 * back to the socket peer (http.ts clientIp).
 */
function upgradeClientIp(request: IncomingMessage, trustedProxyHops: number): string {
  const peer = request.socket.remoteAddress ?? '0.0.0.0'
  const header = request.headers['x-forwarded-for']
  const forwarded = (Array.isArray(header) ? header.join(',') : header ?? '')
    .split(',')
    .map((entry) => entry.trim())
    .filter((entry) => entry !== '')
    .reverse()
  const chain = [peer, ...forwarded]
  const candidate = chain[Math.min(trustedProxyHops, chain.length - 1)] ?? peer
  return isIP(candidate) !== 0 ? candidate : peer
}

/**
 * Answer an upgrade without upgrading: one raw HTTP response carrying the same
 * {error: {code, message, requestId}} envelope the HTTP routes use, then close.
 */
function refuse(socket: Duplex, status: number, code: string, message: string, headers: Record<string, string> = {}): void {
  respond(socket, { status, body: { error: { code, message, requestId: randomUUID() } } }, headers)
}

/** Write one complete raw HTTP response (e.g. MSGR-1.11's compatibility refusal) and close the socket. */
function respond(socket: Duplex, refusal: CompatRefusal, headers: Record<string, string> = {}): void {
  if (!socket.writable) {
    socket.destroy()
    return
  }
  const status = refusal.status
  const body = JSON.stringify(refusal.body)
  const lines = [
    `HTTP/1.1 ${status} ${STATUS_CODES[status] ?? ''}`,
    'Connection: close',
    'Content-Type: application/json; charset=utf-8',
    `Content-Length: ${Buffer.byteLength(body)}`,
    ...Object.entries(headers).map(([name, value]) => `${name}: ${value}`),
  ]
  socket.once('finish', () => socket.destroy())
  socket.end(`${lines.join('\r\n')}\r\n\r\n${body}`)
}

/**
 * WS /websocket (ticket MSGR-1.7) on the fastify server's own HTTP listener.
 *
 * WHY the upgrade is authenticated here by hand: a raw 'upgrade' event never
 * runs fastify's hooks, so device auth, the per-IP rate limit and the logger's
 * authorization redaction do not apply. This handler re-applies the first two
 * (its own per-IP bucket, then the same Basic check and the same detail-free
 * 401 before anything upgrades) and never logs a header at all.
 */
export function installWebsocketDelivery(app: FastifyInstance, deps: WebsocketDeliveryDeps): void {
  const wss = new WebSocketServer({ noServer: true, maxPayload: MAX_CLIENT_FRAME_BYTES, clientTracking: false })
  const limiter = new TokenBuckets(deps.rateLimitPerMin, deps.now)
  const log = app.log
  let closing = false

  function onConnection(socket: WebSocket, aci: string, deviceId: number, authEpoch: number): void {
    const connection = new DeviceConnection(socket, aci, deviceId, authEpoch, deps, log)
    socket.on('error', () => {
      log.warn({ deviceId }, 'websocket error')
    })
    socket.on('close', (code) => {
      connection.stop()
      deps.connections.remove(connection)
      log.info({ deviceId, code }, 'websocket closed')
    })
    const added = deps.connections.add(connection)
    if (added.kind === 'account-deleted') {
      // Authenticated before DELETE /v1/accounts/me committed, upgraded after it closed the account's sockets.
      log.info({ deviceId }, 'websocket for a deleted account; closing')
      socket.close(CLOSE_ACCOUNT_DELETED, 'account deleted')
      return
    }
    if (added.kind === 'device-unlinked') {
      // Authenticated before the unlink (DELETE /v1/devices/:id or the idle sweep) committed, upgraded after it.
      log.info({ deviceId }, 'websocket for an unlinked device; closing')
      socket.close(added.code, added.reason)
      return
    }
    log.info({ deviceId }, 'websocket connected')
    connection.start()
  }

  async function authenticate(request: IncomingMessage, socket: Duplex, head: Buffer): Promise<void> {
    const credential = parseDeviceCredential(request.headers.authorization)
    if (credential === undefined) return refuse(socket, 401, UNAUTHORIZED_CODE, UNAUTHORIZED_MESSAGE)
    // Before the credential read, so an unlink that lands while it runs refuses this socket in add().
    const authEpoch = deps.connections.epoch()
    const check = await deps.verifier.verifyDevice(credential.aci, credential.deviceId, credential.password)
    if (check.kind !== 'ok') return refuse(socket, 401, UNAUTHORIZED_CODE, UNAUTHORIZED_MESSAGE)
    await deps.verifier.touchLastSeen(credential.aci, credential.deviceId)
    // MSGR-1.11-SERVER: after auth like the HTTP scope's gate, and before the upgrade, so nothing drains.
    const incompatible = refusalFor(request.headers, deps.compat, randomUUID())
    if (incompatible !== undefined) {
      log.info({ deviceId: credential.deviceId, status: incompatible.status }, 'websocket refused by the compatibility policy')
      return respond(socket, incompatible)
    }
    if (closing) return refuse(socket, 503, 'UNAVAILABLE', 'server is shutting down')
    if (socket.destroyed) return
    wss.handleUpgrade(request, socket, head, (ws) => {
      onConnection(ws, credential.aci, credential.deviceId, authEpoch)
    })
  }

  app.server.on('upgrade', (request: IncomingMessage, socket: Duplex, head: Buffer) => {
    // The peer can reset mid-handshake; that must not become an uncaught error.
    socket.on('error', () => socket.destroy())
    if (closing) return refuse(socket, 503, 'UNAVAILABLE', 'server is shutting down')

    const url = new URL(request.url ?? '/', 'http://upgrade.invalid')
    const provisioning = deps.provisioning?.paths.includes(url.pathname) === true ? deps.provisioning : undefined
    if (provisioning === undefined && !WEBSOCKET_PATHS.includes(url.pathname)) {
      return refuse(socket, 404, 'NOT_FOUND', `route ${request.method ?? 'GET'} ${url.pathname} not found`)
    }
    // Like every route's noQuery schema: an unexpected key is refused, not ignored.
    if (url.search !== '') return refuse(socket, 400, 'VALIDATION_FAILED', 'querystring must be empty')

    // Before any Argon2id work, so password guessing over upgrades is throttled
    // too — and for the unauthenticated provisioning socket, the brake on one
    // address opening sockets without end. The registry's process-wide cap
    // (hasCapacity, below) bounds the total across many addresses.
    const take = limiter.take(upgradeClientIp(request, deps.trustedProxyHops))
    if (!take.allowed) {
      return refuse(socket, 429, 'RATE_LIMITED', 'too many requests', { 'Retry-After': String(take.retryAfter) })
    }

    if (provisioning !== undefined) {
      // After the per-IP take, so a refused flood is still throttled per IP (ticket MSGR-11.4-SERVER).
      // No compatibility gate (MSGR-1.11): it is unauthenticated and relays one linking envelope, never mail.
      if (!provisioning.hasCapacity()) return refuse(socket, 503, 'UNAVAILABLE', 'too many devices are waiting to be provisioned')
      return provisioning.accept(request, socket, head)
    }

    authenticate(request, socket, head).catch((err: unknown) => {
      log.error({ err }, 'websocket upgrade failed')
      refuse(socket, 500, 'INTERNAL', 'Internal Server Error')
    })
  })

  const heartbeat = setInterval(() => {
    for (const connection of deps.connections.connections()) {
      try {
        if (connection.missedPongs >= MAX_MISSED_PONGS) {
          log.info({ deviceId: connection.deviceId }, 'websocket missed pongs; terminating')
          connection.socket.terminate()
          continue
        }
        connection.missedPongs += 1
        connection.socket.ping()
      } catch (err) {
        log.warn({ err, deviceId: connection.deviceId }, 'websocket heartbeat failed')
      }
    }
  }, deps.heartbeatMs ?? HEARTBEAT_INTERVAL_MS)
  heartbeat.unref()

  // preClose, not onClose: the HTTP server only finishes closing once these
  // upgraded sockets are gone, so they must be dropped before it is asked to.
  app.addHook('preClose', async () => {
    closing = true
    clearInterval(heartbeat)
    for (const connection of deps.connections.connections()) {
      connection.stop()
      connection.socket.terminate()
    }
    await new Promise<void>((resolve) => {
      wss.close(() => resolve())
    })
  })
}

import { randomBytes } from 'node:crypto'
import type { IncomingMessage } from 'node:http'
import type { Duplex } from 'node:stream'
import { WebSocket, WebSocketServer } from 'ws'

/**
 * Paths the provisioning socket upgrades on (ticket MSGR-7.1-SERVER). WHY two:
 * the same reason as WEBSOCKET_PATHS — the ticket names /provisioning/address
 * while every client route lives under /v1. Both are the same endpoint.
 */
export const PROVISIONING_PATHS: readonly string[] = ['/v1/provisioning/address', '/provisioning/address']

/** Random bytes in a provisioning address; base64url-encoded it is PROVISIONING_ADDRESS_LENGTH characters. */
export const PROVISIONING_ADDRESS_BYTES = 16

/** Characters in a provisioning address on the wire (unpadded base64url of PROVISIONING_ADDRESS_BYTES). */
export const PROVISIONING_ADDRESS_LENGTH = 22

/** An unprovisioned socket is closed after this long: linking is one sitting, and an idle socket holds memory. */
export const PROVISIONING_TIMEOUT_MS = 10 * 60 * 1000

/** Close code for a provisioning socket that waited PROVISIONING_TIMEOUT_MS without an envelope. */
export const CLOSE_PROVISIONING_TIMEOUT = 4408

/** Close code after the one envelope was delivered: an address is good for exactly one relay. */
export const CLOSE_PROVISIONED = 1000

/** Largest client frame accepted: the new device never sends one, so anything is refused early. */
export const MAX_PROVISIONING_CLIENT_FRAME_BYTES = 128

/**
 * Most sockets waiting to be provisioned at once, process-wide (ticket MSGR-11.4-SERVER, MSGR-7.1 review).
 * WHY: the upgrade is unauthenticated and the per-IP bucket bounds one address,
 * not the total across many, so without it waiting sockets grow without end.
 */
export const PROVISIONING_MAX_WAITING = 10_000

/** What a registry needs; tests shorten the timeout and shrink the cap. */
export interface ProvisioningRegistryOptions {
  /** Idle socket lifetime; PROVISIONING_TIMEOUT_MS when absent. */
  readonly timeoutMs?: number
  /** Waiting-socket cap; PROVISIONING_MAX_WAITING when absent. Tests shrink it. */
  readonly maxWaiting?: number
}

interface Waiting {
  readonly socket: WebSocket
  readonly timer: NodeJS.Timeout
}

/**
 * The new devices waiting to be provisioned, by ephemeral address, in process
 * memory ONLY: the server never writes an address or an envelope anywhere
 * (ticket MSGR-7.1 AC1; routes.ts drops the PUT route's access lines, whose
 * URL would carry the address), so a restart simply drops the waiting sockets
 * and the new device asks for a fresh address. At most maxWaiting sockets
 * wait at once; the upgrade listener refuses the rest with 503.
 *
 * The first frame a provisioning socket receives is {"address": "..."}; the
 * second, if any, is the phone's envelope exactly as PUT
 * /v1/provisioning/:address carried it, after which the socket is closed.
 */
export class ProvisioningRegistry {
  /** The upgrade paths it answers; the delivery listener (websocket.ts) routes them here. */
  readonly paths: readonly string[] = PROVISIONING_PATHS
  private readonly waiting = new Map<string, Waiting>()
  private readonly wss = new WebSocketServer({
    noServer: true,
    maxPayload: MAX_PROVISIONING_CLIENT_FRAME_BYTES,
    clientTracking: false,
  })
  private readonly timeoutMs: number
  private readonly maxWaiting: number

  constructor(options: ProvisioningRegistryOptions = {}) {
    this.timeoutMs = options.timeoutMs ?? PROVISIONING_TIMEOUT_MS
    this.maxWaiting = options.maxWaiting ?? PROVISIONING_MAX_WAITING
  }

  /** How many sockets are waiting for an envelope. */
  get size(): number {
    return this.waiting.size
  }

  /** Whether another socket may wait; the upgrade listener refuses with 503 when false. */
  hasCapacity(): boolean {
    return this.waiting.size < this.maxWaiting
  }

  /** Whether an address has a waiting socket. */
  has(address: string): boolean {
    return this.waiting.has(address)
  }

  /**
   * Complete an already-vetted upgrade (path, query and per-IP limit are the
   * caller's job), allocate a fresh address and send it as the first frame.
   */
  accept(request: IncomingMessage, socket: Duplex, head: Buffer): void {
    // Defensive: a caller that skipped hasCapacity() still cannot grow the map
    // past the cap; nothing (ws, timer, address) is allocated for the socket.
    if (!this.hasCapacity()) {
      socket.destroy()
      return
    }
    this.wss.handleUpgrade(request, socket, head, (ws) => {
      this.register(ws)
    })
  }

  /**
   * Relay one envelope to the address's socket and close it. False when no
   * socket waits there (unknown, already provisioned, timed out or closed).
   */
  deliver(address: string, payload: string): boolean {
    const entry = this.waiting.get(address)
    if (entry === undefined) return false
    this.forget(address, entry)
    if (entry.socket.readyState !== WebSocket.OPEN) return false
    entry.socket.send(payload, () => {
      entry.socket.close(CLOSE_PROVISIONED, 'provisioned')
    })
    return true
  }

  /** Drop every waiting socket (server shutdown) and stop accepting. */
  async close(): Promise<void> {
    for (const [address, entry] of [...this.waiting]) {
      this.forget(address, entry)
      entry.socket.terminate()
    }
    await new Promise<void>((resolve) => {
      this.wss.close(() => resolve())
    })
  }

  private register(socket: WebSocket): void {
    // 128 bits from the CSPRNG: an address is the only thing standing between a
    // stranger and the envelope, so it must be unguessable, not merely unique.
    let address = randomBytes(PROVISIONING_ADDRESS_BYTES).toString('base64url')
    while (this.waiting.has(address)) address = randomBytes(PROVISIONING_ADDRESS_BYTES).toString('base64url')
    const timer = setTimeout(() => {
      const entry = this.waiting.get(address)
      if (entry === undefined) return
      this.forget(address, entry)
      entry.socket.close(CLOSE_PROVISIONING_TIMEOUT, 'provisioning timed out')
    }, this.timeoutMs)
    timer.unref()
    const entry: Waiting = { socket, timer }
    this.waiting.set(address, entry)
    // An unheard 'error' would throw; a reset peer just ends its wait.
    socket.on('error', () => socket.terminate())
    socket.on('close', () => {
      if (this.waiting.get(address) === entry) this.forget(address, entry)
    })
    socket.send(JSON.stringify({ address }))
  }

  private forget(address: string, entry: Waiting): void {
    clearTimeout(entry.timer)
    if (this.waiting.get(address) === entry) this.waiting.delete(address)
  }
}

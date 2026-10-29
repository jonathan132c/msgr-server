import type { AddressInfo } from 'node:net'
import type { FastifyInstance } from 'fastify'
import { WebSocket } from 'ws'

// Test support only (no *.test.ts suffix, so vitest never collects it as a suite).

/** Reject with a named error after ms, so a missing signal fails loudly instead of hanging the suite. */
export function within<T>(what: string, ms: number, promise: Promise<T>): Promise<T> {
  let timer: NodeJS.Timeout | undefined
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error(`timed out after ${ms} ms waiting for ${what}`)), ms)
  })
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer))
}

/** A ws client that keeps every frame as the exact text received and lets a test await the next one or the close. */
export class RawClient {
  readonly frames: string[] = []
  readonly closed: Promise<{ code: number }>
  private waiters: Array<{ count: number, resolve: () => void }> = []

  constructor(readonly socket: WebSocket) {
    socket.on('message', (data) => {
      this.frames.push(String(data))
      this.waiters = this.waiters.filter((w) => {
        if (this.frames.length < w.count) return true
        w.resolve()
        return false
      })
    })
    this.closed = new Promise((resolve) => {
      socket.on('close', (code) => resolve({ code }))
    })
  }

  /** Resolve once count frames in total have arrived. */
  async waitForFrames(count: number, ms = 5000): Promise<string[]> {
    if (this.frames.length < count) {
      await within(`${count} frames (have ${this.frames.length})`, ms, new Promise<void>((resolve) => {
        this.waiters.push({ count, resolve })
      }))
    }
    return this.frames.slice(0, count)
  }

  /** Resolve with the close code, bounded. */
  waitForClose(ms = 5000): Promise<{ code: number }> {
    return within('socket close', ms, this.closed)
  }
}

export type RawHandshake =
  | { kind: 'open', client: RawClient }
  | { kind: 'refused', status: number, body: string }
  | { kind: 'error', error: Error }

/** Open a socket on path (with any extra upgrade headers, e.g. MSGR-1.11's x-msgr-protocol) and resolve with how the handshake ended. */
export function connectRaw(port: number, path: string, authorization?: string, headers: Readonly<Record<string, string>> = {}): Promise<RawHandshake> {
  const all = authorization === undefined ? { ...headers } : { ...headers, authorization }
  const socket = new WebSocket(`ws://127.0.0.1:${port}${path}`, { headers: all })
  // Built before 'open' so no frame sent right after the handshake is missed.
  const client = new RawClient(socket)
  return within(`handshake on ${path}`, 5000, new Promise<RawHandshake>((resolve) => {
    socket.once('open', () => resolve({ kind: 'open', client }))
    socket.once('unexpected-response', (_req, res) => {
      let body = ''
      res.on('data', (chunk: Buffer) => {
        body += chunk.toString()
      })
      res.on('end', () => resolve({ kind: 'refused', status: res.statusCode ?? 0, body }))
    })
    // on, not once: a refused handshake can error again as it is torn down, and an unheard 'error' throws.
    socket.on('error', (error) => resolve({ kind: 'error', error }))
  }))
}

/** Listen on an ephemeral loopback port and return it. */
export async function listen(app: FastifyInstance): Promise<number> {
  await app.listen({ port: 0, host: '127.0.0.1' })
  return (app.server.address() as AddressInfo).port
}

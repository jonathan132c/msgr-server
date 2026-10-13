import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import type { FastifyBaseLogger } from 'fastify'
import type { Config, ObjectStoreConfig } from '../config.js'

// The object store port: avatars (MSGR-2.2-SERVER), attachments
// (MSGR-5.1-SERVER) and secure backups (MSGR-9.1-SERVER: one sealed archive
// per backup plus, on the paid tier, re-sealed attachment media). The server never sees an object's bytes: the client
// encrypts it (an avatar under its profile key, an attachment under a
// per-attachment key it sends only inside the E2E message envelope) and
// uploads it straight to the store through a presigned PUT URL, and other
// clients fetch it through a presigned GET URL. The server only mints those
// URLs and deletes objects whose last reference it removed. Every key is
// server-minted under a known prefix, and the prefix decides the size cap.

/** Largest avatar object a presigned upload accepts: 1 MiB (ticket MSGR-2.2-SERVER). */
export const AVATAR_MAX_BYTES = 1_048_576

/** Largest attachment object a presigned upload accepts: 100 MiB (ticket MSGR-5.1-SERVER). */
export const ATTACHMENT_MAX_BYTES = 104_857_600

/**
 * Largest backup archive object a presigned upload accepts: 5 GiB, the paid
 * tier's cap and also S3's single-PUT ceiling (ticket MSGR-9.1-SERVER). The
 * free tier's lower cap is the route's job: a key prefix cannot know the tier.
 */
export const BACKUP_ARCHIVE_MAX_BYTES = 5_368_709_120

/** Largest backup archive the free tier may upload: 100 MiB (ticket MSGR-9.1-SERVER). Enforced by POST /v1/backups/upload-url. */
export const BACKUP_FREE_ARCHIVE_MAX_BYTES = 104_857_600

/**
 * Largest backup media object: a 100 MiB attachment re-sealed under the
 * chunked AEAD contract (ticket MSGR-9.1-SERVER), i.e. the plaintext plus the
 * 12-byte base nonce plus one 16-byte tag per 1 MiB chunk. 100 MiB is exactly
 * 100 chunks; one more tag covers a final (possibly empty) chunk, so 101 tags.
 */
export const BACKUP_MEDIA_MAX_BYTES = ATTACHMENT_MAX_BYTES + 12 + 16 * 101

// The cap per key prefix (the key's first path segment). Keyed by the
// server-minted prefix rather than passed by the caller, so the in-memory
// store can enforce it on the body from the URL alone, whatever URL arrives.
const MAX_BYTES_BY_PREFIX: Readonly<Record<string, number>> = Object.freeze({
  avatars: AVATAR_MAX_BYTES,
  attachments: ATTACHMENT_MAX_BYTES,
  backups: BACKUP_ARCHIVE_MAX_BYTES,
  'backup-media': BACKUP_MEDIA_MAX_BYTES,
})

/** The largest object an upload to `key` may carry, from its first path segment; undefined for a prefix no route mints (ticket MSGR-5.1-SERVER). */
export function objectMaxBytes(key: string): number | undefined {
  const prefix = key.split('/', 1)[0] ?? ''
  return Object.hasOwn(MAX_BYTES_BY_PREFIX, prefix) ? MAX_BYTES_BY_PREFIX[prefix] : undefined
}

/** How long a presigned avatar GET URL is valid (ticket MSGR-2.2-SERVER: "valid 10 minutes"). */
export const AVATAR_GET_URL_TTL_SECONDS = 600

/**
 * How long a presigned avatar upload URL is valid: long enough for a slow
 * phone upload. The URL is reusable until it expires (nothing revokes it), so
 * a key the server stops tracking while its URL is live gets a deferred
 * re-delete (avatar_deletions) that runs after every URL for it is dead.
 */
export const AVATAR_UPLOAD_URL_TTL_SECONDS = 300

/** A presigned upload: the client sends exactly `headers` with a PUT of the object's bytes to `url`. */
export interface SignedUpload {
  readonly url: string
  /** Headers the signature covers; the client must send them unchanged (content-length pins the size). */
  readonly headers: Readonly<Record<string, string>>
}

/** The object store the profile, attachment, backup and account-deletion code depend on. */
export interface ObjectStore {
  /**
   * A presigned PUT for exactly `contentLength` bytes (1..objectMaxBytes(key))
   * at `key`, valid `ttlSeconds`. The length is inside the signed material, so
   * a larger body does not match the signature. Throws RangeError outside the
   * cap, or when `key` has a prefix with no cap (fail loud, never uncapped).
   */
  signedUploadUrl(key: string, contentLength: number, ttlSeconds: number): SignedUpload
  /** A presigned GET for `key`, valid `ttlSeconds`. */
  signedGetUrl(key: string, ttlSeconds: number): string
  /** Delete `key`; deleting an absent key succeeds. Rejects when the store refuses or cannot be reached. */
  deleteObject(key: string): Promise<void>
}

/** Thrown by UnconfiguredObjectStore: no OBJECT_STORE_* keys are set. The routes answer 503. */
export class ObjectStoreUnavailableError extends Error {
  constructor() {
    super('object store is not configured (OBJECT_STORE_* unset)')
    this.name = 'ObjectStoreUnavailableError'
  }
}

/**
 * The store for a deployment without OBJECT_STORE_*. Every call fails loudly,
 * so an avatar upload is a 503 rather than a URL that leads nowhere.
 */
export class UnconfiguredObjectStore implements ObjectStore {
  signedUploadUrl(): SignedUpload {
    throw new ObjectStoreUnavailableError()
  }

  signedGetUrl(): string {
    throw new ObjectStoreUnavailableError()
  }

  async deleteObject(): Promise<void> {
    throw new ObjectStoreUnavailableError()
  }
}

/**
 * Delete an avatar object whose last reference was just committed away.
 * Object deletes cannot join the Postgres transaction, so they run after it:
 * a failure here orphans one ciphertext object (logged with its key so an
 * operator can remove it) rather than leaving a profile that points at
 * nothing, and never turns the committed write into an error.
 */
export async function deleteReplacedAvatar(objects: Pick<ObjectStore, 'deleteObject'>, key: string, log: FastifyBaseLogger): Promise<void> {
  try {
    await objects.deleteObject(key)
  } catch (err) {
    log.warn({ avatarKey: key, err: err instanceof Error ? err.message : String(err) }, 'avatar object delete failed')
  }
}

function checkLength(key: string, contentLength: number): void {
  const max = objectMaxBytes(key)
  if (max === undefined) throw new RangeError('object key has no known prefix, so no size cap: refusing to sign')
  if (!Number.isSafeInteger(contentLength) || contentLength < 1 || contentLength > max) {
    throw new RangeError(`contentLength must be an integer in 1..${max}`)
  }
}

// ---------------------------------------------------------------------------
// S3-compatible store: AWS Signature Version 4 query-string presigning,
// written against the published SigV4 spec with node:crypto (no SDK).

/** SigV4 RFC 3986 encoding: encodeURIComponent plus the four characters it leaves alone. */
function uriEncode(value: string): string {
  return encodeURIComponent(value).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`)
}

/** An object key as a canonical URI path: each segment encoded, the slashes kept. */
function encodeKeyPath(key: string): string {
  return key.split('/').map(uriEncode).join('/')
}

function hmac(key: Buffer | string, data: string): Buffer {
  return createHmac('sha256', key).update(data, 'utf8').digest()
}

function sha256Hex(data: string): string {
  return createHash('sha256').update(data, 'utf8').digest('hex')
}

/** `20130524T000000Z`: the ISO-8601 basic form SigV4 signs. */
function amzDate(at: Date): string {
  return at.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, '')
}

/** One SigV4 query-presign request. */
export interface PresignInput {
  readonly method: 'GET' | 'PUT' | 'DELETE'
  /** The full object URL without a query: origin plus the canonical path. */
  readonly url: URL
  readonly region: string
  readonly accessKeyId: string
  readonly secretAccessKey: string
  readonly at: Date
  readonly expiresSeconds: number
  /** Headers besides host that the signature must cover (lower-case names). */
  readonly headers?: Readonly<Record<string, string>>
}

/**
 * Presign a request with SigV4 query authentication (service s3, payload
 * UNSIGNED-PAYLOAD). Every header passed in, plus host, is listed in
 * X-Amz-SignedHeaders and hashed into the signature, so a request that sends a
 * different value for any of them is refused by the store.
 */
export function presignS3Url(input: PresignInput): string {
  const date = amzDate(input.at)
  const day = date.slice(0, 8)
  const scope = `${day}/${input.region}/s3/aws4_request`
  const headers: Record<string, string> = { host: input.url.host }
  for (const [name, value] of Object.entries(input.headers ?? {})) headers[name.toLowerCase()] = value.trim()
  const names = Object.keys(headers).sort()
  const signedHeaders = names.join(';')

  const query: Record<string, string> = {
    'X-Amz-Algorithm': 'AWS4-HMAC-SHA256',
    'X-Amz-Credential': `${input.accessKeyId}/${scope}`,
    'X-Amz-Date': date,
    'X-Amz-Expires': String(input.expiresSeconds),
    'X-Amz-SignedHeaders': signedHeaders,
  }
  const canonicalQuery = Object.keys(query)
    .sort()
    .map((name) => `${uriEncode(name)}=${uriEncode(query[name] ?? '')}`)
    .join('&')
  const canonicalHeaders = names.map((name) => `${name}:${headers[name] ?? ''}\n`).join('')
  const canonicalRequest = [
    input.method,
    input.url.pathname,
    canonicalQuery,
    canonicalHeaders,
    signedHeaders,
    'UNSIGNED-PAYLOAD',
  ].join('\n')
  const stringToSign = ['AWS4-HMAC-SHA256', date, scope, sha256Hex(canonicalRequest)].join('\n')
  const signingKey = hmac(hmac(hmac(hmac(`AWS4${input.secretAccessKey}`, day), input.region), 's3'), 'aws4_request')
  const signature = hmac(signingKey, stringToSign).toString('hex')
  return `${input.url.origin}${input.url.pathname}?${canonicalQuery}&X-Amz-Signature=${signature}`
}

/** The fetch signature the S3 store's deletes depend on (global fetch satisfies it); injected so tests never reach a store. */
export type ObjectStoreFetch = (url: string, init: { method: 'DELETE', signal?: AbortSignal }) => Promise<{ status: number }>

/** Abandon one object-store delete after this long; a hung store must not hold a request open. */
export const OBJECT_STORE_REQUEST_TIMEOUT_MS = 10_000

/** Thrown when the store answers a delete with anything but 2xx. Carries the status only. */
export class ObjectStoreError extends Error {
  readonly status: number

  constructor(status: number) {
    super(`object store answered ${status}`)
    this.name = 'ObjectStoreError'
    this.status = status
  }
}

/** Optional seams for S3ObjectStore. */
export interface S3ObjectStoreOptions {
  /** global fetch when absent. */
  readonly fetch?: ObjectStoreFetch
  /** The signing clock; the real clock when absent. Tests pin it. */
  readonly now?: () => Date
}

/**
 * An S3-compatible store addressed path-style (`endpoint/bucket/key`), which
 * AWS S3, MinIO and R2 all accept. Uploads are presigned PUTs whose signature
 * covers content-length (capped at objectMaxBytes(key): 1 MiB for an avatar,
 * 100 MiB for an attachment); reads are presigned GETs;
 * deletes are presigned DELETEs the server itself sends.
 */
export class S3ObjectStore implements ObjectStore {
  private readonly fetchFn: ObjectStoreFetch
  private readonly now: () => Date

  constructor(private readonly config: ObjectStoreConfig, options: S3ObjectStoreOptions = {}) {
    this.fetchFn = options.fetch ?? ((url, init) => fetch(url, init))
    this.now = options.now ?? (() => new Date())
  }

  private objectUrl(key: string): URL {
    const base = new URL(this.config.endpoint)
    const prefix = base.pathname.replace(/\/+$/, '')
    return new URL(`${base.origin}${prefix}/${this.config.bucket}/${encodeKeyPath(key)}`)
  }

  private presign(method: PresignInput['method'], key: string, ttlSeconds: number, headers?: Record<string, string>): string {
    return presignS3Url({
      method,
      url: this.objectUrl(key),
      region: this.config.region,
      accessKeyId: this.config.accessKeyId,
      secretAccessKey: this.config.secretAccessKey,
      at: this.now(),
      expiresSeconds: ttlSeconds,
      ...(headers === undefined ? {} : { headers }),
    })
  }

  signedUploadUrl(key: string, contentLength: number, ttlSeconds: number): SignedUpload {
    checkLength(key, contentLength)
    // S3 cannot presign a PUT for "at most N bytes", only for exactly N: the
    // client declares the size, it is capped above, and content-length goes
    // into the signed headers so the store refuses any other body length.
    const headers = { 'content-length': String(contentLength) }
    return { url: this.presign('PUT', key, ttlSeconds, headers), headers }
  }

  signedGetUrl(key: string, ttlSeconds: number): string {
    return this.presign('GET', key, ttlSeconds)
  }

  async deleteObject(key: string): Promise<void> {
    const url = this.presign('DELETE', key, 60)
    const { status } = await this.fetchFn(url, { method: 'DELETE', signal: AbortSignal.timeout(OBJECT_STORE_REQUEST_TIMEOUT_MS) })
    // S3 answers 204 for a deleted and an absent key alike; MinIO/R2 may say 200 or 404.
    if (status === 404 || (status >= 200 && status < 300)) return
    throw new ObjectStoreError(status)
  }
}

// ---------------------------------------------------------------------------
// In-memory store for tests and local development.

/** Why InMemoryObjectStore refused an upload; 'stored' when it kept the object. */
export type InMemoryUploadOutcome = 'stored' | 'too-large' | 'length-mismatch' | 'bad-signature' | 'expired'

/** Where InMemoryObjectStore's URLs point; never resolvable, they are only ever handed back to the store. */
export const IN_MEMORY_ORIGIN = 'http://object-store.invalid'

/** The object key an InMemoryObjectStore URL addresses (its decoded path), signed or not. */
function urlKey(raw: string): string {
  return decodeURIComponent(new URL(raw).pathname.slice(1))
}

/**
 * A process-local store whose URLs are HMAC-signed under a per-instance key,
 * so a test can drive the whole upload -> profile -> fetch -> delete flow:
 * putViaUploadUrl plays the client's PUT, getViaUrl the client's GET. It
 * enforces objectMaxBytes(key) on the body itself, not only through the signed
 * length, so the cap holds even for a URL signed by a buggy caller.
 */
export class InMemoryObjectStore implements ObjectStore {
  private readonly objects = new Map<string, Buffer>()
  private readonly secret = randomBytes(32)
  private readonly now: () => number

  constructor(options: { readonly now?: () => number } = {}) {
    this.now = options.now ?? Date.now
  }

  private sign(fields: string): string {
    return createHmac('sha256', this.secret).update(fields).digest('base64url')
  }

  private url(op: 'put' | 'get', key: string, ttlSeconds: number, length?: number): string {
    const expires = Math.floor(this.now() / 1000) + ttlSeconds
    const params = new URLSearchParams({ op, expires: String(expires) })
    if (length !== undefined) params.set('length', String(length))
    params.set('signature', this.sign(`${op}\n${key}\n${expires}\n${length ?? ''}`))
    return `${IN_MEMORY_ORIGIN}/${encodeKeyPath(key)}?${params.toString()}`
  }

  /** The key a URL addresses, when its signature, op and expiry check out. */
  private verify(raw: string, op: 'put' | 'get'): { kind: 'ok', key: string, length: number | undefined } | { kind: 'bad-signature' | 'expired' } {
    const url = new URL(raw)
    const key = urlKey(raw)
    const expires = url.searchParams.get('expires') ?? ''
    const length = url.searchParams.get('length') ?? ''
    const given = Buffer.from(url.searchParams.get('signature') ?? '')
    const expected = Buffer.from(this.sign(`${op}\n${key}\n${expires}\n${length}`))
    if (url.searchParams.get('op') !== op || given.length !== expected.length || !timingSafeEqual(given, expected)) {
      return { kind: 'bad-signature' }
    }
    if (Number(expires) * 1000 < this.now()) return { kind: 'expired' }
    return { kind: 'ok', key, length: length === '' ? undefined : Number(length) }
  }

  signedUploadUrl(key: string, contentLength: number, ttlSeconds: number): SignedUpload {
    checkLength(key, contentLength)
    return {
      url: this.url('put', key, ttlSeconds, contentLength),
      headers: { 'content-length': String(contentLength) },
    }
  }

  signedGetUrl(key: string, ttlSeconds: number): string {
    return this.url('get', key, ttlSeconds)
  }

  async deleteObject(key: string): Promise<void> {
    this.objects.delete(key)
  }

  /** The client's PUT to an upload URL: stores `body`, or names why it was refused. */
  putViaUploadUrl(url: string, body: Buffer): InMemoryUploadOutcome {
    // The cap first and unconditionally: an oversized body is refused whatever
    // URL it came with. The cap comes from the key the URL addresses, so an
    // unknown prefix (no cap) is refused too rather than stored uncapped.
    const max = objectMaxBytes(urlKey(url))
    if (max === undefined || body.length > max) return 'too-large'
    const checked = this.verify(url, 'put')
    if (checked.kind !== 'ok') return checked.kind
    if (checked.length !== body.length) return 'length-mismatch'
    this.objects.set(checked.key, Buffer.from(body))
    return 'stored'
  }

  /** The client's GET on a signed URL: the object, or undefined when the URL is bad, expired or the object is gone. */
  getViaUrl(url: string): Buffer | undefined {
    const checked = this.verify(url, 'get')
    return checked.kind === 'ok' ? this.objects.get(checked.key) : undefined
  }

  /** Every stored key, sorted. */
  keys(): string[] {
    return [...this.objects.keys()].sort()
  }
}

/** The production store: S3 when OBJECT_STORE_* is configured, otherwise one that answers every call with ObjectStoreUnavailableError. */
export function createObjectStore(config: Pick<Config, 'objectStore'>): ObjectStore {
  return config.objectStore === undefined ? new UnconfiguredObjectStore() : new S3ObjectStore(config.objectStore)
}

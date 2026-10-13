import { randomBytes } from 'node:crypto'
import { PrivateKey } from '@signalapp/libsignal-client'
import { canonicalString } from '../backups/signature.js'

// Test support only (no *.test.ts suffix, so vitest never collects it as a suite).
// Plays the client side of the MSGR-9.1-SERVER secure-backup contract: a backup
// identity and libsignal-signed request headers.

/** A client's backup identity: a random backupId and a fresh libsignal auth key pair. */
export interface BackupIdentity {
  readonly backupId: Buffer
  readonly privateKey: PrivateKey
  /** base64 of the 33-byte serialized public key, as PUT /v1/backups/auth takes it. */
  readonly publicKeyBase64: string
  /** base64 backupId, as X-Backup-Id carries it. */
  readonly idHeader: string
}

/** A fresh identity (random backupId; key pair from PrivateKey.generate()). */
export function newBackupIdentity(): BackupIdentity {
  const backupId = randomBytes(16)
  const privateKey = PrivateKey.generate()
  return {
    backupId,
    privateKey,
    publicKeyBase64: Buffer.from(privateKey.getPublicKey().serialize()).toString('base64'),
    idHeader: backupId.toString('base64'),
  }
}

/** What to vary from an honest signature, to prove each one is refused. */
export interface SignOptions {
  /** Sign with this key instead of the identity's. */
  readonly signWith?: PrivateKey
  /** Sign over these body bytes instead of the ones sent. */
  readonly signedBody?: string
  /** Sign over this method/path instead of the ones sent. */
  readonly signedMethod?: string
  readonly signedPath?: string
}

/** A signed request ready for app.inject: method, url, headers and the exact payload bytes. */
export interface SignedRequest {
  readonly method: 'GET' | 'POST' | 'PUT' | 'DELETE'
  readonly url: string
  readonly headers: Record<string, string>
  readonly payload?: string
}

/**
 * Sign `method url` with `body` (JSON-encoded when an object) at `timestampMs`
 * over the contract's canonical string.
 */
export function signedRequest(
  identity: BackupIdentity,
  method: SignedRequest['method'],
  url: string,
  timestampMs: number,
  body?: unknown,
  options: SignOptions = {},
): SignedRequest {
  const payload = body === undefined ? undefined : JSON.stringify(body)
  const signedBody = options.signedBody ?? payload ?? ''
  const message = canonicalString(options.signedMethod ?? method, options.signedPath ?? url, String(timestampMs), Buffer.from(signedBody, 'utf8'))
  const signature = (options.signWith ?? identity.privateKey).sign(Uint8Array.from(message))
  const headers: Record<string, string> = {
    'x-backup-id': identity.idHeader,
    'x-backup-timestamp': String(timestampMs),
    'x-backup-signature': Buffer.from(signature).toString('base64'),
  }
  if (payload !== undefined) headers['content-type'] = 'application/json'
  return { method, url, headers, ...(payload === undefined ? {} : { payload }) }
}

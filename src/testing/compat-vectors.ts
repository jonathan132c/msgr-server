import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

// Test support only (no *.test.ts suffix, so vitest never collects it as a suite).
// Loads the retained msgr-protocol-compatibility-v1 vectors (MSGR-1.11-SERVER)
// that the compat suites byte-check against the live server's responses.

/** The request-id placeholder in a retained response body. */
export const REQUEST_ID_PLACEHOLDER = '<requestId>'

/** One retained request: the compatibility headers it sends and what the server must do with it. */
export interface CompatRequestVector {
  readonly headers: Readonly<Record<string, string>>
  readonly outcome: 'served' | 'incompatible' | 'malformedProtocol' | 'malformedClient'
}

/** One retained response: status and exact body, with REQUEST_ID_PLACEHOLDER for the server-minted id. */
export interface CompatResponseVector {
  readonly status: number
  readonly body: Record<string, unknown>
}

/** The whole retained vector file (src/compat/compat-vectors.json). */
export interface CompatVectors {
  readonly contract: string
  readonly producer: string
  readonly consumers: readonly string[]
  readonly policy: { readonly minProtocol: number, readonly maxProtocol: number, readonly updateUrl: string }
  readonly requests: Readonly<Record<string, CompatRequestVector>>
  readonly responses: Readonly<Record<'incompatible' | 'malformedProtocol' | 'malformedClient' | 'unauthenticated', CompatResponseVector>>
}

/** The retained vectors committed beside the policy (src/compat/compat-vectors.json). */
export function loadCompatVectors(): CompatVectors {
  const here = dirname(fileURLToPath(import.meta.url))
  // Same relative location from src/testing and dist/testing; the JSON lives only in src.
  return JSON.parse(readFileSync(resolve(here, '../../src/compat/compat-vectors.json'), 'utf8')) as CompatVectors
}

/** A retained response body with its request-id placeholder filled in, for an exact comparison. */
export function expectedBody(vector: CompatResponseVector, requestId: string): unknown {
  return JSON.parse(JSON.stringify(vector.body).split(JSON.stringify(REQUEST_ID_PLACEHOLDER)).join(JSON.stringify(requestId)))
}

/** The env keys that boot a server with the retained vectors' policy. */
export function compatVectorEnv(vectors: CompatVectors = loadCompatVectors()): NodeJS.ProcessEnv {
  return {
    MSGR_COMPAT_MIN_PROTOCOL: String(vectors.policy.minProtocol),
    MSGR_COMPAT_MAX_PROTOCOL: String(vectors.policy.maxProtocol),
    MSGR_COMPAT_UPDATE_URL: vectors.policy.updateUrl,
  }
}

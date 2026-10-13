import { createHmac, timingSafeEqual } from 'node:crypto'
import { TURN_CREDENTIAL_TTL_SECONDS } from '../config.js'
import type { TurnConfig } from '../config.js'

// Short-lived TURN credentials (MSGR-8.1-SERVER) in coturn's use-auth-secret
// ("TURN REST API") scheme: the username is `<expiry-epoch>:<aci>` and the
// password is base64(HMAC-SHA1(static-auth-secret, username)). coturn
// recomputes the HMAC from its own copy of the secret and refuses a username
// whose expiry has passed, so the server keeps no credential state at all.

/** What GET /v1/calling/turn returns: one credential and the relay URIs it is good for. */
export interface TurnCredential {
  /** `<expiry-epoch-seconds>:<aci>`. */
  readonly username: string
  /** base64(HMAC-SHA1(TURN_SECRET, username)). A bearer credential until the expiry: never logged. */
  readonly password: string
  /** TURN_URIS: at least one plain turn: and one TLS turns: URI. */
  readonly uris: readonly string[]
  /** Seconds the credential is valid for (TURN_CREDENTIAL_TTL_SECONDS). */
  readonly ttl: number
}

/** The coturn use-auth-secret password for a username. */
export function turnPassword(secret: string, username: string): string {
  return createHmac('sha1', secret).update(username).digest('base64')
}

/** Issues TURN credentials for the configured relay; clock injectable so tests pin the expiry. */
export class TurnCredentialIssuer {
  constructor(
    private readonly turn: TurnConfig,
    private readonly now: () => number = Date.now,
  ) {}

  /** A credential for `aci`, valid for TURN_CREDENTIAL_TTL_SECONDS from now. */
  issue(aci: string): TurnCredential {
    const expiry = Math.floor(this.now() / 1000) + TURN_CREDENTIAL_TTL_SECONDS
    const username = `${expiry}:${aci}`
    return { username, password: turnPassword(this.turn.secret, username), uris: this.turn.uris, ttl: TURN_CREDENTIAL_TTL_SECONDS }
  }
}

/**
 * The reference for coturn's own check of an issued credential: true only
 * when the username is `<expiry>:<user>`, the password is that username's
 * HMAC under `secret`, and nowMs is before the expiry. At or after the expiry
 * it is refused, as coturn refuses it. The comparison is constant-time.
 */
export function verifyTurnCredential(input: { secret: string, username: string, password: string, nowMs: number }): boolean {
  const match = /^(\d+):(.+)$/.exec(input.username)
  if (match === null) return false
  const expected = Buffer.from(turnPassword(input.secret, input.username))
  const given = Buffer.from(input.password)
  if (expected.length !== given.length || !timingSafeEqual(expected, given)) return false
  return Math.floor(input.nowMs / 1000) < Number(match[1])
}

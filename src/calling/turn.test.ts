import { createHmac } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { TURN_CREDENTIAL_TTL_SECONDS } from '../config.js'
import { readRepoFile } from '../testing/deploy-artifacts.js'
import { TurnCredentialIssuer, turnPassword, verifyTurnCredential } from './turn.js'

// MSGR-8.1-SERVER AC1: coturn's use-auth-secret scheme, with a pinned clock and a known secret.
const SECRET = 'north-wind-turn-secret-0123456789abcdef'
const ACI = '5d2e8f1a-0b3c-4d5e-9f60-7a8b9c0d1e2f'
const NOW_MS = 1_700_000_000_000
const EXPIRY = 1_700_000_000 + 3600
const URIS = ['turn:turn.example.test:3478?transport=udp', 'turns:turn.example.test:5349?transport=tcp']
// base64(HMAC-SHA1(SECRET, `${EXPIRY}:${ACI}`)), computed once outside this code
// (Python's hmac module), so the scheme cannot drift along with the implementation.
const EXPECTED_PASSWORD = 'ib0NNgiFJGL3rxUBaiMUKnNsJdU='

function issuer(now = NOW_MS): TurnCredentialIssuer {
  return new TurnCredentialIssuer({ secret: SECRET, uris: URIS }, () => now)
}

describe('TurnCredentialIssuer (MSGR-8.1 AC1)', () => {
  it('issues username <expiry-epoch>:<aci> with expiry = now + the 1-hour TTL', () => {
    expect(TURN_CREDENTIAL_TTL_SECONDS).toBe(3600)
    expect(issuer().issue(ACI).username).toBe(`${EXPIRY}:${ACI}`)
  })

  it('issues password base64(HMAC-SHA1(secret, username)), coturn\'s use-auth-secret scheme', () => {
    const credential = issuer().issue(ACI)
    expect(credential.password).toBe(EXPECTED_PASSWORD)
    expect(credential.password).toBe(createHmac('sha1', SECRET).update(credential.username).digest('base64'))
    expect(turnPassword(SECRET, credential.username)).toBe(EXPECTED_PASSWORD)
  })

  it('returns the ttl and passes the configured plain and TLS URIs through', () => {
    const credential = issuer().issue(ACI)
    expect(credential.ttl).toBe(3600)
    expect(credential.uris).toEqual(URIS)
    expect(Object.keys(credential).sort()).toEqual(['password', 'ttl', 'uris', 'username'])
  })

  it('floors a sub-second clock, so the expiry is a whole epoch second', () => {
    expect(issuer(NOW_MS + 999).issue(ACI).username).toBe(`${EXPIRY}:${ACI}`)
  })
})

describe('verifyTurnCredential (MSGR-8.1 AC1: the reference for coturn\'s check)', () => {
  const { username, password } = issuer().issue(ACI)

  it('accepts an issued credential before its expiry', () => {
    expect(verifyTurnCredential({ secret: SECRET, username, password, nowMs: NOW_MS })).toBe(true)
    expect(verifyTurnCredential({ secret: SECRET, username, password, nowMs: (EXPIRY - 1) * 1000 })).toBe(true)
    expect(verifyTurnCredential({ secret: SECRET, username, password, nowMs: EXPIRY * 1000 - 1 })).toBe(true)
  })

  it('rejects it at and after the expiry', () => {
    expect(verifyTurnCredential({ secret: SECRET, username, password, nowMs: EXPIRY * 1000 })).toBe(false)
    expect(verifyTurnCredential({ secret: SECRET, username, password, nowMs: (EXPIRY + 1) * 1000 })).toBe(false)
  })

  it('rejects a wrong secret, a tampered password, a tampered username and a malformed username', () => {
    expect(verifyTurnCredential({ secret: `${SECRET}x`, username, password, nowMs: NOW_MS })).toBe(false)
    const tampered = `${password[0] === 'A' ? 'B' : 'A'}${password.slice(1)}`
    expect(verifyTurnCredential({ secret: SECRET, username, password: tampered, nowMs: NOW_MS })).toBe(false)
    expect(verifyTurnCredential({ secret: SECRET, username, password: password.slice(1), nowMs: NOW_MS })).toBe(false)
    // A later expiry under the same password: the HMAC no longer matches.
    expect(verifyTurnCredential({ secret: SECRET, username: `${EXPIRY + 3600}:${ACI}`, password, nowMs: NOW_MS })).toBe(false)
    for (const bad of [ACI, `:${ACI}`, `${EXPIRY}:`, `abc:${ACI}`]) {
      expect(verifyTurnCredential({ secret: SECRET, username: bad, password: turnPassword(SECRET, bad), nowMs: NOW_MS })).toBe(false)
    }
  })
})

describe('docs/manual-tests.md (MSGR-8.1 AC1, the live half)', () => {
  it('carries the coturn step with fetch, allocate before and after the TTL, and the expected observation', () => {
    const doc = readRepoFile('docs/manual-tests.md')
    const heading = '## MSGR-8.1-SERVER — coturn accepts issued credentials'
    expect(doc).toContain(heading)
    const section = doc.slice(doc.indexOf(heading)).split(/\n## /)[0] ?? ''
    expect(section).toContain('/v1/calling/turn')
    expect(section).toContain('turnutils_uclient')
    expect(section).toMatch(/accepted until the TTL, rejected after it/)
  })
})

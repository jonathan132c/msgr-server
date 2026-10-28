// MSGR-1.11-SERVER: the one compatibility decision and its encoder, case by case,
// and the retained vectors checked against the encoder's exact output.
import { describe, expect, it } from 'vitest'
import { DEFAULT_COMPAT_MAX_PROTOCOL, DEFAULT_COMPAT_MIN_PROTOCOL } from '../config.js'
import type { CompatConfig } from '../config.js'
import { expectedBody, loadCompatVectors } from '../testing/compat-vectors.js'
import {
  CLIENT_HEADER,
  INCOMPATIBLE_CODE,
  INCOMPATIBLE_STATUS,
  LEGACY_PROTOCOL_VERSION,
  MAX_CLIENT_METADATA_LENGTH,
  PROTOCOL_HEADER,
  compatRefusal,
  decideCompatibility,
  refusalFor,
} from './policy.js'

const ONE: CompatConfig = { minProtocol: 1, maxProtocol: 1, updateUrl: null }
const RANGE: CompatConfig = { minProtocol: 2, maxProtocol: 4, updateUrl: 'https://updates.msgr.example.test/desktop' }

describe('decideCompatibility (one decision for every delivery path)', () => {
  it('pins the wire names and the legacy protocol', () => {
    expect(PROTOCOL_HEADER).toBe('x-msgr-protocol')
    expect(CLIENT_HEADER).toBe('x-msgr-client')
    expect(INCOMPATIBLE_STATUS).toBe(426)
    expect(INCOMPATIBLE_CODE).toBe('PROTOCOL_INCOMPATIBLE')
    expect(LEGACY_PROTOCOL_VERSION).toBe(1)
    expect([DEFAULT_COMPAT_MIN_PROTOCOL, DEFAULT_COMPAT_MAX_PROTOCOL]).toEqual([1, 1])
  })

  it('accepts every version inside [min, max], inclusive at both ends', () => {
    for (const v of ['2', '3', '4']) expect(decideCompatibility(v, undefined, RANGE)).toEqual({ kind: 'compatible', protocol: Number(v), legacy: false })
  })

  it('refuses a version below min (a downgrade) and above max', () => {
    expect(decideCompatibility('1', undefined, RANGE)).toEqual({ kind: 'incompatible', protocol: 1 })
    expect(decideCompatibility('0', undefined, RANGE)).toEqual({ kind: 'incompatible', protocol: 0 })
    expect(decideCompatibility('5', undefined, RANGE)).toEqual({ kind: 'incompatible', protocol: 5 })
    expect(decideCompatibility('9999', undefined, RANGE)).toEqual({ kind: 'incompatible', protocol: 9999 })
  })

  it('min == max serves exactly one version', () => {
    expect(decideCompatibility('1', undefined, ONE).kind).toBe('compatible')
    expect(decideCompatibility('0', undefined, ONE).kind).toBe('incompatible')
    expect(decideCompatibility('2', undefined, ONE).kind).toBe('incompatible')
  })

  it('takes an absent header as legacy protocol 1: served under the default policy, refused once the floor passes 1', () => {
    expect(decideCompatibility(undefined, undefined, ONE)).toEqual({ kind: 'compatible', protocol: 1, legacy: true })
    // Dropping the header is no way around a raised floor.
    expect(decideCompatibility(undefined, undefined, RANGE)).toEqual({ kind: 'incompatible', protocol: 1 })
  })

  it.each([
    ['empty', ''],
    ['a decimal point', '1.0'],
    ['a sign', '+1'],
    ['a negative', '-1'],
    ['a leading zero', '01'],
    ['five digits', '10000'],
    ['whitespace', ' 1'],
    ['hex', '0x1'],
    ['a range', '1-2'],
    ['a list (a repeated header node joined)', '1, 2'],
  ])('refuses x-msgr-protocol with %s as malformed', (_what, value) => {
    expect(decideCompatibility(value, undefined, ONE)).toEqual({ kind: 'malformed', header: 'x-msgr-protocol' })
  })

  it('refuses a repeated header delivered as an array as malformed', () => {
    expect(decideCompatibility(['1', '1'], undefined, ONE)).toEqual({ kind: 'malformed', header: 'x-msgr-protocol' })
    expect(decideCompatibility('1', ['a', 'b'], ONE)).toEqual({ kind: 'malformed', header: 'x-msgr-client' })
  })

  it('bounds x-msgr-client metadata, and it never changes the decision', () => {
    expect(decideCompatibility('1', 'msgr-desktop/1.0.0 macos/14.5', ONE).kind).toBe('compatible')
    expect(decideCompatibility('1', 'a'.repeat(MAX_CLIENT_METADATA_LENGTH), ONE).kind).toBe('compatible')
    for (const bad of ['a'.repeat(MAX_CLIENT_METADATA_LENGTH + 1), '', ' lead', 'trail ', 'two  spaces', 'tab\there', 'quote"', 'url://x?y=1']) {
      expect(decideCompatibility('1', bad, ONE), JSON.stringify(bad)).toEqual({ kind: 'malformed', header: 'x-msgr-client' })
    }
    // Metadata that claims a newer build cannot buy an incompatible protocol a pass.
    expect(decideCompatibility('0', 'msgr-desktop/99.0.0 protocol/1', ONE).kind).toBe('incompatible')
  })
})

describe('compatRefusal (the single refusal encoder)', () => {
  it('lets a compatible request through', () => {
    expect(compatRefusal({ kind: 'compatible', protocol: 1, legacy: true }, ONE, 'id')).toBeUndefined()
  })

  it('encodes 426 with the accepted range and the configured update URL only', () => {
    expect(compatRefusal({ kind: 'incompatible', protocol: 9 }, RANGE, 'rid')).toEqual({
      status: 426,
      body: {
        error: { code: 'PROTOCOL_INCOMPATIBLE', message: expect.any(String) as string, requestId: 'rid' },
        compat: { acceptedMin: 2, acceptedMax: 4, updateUrl: 'https://updates.msgr.example.test/desktop' },
      },
    })
    // updateUrl is present and null, never omitted, when no destination is configured.
    const none = compatRefusal({ kind: 'incompatible', protocol: 0 }, ONE, 'rid')
    expect(Object.keys(none?.body.compat ?? {})).toEqual(['acceptedMin', 'acceptedMax', 'updateUrl'])
    expect(none?.body.compat?.updateUrl).toBeNull()
  })

  it('names the malformed header without echoing its value', () => {
    const refusal = refusalFor({ 'x-msgr-protocol': 'evil-value-1' }, ONE, 'rid')
    expect(refusal).toEqual({ status: 400, body: { error: { code: 'VALIDATION_FAILED', message: 'x-msgr-protocol header is malformed', requestId: 'rid' } } })
    expect(JSON.stringify(refusal)).not.toContain('evil-value')
  })

  it('takes no update destination from the request: forged headers are ignored', () => {
    const refusal = refusalFor({ 'x-msgr-protocol': '0', 'x-msgr-update-url': 'https://evil.example/x', updateurl: 'https://evil.example/y' }, ONE, 'rid')
    expect(refusal?.body.compat?.updateUrl).toBeNull()
    expect(JSON.stringify(refusal)).not.toContain('evil.example')
  })
})

describe('retained vectors (src/compat/compat-vectors.json) against the encoder', () => {
  const vectors = loadCompatVectors()
  const policy: CompatConfig = vectors.policy

  it('names this contract, producer and both desktop consumers', () => {
    expect(vectors.contract).toBe('msgr-protocol-compatibility-v1')
    expect(vectors.producer).toBe('MSGR-1.11-SERVER')
    expect(vectors.consumers).toEqual(['MSGR-12.12-DESKTOP', 'MSGR-16.13-DESKTOP'])
  })

  it('every retained request gets exactly its retained outcome, byte for byte', () => {
    for (const [name, request] of Object.entries(vectors.requests)) {
      const refusal = refusalFor(request.headers, policy, 'rid-1')
      if (request.outcome === 'served') {
        expect(refusal, name).toBeUndefined()
        continue
      }
      const expected = vectors.responses[request.outcome]
      expect(refusal?.status, name).toBe(expected.status)
      expect(JSON.stringify(refusal?.body), name).toBe(JSON.stringify(expectedBody(expected, 'rid-1')))
    }
  })
})

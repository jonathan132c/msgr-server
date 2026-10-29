// MSGR-1.11-SERVER: the MSGR_COMPAT_* policy bounds parse fail-closed. Kept beside
// the policy (not in src/config.test.ts, already past the 500-line warning) and
// written against loadConfig only, so it was red before the keys existed: any
// unknown MSGR_* key failed boot.
import { describe, expect, it } from 'vitest'
import { ConfigError, KNOWN_MSGR_KEYS, MAX_COMPAT_PROTOCOL, configDigest, loadConfig } from '../config.js'
import { TEST_ENV } from '../testing/fixtures.js'

function errorOf(env: NodeJS.ProcessEnv): ConfigError {
  try {
    loadConfig({ ...TEST_ENV, ...env })
  } catch (err) {
    if (err instanceof ConfigError) return err
    throw err
  }
  throw new Error('expected loadConfig to throw a ConfigError')
}

describe('MSGR_COMPAT_* policy bounds', () => {
  it('knows all three keys', () => {
    for (const key of ['MSGR_COMPAT_MIN_PROTOCOL', 'MSGR_COMPAT_MAX_PROTOCOL', 'MSGR_COMPAT_UPDATE_URL']) expect(KNOWN_MSGR_KEYS).toContain(key)
  })

  it('defaults to protocols [1, 1] and no update URL when unset or empty', () => {
    expect(loadConfig(TEST_ENV).compat).toEqual({ minProtocol: 1, maxProtocol: 1, updateUrl: null })
    expect(loadConfig({ ...TEST_ENV, MSGR_COMPAT_MIN_PROTOCOL: '', MSGR_COMPAT_MAX_PROTOCOL: '', MSGR_COMPAT_UPDATE_URL: '' }).compat)
      .toEqual({ minProtocol: 1, maxProtocol: 1, updateUrl: null })
  })

  it('parses a configured range and https update URL', () => {
    expect(loadConfig({
      ...TEST_ENV,
      MSGR_COMPAT_MIN_PROTOCOL: '2',
      MSGR_COMPAT_MAX_PROTOCOL: '5',
      MSGR_COMPAT_UPDATE_URL: 'https://updates.msgr.example.test/desktop?channel=stable',
    }).compat).toEqual({ minProtocol: 2, maxProtocol: 5, updateUrl: 'https://updates.msgr.example.test/desktop?channel=stable' })
  })

  it.each([
    ['MSGR_COMPAT_MIN_PROTOCOL', { MSGR_COMPAT_MIN_PROTOCOL: '1.5' }],
    ['MSGR_COMPAT_MIN_PROTOCOL', { MSGR_COMPAT_MIN_PROTOCOL: '0' }],
    ['MSGR_COMPAT_MIN_PROTOCOL', { MSGR_COMPAT_MIN_PROTOCOL: '-1' }],
    ['MSGR_COMPAT_MAX_PROTOCOL', { MSGR_COMPAT_MAX_PROTOCOL: 'two' }],
    ['MSGR_COMPAT_MAX_PROTOCOL', { MSGR_COMPAT_MAX_PROTOCOL: String(MAX_COMPAT_PROTOCOL + 1) }],
    ['MSGR_COMPAT_MIN_PROTOCOL', { MSGR_COMPAT_MIN_PROTOCOL: '3', MSGR_COMPAT_MAX_PROTOCOL: '2' }],
    ['MSGR_COMPAT_MIN_PROTOCOL', { MSGR_COMPAT_MIN_PROTOCOL: '2' }],
  ])('fails boot naming %s for %o', (key, env) => {
    expect(errorOf(env).key).toBe(key)
  })

  it.each([
    ['plain http', 'http://updates.msgr.example.test/desktop'],
    ['not a URL', 'updates.msgr.example.test'],
    ['another scheme', 'msgr-update://desktop'],
    ['embedded credentials', 'https://user:pw@updates.msgr.example.test/desktop'],
    ['surrounding whitespace', ' https://updates.msgr.example.test/desktop'],
    // WHATWG parsing is lenient for special schemes; what is checked must be
    // byte-for-byte what is served, so a non-canonical spelling fails boot.
    ['missing its slashes', 'https:updates.msgr.example.test/desktop'],
    ['using a backslash', 'https://updates.msgr.example.test\\desktop'],
    ['using backslashes for the authority', 'https:\\\\updates.msgr.example.test/desktop'],
    ['missing the root path', 'https://updates.msgr.example.test'],
    ['an uppercase host', 'https://UPDATES.msgr.example.test/desktop'],
  ])('fails boot on an update URL that is %s, without echoing it', (_what, value) => {
    const err = errorOf({ MSGR_COMPAT_UPDATE_URL: value })
    expect(err.key).toBe('MSGR_COMPAT_UPDATE_URL')
    expect(err.message).not.toContain(value.trim())
  })

  it('feeds configDigest, so a changed range or update URL changes the digest', () => {
    const base = configDigest(loadConfig(TEST_ENV))
    expect(configDigest(loadConfig({ ...TEST_ENV, MSGR_COMPAT_MAX_PROTOCOL: '2' }))).not.toBe(base)
    expect(configDigest(loadConfig({ ...TEST_ENV, MSGR_COMPAT_UPDATE_URL: 'https://u.example.test/' }))).not.toBe(base)
  })
})

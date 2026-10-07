import { describe, expect, it } from 'vitest'
import { ConfigError, DEFAULT_BUNDLE_FETCH_PER_MIN, DEFAULT_USERNAME_LOOKUP_PER_MIN, SECRET_KEYS, configDigest, loadConfig, loadConfigOrReport } from './config.js'
import { buildSha } from './version.js'

// loadConfig takes env as an argument, so cases pass crafted objects instead of
// stubbing process.env — no module-level env read to reset.
const valid: NodeJS.ProcessEnv = {
  PORT: '9090',
  DATABASE_URL: 'postgres://user:secret@db:5432/msgr',
  PUBLIC_BASE_URL: 'https://msgr.example.test',
  VERIFICATION_SENDER: 'log',
  ARGON2_MEMORY_KIB: '65536',
  RATE_LIMIT_PER_MIN: '60',
  BUNDLE_FETCH_PER_MIN: '30',
  USERNAME_LOOKUP_PER_MIN: '20',
  NUMBER_HASH_PEPPER: 'test-pepper-not-a-real-secret',
}

function without(key: string): NodeJS.ProcessEnv {
  const env = { ...valid }
  delete env[key]
  return env
}

function errorOf(env: NodeJS.ProcessEnv): ConfigError {
  try {
    loadConfig(env)
  } catch (err) {
    if (err instanceof ConfigError) return err
    throw err
  }
  throw new Error('expected loadConfig to throw a ConfigError')
}

describe('loadConfig', () => {
  it('parses a valid env into the typed config', () => {
    expect(loadConfig(valid)).toEqual({
      port: 9090,
      databaseUrl: 'postgres://user:secret@db:5432/msgr',
      publicBaseUrl: 'https://msgr.example.test',
      verificationSender: 'log',
      argon2MemoryKib: 65536,
      rateLimitPerMin: 60,
      bundleFetchPerMin: 30,
      usernameLookupPerMin: 20,
      numberHashPepper: 'test-pepper-not-a-real-secret',
      metricsAllowCidrs: [],
      buildSha,
    })
  })

  it('defaults only PORT, to 8080', () => {
    expect(loadConfig(without('PORT')).port).toBe(8080)
  })

  it('defaults BUNDLE_FETCH_PER_MIN to 60 when unset or empty (ticket MSGR-1.5)', () => {
    expect(DEFAULT_BUNDLE_FETCH_PER_MIN).toBe(60)
    expect(loadConfig(without('BUNDLE_FETCH_PER_MIN')).bundleFetchPerMin).toBe(60)
    expect(loadConfig({ ...valid, BUNDLE_FETCH_PER_MIN: '' }).bundleFetchPerMin).toBe(60)
  })

  it('defaults USERNAME_LOOKUP_PER_MIN to 30 when unset or empty (ticket MSGR-2.1-SERVER)', () => {
    expect(DEFAULT_USERNAME_LOOKUP_PER_MIN).toBe(30)
    expect(loadConfig(without('USERNAME_LOOKUP_PER_MIN')).usernameLookupPerMin).toBe(30)
    expect(loadConfig({ ...valid, USERNAME_LOOKUP_PER_MIN: '' }).usernameLookupPerMin).toBe(30)
  })

  it('accepts the known MSGR_BUILD_SHA key', () => {
    expect(() => loadConfig({ ...valid, MSGR_BUILD_SHA: 'abc1234' })).not.toThrow()
  })

  it.each([
    'DATABASE_URL',
    'PUBLIC_BASE_URL',
    'VERIFICATION_SENDER',
    'ARGON2_MEMORY_KIB',
    'RATE_LIMIT_PER_MIN',
    'NUMBER_HASH_PEPPER',
  ])(
    'fails closed naming %s when it is missing — never a default',
    (key) => {
      const err = errorOf(without(key))
      expect(err.key).toBe(key)
      expect(err.message).toContain(key)
    },
  )

  it('treats an empty required key as missing', () => {
    expect(errorOf({ ...valid, DATABASE_URL: '' }).message).toContain('DATABASE_URL')
  })

  it('treats an empty NUMBER_HASH_PEPPER as missing', () => {
    expect(errorOf({ ...valid, NUMBER_HASH_PEPPER: '  ' }).key).toBe('NUMBER_HASH_PEPPER')
  })

  it('accepts the known MSGR_TEST_DATABASE_URL key (the DB test suites read it)', () => {
    expect(() => loadConfig({ ...valid, MSGR_TEST_DATABASE_URL: 'postgres://t@h/scratch' })).not.toThrow()
  })

  it('rejects an unknown MSGR_* key by name', () => {
    const err = errorOf({ ...valid, MSGR_UNKNOWN: '1' })
    expect(err.message).toContain('MSGR_UNKNOWN')
  })

  it.each([
    ['PORT', 'eighty'],
    ['PORT', '70000'],
    ['PUBLIC_BASE_URL', 'not a url'],
    ['PUBLIC_BASE_URL', 'ftp://msgr.example.test'],
    ['VERIFICATION_SENDER', 'sms'],
    ['ARGON2_MEMORY_KIB', '-1'],
    ['ARGON2_MEMORY_KIB', '64k'],
    ['RATE_LIMIT_PER_MIN', '0'],
    ['BUNDLE_FETCH_PER_MIN', '0'],
    ['BUNDLE_FETCH_PER_MIN', 'sixty'],
    ['USERNAME_LOOKUP_PER_MIN', '0'],
    ['USERNAME_LOOKUP_PER_MIN', 'thirty'],
    ['DATABASE_URL', 'mysql://u:p@h/db'],
  ])('rejects a malformed %s (%s) by name', (key, value) => {
    expect(errorOf({ ...valid, [key]: value }).message).toContain(key)
  })

  it('never echoes the secret DATABASE_URL value in its error', () => {
    const err = errorOf({ ...valid, DATABASE_URL: 'mysql://user:hunter2@h/db' })
    expect(err.message).not.toContain('hunter2')
  })
})

const twilioKeys: NodeJS.ProcessEnv = {
  VERIFICATION_SENDER: 'twilio',
  TWILIO_ACCOUNT_SID: 'AC00000000000000000000000000000000',
  TWILIO_AUTH_TOKEN: 'twilio-token-not-a-real-secret',
  TWILIO_FROM: '+15550109999',
}

describe('loadConfig: the twilio sender', () => {
  it('parses the TWILIO_* keys when VERIFICATION_SENDER=twilio', () => {
    expect(loadConfig({ ...valid, ...twilioKeys }).twilio).toEqual({
      accountSid: 'AC00000000000000000000000000000000',
      authToken: 'twilio-token-not-a-real-secret',
      from: '+15550109999',
    })
  })

  it.each(['TWILIO_ACCOUNT_SID', 'TWILIO_AUTH_TOKEN', 'TWILIO_FROM'])(
    'fails closed naming %s when VERIFICATION_SENDER=twilio and it is missing',
    (key) => {
      const env: NodeJS.ProcessEnv = { ...valid, ...twilioKeys }
      delete env[key]
      const err = errorOf(env)
      expect(err.key).toBe(key)
    },
  )

  it('refuses VERIFICATION_SENDER=twilio with no TWILIO_* keys at all', () => {
    expect(errorOf({ ...valid, VERIFICATION_SENDER: 'twilio' }).key).toMatch(/^TWILIO_/)
  })

  it('neither requires nor carries TWILIO_* keys for the log sender', () => {
    expect(loadConfig(valid).twilio).toBeUndefined()
    const { VERIFICATION_SENDER: _ignored, ...rest } = twilioKeys
    expect(loadConfig({ ...valid, ...rest }).twilio).toBeUndefined()
  })

  it('never echoes the TWILIO_AUTH_TOKEN value in an error', () => {
    const err = errorOf({ ...valid, ...twilioKeys, TWILIO_FROM: '' })
    expect(err.message).not.toContain('twilio-token-not-a-real-secret')
  })
})

describe('loadConfig: MSGR_METRICS_ALLOW_CIDRS (ticket MSGR-1.7)', () => {
  it('is the empty allow list when unset or empty, so /metrics stays closed', () => {
    expect(loadConfig(valid).metricsAllowCidrs).toEqual([])
    expect(loadConfig({ ...valid, MSGR_METRICS_ALLOW_CIDRS: '' }).metricsAllowCidrs).toEqual([])
    expect(loadConfig({ ...valid, MSGR_METRICS_ALLOW_CIDRS: '  ' }).metricsAllowCidrs).toEqual([])
  })

  it('parses a comma-separated IPv4 and IPv6 CIDR list, trimming spaces', () => {
    const config = loadConfig({ ...valid, MSGR_METRICS_ALLOW_CIDRS: '10.0.0.0/8, 192.168.1.7/32 ,fd00::/8' })
    expect(config.metricsAllowCidrs).toEqual(['10.0.0.0/8', '192.168.1.7/32', 'fd00::/8'])
  })

  it.each([
    ['a bare address with no prefix', '10.0.0.1'],
    ['an IPv4 prefix past 32', '10.0.0.0/33'],
    ['an IPv6 prefix past 128', 'fd00::/129'],
    ['a non-address', 'metrics.internal/24'],
    ['an empty entry', '10.0.0.0/8,'],
    ['a non-numeric prefix', '10.0.0.0/x'],
  ])('fails boot naming the key on %s', (_what, raw) => {
    const err = errorOf({ ...valid, MSGR_METRICS_ALLOW_CIDRS: raw })
    expect(err.key).toBe('MSGR_METRICS_ALLOW_CIDRS')
    expect(err.message).toContain('MSGR_METRICS_ALLOW_CIDRS')
  })

  it('feeds configDigest (non-secret), so a changed allow list changes the digest', () => {
    const open = loadConfig({ ...valid, MSGR_METRICS_ALLOW_CIDRS: '10.0.0.0/8' })
    expect(configDigest(open)).not.toBe(configDigest(loadConfig(valid)))
    expect(SECRET_KEYS).not.toContain('MSGR_METRICS_ALLOW_CIDRS')
  })
})

describe('loadConfigOrReport', () => {
  it('writes the offending key to stderr and returns undefined on a bad config', () => {
    const lines: string[] = []
    expect(loadConfigOrReport(without('DATABASE_URL'), (line) => lines.push(line))).toBeUndefined()
    expect(lines.join('')).toContain('DATABASE_URL')
  })

  it('returns the config and writes nothing on a valid env', () => {
    const lines: string[] = []
    expect(loadConfigOrReport(valid, (line) => lines.push(line))?.port).toBe(9090)
    expect(lines).toEqual([])
  })
})

describe('configDigest', () => {
  it('is a stable non-empty SHA-256 hex string', () => {
    const digest = configDigest(loadConfig(valid))
    expect(digest).toMatch(/^[0-9a-f]{64}$/)
    expect(configDigest(loadConfig(valid))).toBe(digest)
  })

  it('excludes the secret DATABASE_URL', () => {
    const other = { ...valid, DATABASE_URL: 'postgres://other:creds@elsewhere/msgr' }
    expect(configDigest(loadConfig(other))).toBe(configDigest(loadConfig(valid)))
  })

  it('excludes the secret NUMBER_HASH_PEPPER', () => {
    const other = { ...valid, NUMBER_HASH_PEPPER: 'a-different-pepper' }
    expect(configDigest(loadConfig(other))).toBe(configDigest(loadConfig(valid)))
  })

  it('lists NUMBER_HASH_PEPPER and TWILIO_AUTH_TOKEN among the SECRET_KEYS', () => {
    expect(SECRET_KEYS).toEqual(['DATABASE_URL', 'NUMBER_HASH_PEPPER', 'TWILIO_AUTH_TOKEN'])
  })

  it('excludes the secret TWILIO_AUTH_TOKEN', () => {
    const twilio = { ...valid, ...twilioKeys }
    const other = { ...twilio, TWILIO_AUTH_TOKEN: 'a-different-token' }
    expect(configDigest(loadConfig(other))).toBe(configDigest(loadConfig(twilio)))
  })

  it('changes when a non-secret key changes', () => {
    const other = { ...valid, RATE_LIMIT_PER_MIN: '61' }
    expect(configDigest(loadConfig(other))).not.toBe(configDigest(loadConfig(valid)))
  })

  it('covers BUNDLE_FETCH_PER_MIN (a non-secret tuning key)', () => {
    const other = { ...valid, BUNDLE_FETCH_PER_MIN: '31' }
    expect(configDigest(loadConfig(other))).not.toBe(configDigest(loadConfig(valid)))
  })

  it('covers USERNAME_LOOKUP_PER_MIN (a non-secret tuning key)', () => {
    const other = { ...valid, USERNAME_LOOKUP_PER_MIN: '31' }
    expect(configDigest(loadConfig(other))).not.toBe(configDigest(loadConfig(valid)))
  })
})

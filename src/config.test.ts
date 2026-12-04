import { generateKeyPairSync } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import {
  ConfigError,
  DEFAULT_BUNDLE_FETCH_PER_MIN,
  DEFAULT_DISCOVERY_HASHES_PER_DAY,
  DEFAULT_DISCOVERY_LOOKUPS_PER_MIN,
  DEFAULT_USERNAME_LINK_RESOLVE_PER_MIN,
  DEFAULT_USERNAME_LOOKUP_PER_MIN,
  SECRET_KEYS,
  TURN_CREDENTIAL_TTL_SECONDS,
  configDigest,
  loadConfig,
  loadConfigOrReport,
} from './config.js'
import { buildSha } from './version.js'
import { TEST_TURN_SECRET, apnsTestEnv, fcmTestEnv, testPushKeys, testTurnEnv } from './testing/fixtures.js'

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
  USERNAME_LINK_RESOLVE_PER_MIN: '25',
  DISCOVERY_LOOKUPS_PER_MIN: '3',
  DISCOVERY_HASHES_PER_DAY: '5000',
  NUMBER_HASH_PEPPER: 'test-pepper-not-a-real-secret',
  MSGR_DESTINATION_SEAL_SECRET: 'test-seal-secret-not-a-real-secret',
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
      usernameLinkResolvePerMin: 25,
      discoveryLookupsPerMin: 3,
      discoveryHashesPerDay: 5000,
      numberHashPepper: 'test-pepper-not-a-real-secret',
      destinationSealSecret: 'test-seal-secret-not-a-real-secret',
      metricsAllowCidrs: [],
      compat: { minProtocol: 1, maxProtocol: 1, updateUrl: null },
      mediaHdDefault: false,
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

  it('defaults USERNAME_LINK_RESOLVE_PER_MIN to 30 when unset or empty (ticket MSGR-2.4-SERVER)', () => {
    expect(DEFAULT_USERNAME_LINK_RESOLVE_PER_MIN).toBe(30)
    expect(loadConfig(without('USERNAME_LINK_RESOLVE_PER_MIN')).usernameLinkResolvePerMin).toBe(30)
    expect(loadConfig({ ...valid, USERNAME_LINK_RESOLVE_PER_MIN: '' }).usernameLinkResolvePerMin).toBe(30)
  })

  it('defaults DISCOVERY_LOOKUPS_PER_MIN to 2 and DISCOVERY_HASHES_PER_DAY to 20,000 when unset or empty (ticket MSGR-2.3-SERVER)', () => {
    expect(DEFAULT_DISCOVERY_LOOKUPS_PER_MIN).toBe(2)
    expect(DEFAULT_DISCOVERY_HASHES_PER_DAY).toBe(20_000)
    const unset = without('DISCOVERY_LOOKUPS_PER_MIN')
    delete unset['DISCOVERY_HASHES_PER_DAY']
    expect(loadConfig(unset).discoveryLookupsPerMin).toBe(2)
    expect(loadConfig(unset).discoveryHashesPerDay).toBe(20_000)
    const empty = loadConfig({ ...valid, DISCOVERY_LOOKUPS_PER_MIN: '', DISCOVERY_HASHES_PER_DAY: '' })
    expect(empty.discoveryLookupsPerMin).toBe(2)
    expect(empty.discoveryHashesPerDay).toBe(20_000)
  })

  it('fails closed when MSGR_DESTINATION_SEAL_SECRET equals the servable NUMBER_HASH_PEPPER, echoing neither', () => {
    const err = errorOf({ ...valid, MSGR_DESTINATION_SEAL_SECRET: 'test-pepper-not-a-real-secret' })
    expect(err.key).toBe('MSGR_DESTINATION_SEAL_SECRET')
    expect(err.message).toContain('NUMBER_HASH_PEPPER')
    expect(err.message).not.toContain('test-pepper-not-a-real-secret')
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
    'MSGR_DESTINATION_SEAL_SECRET',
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
    ['USERNAME_LINK_RESOLVE_PER_MIN', '0'],
    ['USERNAME_LINK_RESOLVE_PER_MIN', 'thirty'],
    ['DISCOVERY_LOOKUPS_PER_MIN', '0'],
    ['DISCOVERY_LOOKUPS_PER_MIN', 'two'],
    ['DISCOVERY_HASHES_PER_DAY', '-5'],
    ['DISCOVERY_HASHES_PER_DAY', '20k'],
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

describe('loadConfig: push providers (MSGR-1.8)', () => {
  it('boots with no push provider configured at all', () => {
    const config = loadConfig(valid)
    expect(config.apns).toBeUndefined()
    expect(config.fcm).toBeUndefined()
    expect('apns' in config).toBe(false)
  })

  it('parses a complete APNS_* block', () => {
    expect(loadConfig({ ...valid, ...apnsTestEnv() }).apns).toEqual({
      keyId: 'ABC123DEFG',
      teamId: 'TEAM123456',
      keyP8: testPushKeys().apnsP8,
      topic: 'app.msgr.ios',
      env: 'sandbox',
    })
  })

  it('accepts a one-line .p8 with literal \\n escapes', () => {
    const oneLine = testPushKeys().apnsP8.replace(/\n/g, '\\n')
    expect(loadConfig({ ...valid, ...apnsTestEnv(), APNS_KEY_P8: oneLine }).apns?.keyP8).toBe(testPushKeys().apnsP8)
  })

  it('refuses APNS_TOPIC without APNS_KEY_P8, naming APNS_KEY_P8 (AC5)', () => {
    const err = errorOf({ ...valid, APNS_TOPIC: 'app.msgr.ios' })
    expect(err.message).toContain('APNS_KEY_P8')
    const almost = { ...valid, ...apnsTestEnv() }
    delete almost['APNS_KEY_P8']
    expect(errorOf(almost).key).toBe('APNS_KEY_P8')
    expect(errorOf({ ...valid, ...apnsTestEnv(), APNS_KEY_P8: '  ' }).key).toBe('APNS_KEY_P8')
  })

  it('names every missing APNS_* key when only some are set', () => {
    expect(errorOf({ ...valid, APNS_TOPIC: 'app.msgr.ios' }).key).toBe('APNS_KEY_ID, APNS_TEAM_ID, APNS_KEY_P8, APNS_ENV')
  })

  it('restricts APNS_ENV to sandbox or production', () => {
    expect(loadConfig({ ...valid, ...apnsTestEnv(), APNS_ENV: 'production' }).apns?.env).toBe('production')
    expect(errorOf({ ...valid, ...apnsTestEnv(), APNS_ENV: 'prod' }).key).toBe('APNS_ENV')
  })

  it('refuses an APNS_KEY_P8 that is not an EC private key, without echoing it', () => {
    const notAKey = 'not-a-pem-secret-value'
    const err = errorOf({ ...valid, ...apnsTestEnv(), APNS_KEY_P8: notAKey })
    expect(err.key).toBe('APNS_KEY_P8')
    expect(err.message).not.toContain(notAKey)
    expect(errorOf({ ...valid, ...apnsTestEnv(), APNS_KEY_P8: testPushKeys().fcmPrivateKey }).message).toContain('EC')
  })

  it('parses FCM_SERVICE_ACCOUNT_JSON into the fields the v1 sender needs', () => {
    expect(loadConfig({ ...valid, ...fcmTestEnv() }).fcm).toEqual({
      projectId: 'msgr-test',
      clientEmail: 'push@msgr-test.iam.gserviceaccount.com',
      privateKey: testPushKeys().fcmPrivateKey,
      tokenUri: 'https://oauth2.example.test/token',
    })
  })

  it('refuses malformed or incomplete FCM_SERVICE_ACCOUNT_JSON without echoing it', () => {
    const secret = '{"private_key": "very-secret-material'
    const err = errorOf({ ...valid, FCM_SERVICE_ACCOUNT_JSON: secret })
    expect(err.key).toBe('FCM_SERVICE_ACCOUNT_JSON')
    expect(err.message).not.toContain('very-secret-material')
    expect(errorOf({ ...valid, FCM_SERVICE_ACCOUNT_JSON: '[]' }).key).toBe('FCM_SERVICE_ACCOUNT_JSON')
    expect(errorOf({ ...valid, FCM_SERVICE_ACCOUNT_JSON: JSON.stringify({ project_id: 'p' }) }).message).toContain('client_email')
    const ecKey = JSON.stringify({ project_id: 'p', client_email: 'e', private_key: testPushKeys().apnsP8 })
    expect(errorOf({ ...valid, FCM_SERVICE_ACCOUNT_JSON: ecKey }).message).toContain('RSA')
  })
})

const objectStoreEnv: NodeJS.ProcessEnv = {
  OBJECT_STORE_ENDPOINT: 'https://s3.example.test',
  OBJECT_STORE_REGION: 'eu-west-1',
  OBJECT_STORE_BUCKET: 'msgr-avatars',
  OBJECT_STORE_ACCESS_KEY_ID: 'AKIDEXAMPLE',
  OBJECT_STORE_SECRET_ACCESS_KEY: 'object-store-secret-not-real',
}

describe('loadConfig: object store (MSGR-2.2-SERVER)', () => {
  it('boots without an object store: the key is absent, not undefined', () => {
    const config = loadConfig(valid)
    expect('objectStore' in config).toBe(false)
  })

  it('parses a complete OBJECT_STORE_* block', () => {
    expect(loadConfig({ ...valid, ...objectStoreEnv }).objectStore).toEqual({
      endpoint: 'https://s3.example.test',
      region: 'eu-west-1',
      bucket: 'msgr-avatars',
      accessKeyId: 'AKIDEXAMPLE',
      secretAccessKey: 'object-store-secret-not-real',
    })
  })

  it('names every missing OBJECT_STORE_* key when only some are set', () => {
    expect(errorOf({ ...valid, OBJECT_STORE_BUCKET: 'msgr-avatars' }).key).toBe(
      'OBJECT_STORE_ENDPOINT, OBJECT_STORE_REGION, OBJECT_STORE_ACCESS_KEY_ID, OBJECT_STORE_SECRET_ACCESS_KEY',
    )
  })

  it('refuses a partial block without echoing the secret it was given', () => {
    const err = errorOf({ ...valid, OBJECT_STORE_SECRET_ACCESS_KEY: 'very-secret-material' })
    expect(err.message).toContain('OBJECT_STORE_ENDPOINT')
    expect(err.message).not.toContain('very-secret-material')
  })

  it.each([
    ['OBJECT_STORE_ENDPOINT', 'not a url'],
    ['OBJECT_STORE_ENDPOINT', 'ftp://s3.example.test'],
    ['OBJECT_STORE_ENDPOINT', 'https://s3.example.test/?x=1'],
    ['OBJECT_STORE_BUCKET', 'Has/Slash'],
    ['OBJECT_STORE_BUCKET', 'ab'],
  ])('refuses a malformed %s (%s)', (key, value) => {
    expect(errorOf({ ...valid, ...objectStoreEnv, [key]: value }).key).toBe(key)
  })
})

describe('loadConfig: TURN relay (MSGR-8.1-SERVER)', () => {
  it('boots without TURN: the key is absent, not undefined', () => {
    expect('turn' in loadConfig(valid)).toBe(false)
  })

  it('parses TURN_SECRET and a comma-separated TURN_URIS list, trimming spaces', () => {
    const config = loadConfig({ ...valid, TURN_SECRET: TEST_TURN_SECRET, TURN_URIS: ' turn:t.example.test:3478?transport=udp , turns:t.example.test:5349?transport=tcp' })
    expect(config.turn).toEqual({
      secret: TEST_TURN_SECRET,
      uris: ['turn:t.example.test:3478?transport=udp', 'turns:t.example.test:5349?transport=tcp'],
    })
    expect(TURN_CREDENTIAL_TTL_SECONDS).toBe(3600)
  })

  it('names the missing key when only one TURN_* key is set, never echoing the secret', () => {
    const err = errorOf({ ...valid, TURN_SECRET: TEST_TURN_SECRET })
    expect(err.key).toBe('TURN_URIS')
    expect(err.message).not.toContain(TEST_TURN_SECRET)
    expect(errorOf({ ...valid, TURN_URIS: testTurnEnv()['TURN_URIS'] }).key).toBe('TURN_SECRET')
  })

  it('refuses a TURN_SECRET shorter than 32 characters without echoing it', () => {
    const err = errorOf({ ...valid, ...testTurnEnv(), TURN_SECRET: 'short-turn-secret' })
    expect(err.key).toBe('TURN_SECRET')
    expect(err.message).not.toContain('short-turn-secret')
  })

  it.each([
    ['no TLS URI', 'turn:t.example.test:3478?transport=udp,turn:t.example.test:3478?transport=tcp'],
    ['no plain URI', 'turns:t.example.test:5349'],
    ['a stun: URI', 'stun:t.example.test,turn:t.example.test,turns:t.example.test'],
    ['an http URL', 'https://t.example.test,turns:t.example.test'],
    ['an unknown transport', 'turn:t.example.test?transport=sctp,turns:t.example.test'],
    ['a port out of range', 'turn:t.example.test:70000,turns:t.example.test'],
    ['credentials in the URI', 'turn:user@t.example.test,turns:t.example.test'],
    ['an empty entry', 'turn:t.example.test,,turns:t.example.test'],
  ])('refuses TURN_URIS with %s', (_what, uris) => {
    expect(errorOf({ ...valid, ...testTurnEnv(), TURN_URIS: uris }).key).toBe('TURN_URIS')
  })
})

describe('loadConfig: MSGR_MEDIA_HD_DEFAULT (MSGR-31.1-SERVER)', () => {
  it('is false when unset or blank, and parses true and false', () => {
    expect(loadConfig(valid).mediaHdDefault).toBe(false)
    expect(loadConfig({ ...valid, MSGR_MEDIA_HD_DEFAULT: '' }).mediaHdDefault).toBe(false)
    expect(loadConfig({ ...valid, MSGR_MEDIA_HD_DEFAULT: ' ' }).mediaHdDefault).toBe(false)
    expect(loadConfig({ ...valid, MSGR_MEDIA_HD_DEFAULT: 'true' }).mediaHdDefault).toBe(true)
    expect(loadConfig({ ...valid, MSGR_MEDIA_HD_DEFAULT: 'false' }).mediaHdDefault).toBe(false)
  })

  it.each(['yes', 'TRUE', '1', 'on'])('fails boot on %s, naming the key', (value) => {
    const err = errorOf({ ...valid, MSGR_MEDIA_HD_DEFAULT: value })
    expect(err.key).toBe('MSGR_MEDIA_HD_DEFAULT')
    // The unknown-key guard also names the key; the message pins the boolean parse.
    expect(err.message).toBe('invalid config: MSGR_MEDIA_HD_DEFAULT must be true or false')
  })

  it('feeds configDigest (non-secret), so flipping it changes the digest', () => {
    const on = loadConfig({ ...valid, MSGR_MEDIA_HD_DEFAULT: 'true' })
    expect(configDigest(on)).not.toBe(configDigest(loadConfig(valid)))
    expect(configDigest(loadConfig({ ...valid, MSGR_MEDIA_HD_DEFAULT: 'false' }))).toBe(configDigest(loadConfig(valid)))
  })
})

describe('loadConfigOrReport', () => {
  it('reports APNS_KEY_P8 on stderr when APNS_TOPIC is set without it, so boot exits non-zero (AC5)', () => {
    const lines: string[] = []
    expect(loadConfigOrReport({ ...valid, APNS_TOPIC: 'app.msgr.ios' }, (line) => lines.push(line))).toBeUndefined()
    expect(lines.join('')).toContain('APNS_KEY_P8')
  })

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

  it('excludes the secret MSGR_DESTINATION_SEAL_SECRET', () => {
    const other = { ...valid, MSGR_DESTINATION_SEAL_SECRET: 'a-different-seal-secret' }
    expect(configDigest(loadConfig(other))).toBe(configDigest(loadConfig(valid)))
  })

  it('lists NUMBER_HASH_PEPPER, the seal secret, TWILIO_AUTH_TOKEN and the two push credentials among the SECRET_KEYS', () => {
    expect(SECRET_KEYS).toEqual([
      'DATABASE_URL',
      'NUMBER_HASH_PEPPER',
      'MSGR_DESTINATION_SEAL_SECRET',
      'TWILIO_AUTH_TOKEN',
      'APNS_KEY_P8',
      'FCM_SERVICE_ACCOUNT_JSON',
      'OBJECT_STORE_SECRET_ACCESS_KEY',
      'TURN_SECRET',
    ])
  })

  it('excludes the secret TURN_SECRET but covers TURN_URIS, and only when TURN is configured (MSGR-8.1)', () => {
    const turn = { ...valid, ...testTurnEnv() }
    expect(configDigest(loadConfig({ ...turn, TURN_SECRET: 'b'.repeat(40) }))).toBe(configDigest(loadConfig(turn)))
    expect(configDigest(loadConfig({ ...turn, TURN_URIS: 'turn:a.example.test,turns:a.example.test:5349' }))).not.toBe(configDigest(loadConfig(turn)))
    expect(configDigest(loadConfig(turn))).not.toBe(configDigest(loadConfig(valid)))
  })

  it('excludes the secret OBJECT_STORE_SECRET_ACCESS_KEY but covers the rest of the block', () => {
    const store = { ...valid, ...objectStoreEnv }
    expect(configDigest(loadConfig({ ...store, OBJECT_STORE_SECRET_ACCESS_KEY: 'a-different-secret' }))).toBe(configDigest(loadConfig(store)))
    expect(configDigest(loadConfig({ ...store, OBJECT_STORE_BUCKET: 'other-bucket' }))).not.toBe(configDigest(loadConfig(store)))
    expect(configDigest(loadConfig(store))).not.toBe(configDigest(loadConfig(valid)))
  })

  it('excludes the secret push credentials APNS_KEY_P8 and FCM_SERVICE_ACCOUNT_JSON', () => {
    const push = { ...valid, ...apnsTestEnv(), ...fcmTestEnv() }
    const otherKey = generateKeyPairSync('ec', { namedCurve: 'prime256v1' }).privateKey.export({ type: 'pkcs8', format: 'pem' }).toString()
    const otherAccount = JSON.parse(fcmTestEnv()['FCM_SERVICE_ACCOUNT_JSON'] ?? '') as Record<string, string>
    const other = {
      ...push,
      APNS_KEY_P8: otherKey,
      FCM_SERVICE_ACCOUNT_JSON: JSON.stringify({ ...otherAccount, client_email: 'other@msgr-test.iam.gserviceaccount.com' }),
    }
    expect(configDigest(loadConfig(other))).toBe(configDigest(loadConfig(push)))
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

  it.each([
    ['USERNAME_LINK_RESOLVE_PER_MIN', '31'],
    ['DISCOVERY_LOOKUPS_PER_MIN', '4'],
    ['DISCOVERY_HASHES_PER_DAY', '5001'],
  ])('covers %s (a non-secret tuning key)', (key, value) => {
    const other = { ...valid, [key]: value }
    expect(configDigest(loadConfig(other))).not.toBe(configDigest(loadConfig(valid)))
  })
})

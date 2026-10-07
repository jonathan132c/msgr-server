import { createHash } from 'node:crypto'
import { isIP } from 'node:net'
import { buildSha } from './version.js'

/** The verification senders a deployment may select via VERIFICATION_SENDER. */
export const VERIFICATION_SENDERS = ['log', 'twilio'] as const

/** A verification sender name. */
export type VerificationSender = (typeof VERIFICATION_SENDERS)[number]

/** Twilio Messages API credentials; present only when VERIFICATION_SENDER=twilio. */
export interface TwilioConfig {
  /** TWILIO_ACCOUNT_SID: the account the Messages API call is billed to (also the Basic-auth user). */
  readonly accountSid: string
  /** TWILIO_AUTH_TOKEN: Basic-auth password for the Messages API. SECRET — never logged or digested. */
  readonly authToken: string
  /** TWILIO_FROM: the sending number or messaging service the SMS comes from. */
  readonly from: string
}

/** The typed configuration contract, parsed once at boot. */
export interface Config {
  /** PORT: listen port; 8080 when unset (the only defaulted key). */
  readonly port: number
  /** DATABASE_URL: Postgres connection string. SECRET — never logged or digested. */
  readonly databaseUrl: string
  /** PUBLIC_BASE_URL: the externally visible origin behind the TLS proxy. */
  readonly publicBaseUrl: string
  /** VERIFICATION_SENDER: which sender delivers registration codes. */
  readonly verificationSender: VerificationSender
  /** ARGON2_MEMORY_KIB: Argon2id memory cost in KiB. */
  readonly argon2MemoryKib: number
  /** RATE_LIMIT_PER_MIN: per-client request budget per minute. */
  readonly rateLimitPerMin: number
  /** BUNDLE_FETCH_PER_MIN: per-caller prekey-bundle fetch budget per minute; DEFAULT_BUNDLE_FETCH_PER_MIN when unset. */
  readonly bundleFetchPerMin: number
  /** USERNAME_LOOKUP_PER_MIN: per-caller username-hash lookup budget per minute; DEFAULT_USERNAME_LOOKUP_PER_MIN when unset. */
  readonly usernameLookupPerMin: number
  /** NUMBER_HASH_PEPPER: HMAC-SHA256 key for accounts.number_hash. SECRET — never logged or digested. */
  readonly numberHashPepper: string
  /**
   * MSGR_METRICS_ALLOW_CIDRS: the networks GET /metrics answers (ticket MSGR-1.7),
   * normalised `address/prefix` strings. Empty when unset: /metrics then refuses
   * every caller (closed by default).
   */
  readonly metricsAllowCidrs: readonly string[]
  /** TWILIO_*: required when verificationSender is 'twilio', absent (and ignored) otherwise. */
  readonly twilio?: TwilioConfig
  /** MSGR_BUILD_SHA: reused from src/version.ts so the two can never disagree. */
  readonly buildSha: string
}

/** BUNDLE_FETCH_PER_MIN when unset (ticket MSGR-1.5: "configurable, default 60/min"). */
export const DEFAULT_BUNDLE_FETCH_PER_MIN = 60

/** USERNAME_LOOKUP_PER_MIN when unset (ticket MSGR-2.1-SERVER: "rate-limited at 30/min per caller"). */
export const DEFAULT_USERNAME_LOOKUP_PER_MIN = 30

/** Every MSGR_* env key the server knows; any other MSGR_* key is a typo or a stale deploy and fails boot. */
export const KNOWN_MSGR_KEYS: readonly string[] = ['MSGR_BUILD_SHA', 'MSGR_METRICS_ALLOW_CIDRS', 'MSGR_TEST_DATABASE_URL']

/** Config keys whose values are secret: excluded from configDigest and never echoed in an error. */
export const SECRET_KEYS: readonly string[] = ['DATABASE_URL', 'NUMBER_HASH_PEPPER', 'TWILIO_AUTH_TOKEN']

/** Thrown for any missing, malformed or unknown config key; the message always names the key. */
export class ConfigError extends Error {
  readonly key: string

  constructor(key: string, problem: string) {
    super(`invalid config: ${key} ${problem}`)
    this.name = 'ConfigError'
    this.key = key
  }
}

// Empty counts as missing: an `export DATABASE_URL=` in a deploy script must not boot.
function required(env: NodeJS.ProcessEnv, key: string): string {
  const value = env[key]
  if (value === undefined || value.trim() === '') {
    throw new ConfigError(key, 'is required but missing or empty')
  }
  return value
}

function positiveInt(key: string, raw: string): number {
  if (!/^[0-9]+$/.test(raw)) throw new ConfigError(key, 'must be a positive integer')
  const value = Number(raw)
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new ConfigError(key, 'must be a positive integer')
  }
  return value
}

function httpUrl(key: string, raw: string): string {
  let url: URL
  try {
    url = new URL(raw)
  } catch {
    throw new ConfigError(key, 'must be an absolute http(s) URL')
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new ConfigError(key, 'must be an absolute http(s) URL')
  }
  return raw
}

function postgresUrl(key: string, raw: string): string {
  // The message deliberately never echoes the value: it carries credentials.
  let protocol: string
  try {
    protocol = new URL(raw).protocol
  } catch {
    throw new ConfigError(key, 'must be a postgres:// URL')
  }
  if (protocol !== 'postgres:' && protocol !== 'postgresql:') {
    throw new ConfigError(key, 'must be a postgres:// URL')
  }
  return raw
}

function sender(key: string, raw: string): VerificationSender {
  const match = VERIFICATION_SENDERS.find((name) => name === raw)
  if (match === undefined) {
    throw new ConfigError(key, `must be one of ${VERIFICATION_SENDERS.join(', ')}`)
  }
  return match
}

/**
 * A comma-separated CIDR list (`10.0.0.0/8, fd00::/8`). Every entry must be an
 * IPv4 or IPv6 address with an explicit in-range prefix: a typo must fail boot,
 * never silently widen or drop an allow rule. Unset or empty is the empty list.
 */
function cidrList(key: string, raw: string | undefined): readonly string[] {
  if (raw === undefined || raw.trim() === '') return []
  return raw.split(',').map((entry) => {
    const trimmed = entry.trim()
    const slash = trimmed.indexOf('/')
    const address = slash < 0 ? '' : trimmed.slice(0, slash)
    const prefix = slash < 0 ? '' : trimmed.slice(slash + 1)
    const family = isIP(address)
    const max = family === 4 ? 32 : 128
    if (family === 0 || !/^[0-9]{1,3}$/.test(prefix) || Number(prefix) > max) {
      throw new ConfigError(key, 'must be a comma-separated list of address/prefix CIDRs')
    }
    return `${address}/${Number(prefix)}`
  })
}

function twilioConfig(env: NodeJS.ProcessEnv): TwilioConfig {
  return {
    accountSid: required(env, 'TWILIO_ACCOUNT_SID'),
    // Secret: required() never echoes a value, and configDigest never reads this field.
    authToken: required(env, 'TWILIO_AUTH_TOKEN'),
    from: required(env, 'TWILIO_FROM'),
  }
}

/**
 * Parse the whole config from an env object, failing closed: the first missing,
 * malformed or unknown key throws a ConfigError naming it. No required key is
 * ever defaulted; only three tuning keys fall back when UNSET: PORT (8080),
 * BUNDLE_FETCH_PER_MIN (60) and USERNAME_LOOKUP_PER_MIN (30), each its
 * ticket's stated default. A malformed value for any of them still fails boot.
 * The optional MSGR_METRICS_ALLOW_CIDRS is the empty allow list when unset,
 * which keeps /metrics closed.
 */
export function loadConfig(env: NodeJS.ProcessEnv): Config {
  // Unknown MSGR_* keys first, so a typo'd key is reported even when other keys are fine.
  const unknown = Object.keys(env)
    .filter((key) => key.startsWith('MSGR_') && !KNOWN_MSGR_KEYS.includes(key))
    .sort()
  if (unknown.length > 0) {
    throw new ConfigError(unknown.join(', '), 'is not a known MSGR_* config key')
  }

  const rawPort = env['PORT']
  const port = rawPort === undefined || rawPort === '' ? 8080 : positiveInt('PORT', rawPort)
  if (port > 65535) throw new ConfigError('PORT', 'must be at most 65535')

  const rawBundle = env['BUNDLE_FETCH_PER_MIN']
  const bundleFetchPerMin = rawBundle === undefined || rawBundle === ''
    ? DEFAULT_BUNDLE_FETCH_PER_MIN
    : positiveInt('BUNDLE_FETCH_PER_MIN', rawBundle)

  const rawLookup = env['USERNAME_LOOKUP_PER_MIN']
  const usernameLookupPerMin = rawLookup === undefined || rawLookup === ''
    ? DEFAULT_USERNAME_LOOKUP_PER_MIN
    : positiveInt('USERNAME_LOOKUP_PER_MIN', rawLookup)

  const verificationSender = sender('VERIFICATION_SENDER', required(env, 'VERIFICATION_SENDER'))

  return {
    port,
    databaseUrl: postgresUrl('DATABASE_URL', required(env, 'DATABASE_URL')),
    publicBaseUrl: httpUrl('PUBLIC_BASE_URL', required(env, 'PUBLIC_BASE_URL')),
    verificationSender,
    argon2MemoryKib: positiveInt('ARGON2_MEMORY_KIB', required(env, 'ARGON2_MEMORY_KIB')),
    rateLimitPerMin: positiveInt('RATE_LIMIT_PER_MIN', required(env, 'RATE_LIMIT_PER_MIN')),
    bundleFetchPerMin,
    usernameLookupPerMin,
    // Secret: required() never echoes a value, and configDigest never reads this field.
    numberHashPepper: required(env, 'NUMBER_HASH_PEPPER'),
    metricsAllowCidrs: cidrList('MSGR_METRICS_ALLOW_CIDRS', env['MSGR_METRICS_ALLOW_CIDRS']),
    // Fail closed only for the sender that needs them: a 'log' deploy must not be
    // forced to carry Twilio credentials, and a 'twilio' deploy must not boot without them.
    ...(verificationSender === 'twilio' ? { twilio: twilioConfig(env) } : {}),
    buildSha,
  }
}

/**
 * Boot-time wrapper: parse the config, or write the ConfigError (which names
 * the offending key) to stderr and return undefined so the caller never builds
 * or listens. Non-ConfigError failures are rethrown — they are bugs, not config.
 */
export function loadConfigOrReport(
  env: NodeJS.ProcessEnv,
  writeErr: (line: string) => void,
): Config | undefined {
  try {
    return loadConfig(env)
  } catch (err) {
    if (!(err instanceof ConfigError)) throw err
    writeErr(`${err.message}\n`)
    return undefined
  }
}

/**
 * SHA-256 (hex) over a canonical JSON of the NON-secret config keys. Served by
 * the unauthenticated GET /healthz, so no SECRET_KEYS entry (DATABASE_URL,
 * NUMBER_HASH_PEPPER) may ever feed it.
 */
export function configDigest(config: Config): string {
  const publicView = {
    ARGON2_MEMORY_KIB: config.argon2MemoryKib,
    BUNDLE_FETCH_PER_MIN: config.bundleFetchPerMin,
    MSGR_BUILD_SHA: config.buildSha,
    MSGR_METRICS_ALLOW_CIDRS: config.metricsAllowCidrs,
    PORT: config.port,
    PUBLIC_BASE_URL: config.publicBaseUrl,
    RATE_LIMIT_PER_MIN: config.rateLimitPerMin,
    USERNAME_LOOKUP_PER_MIN: config.usernameLookupPerMin,
    VERIFICATION_SENDER: config.verificationSender,
  }
  return createHash('sha256').update(JSON.stringify(publicView)).digest('hex')
}

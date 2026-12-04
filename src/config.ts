import { createHash, createPrivateKey } from 'node:crypto'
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

/** The APNs environments APNS_ENV may name: Apple's development and production gateways. */
export const APNS_ENVS = ['sandbox', 'production'] as const

/** An APNs gateway environment. */
export type ApnsEnv = (typeof APNS_ENVS)[number]

/** The APNS_* keys: any one set makes all of them required (MSGR-1.8 push wake). */
export const APNS_KEYS: readonly string[] = ['APNS_KEY_ID', 'APNS_TEAM_ID', 'APNS_KEY_P8', 'APNS_TOPIC', 'APNS_ENV']

/** APNs token-based (.p8) provider credentials; present only when the APNS_* keys are set. */
export interface ApnsConfig {
  /** APNS_KEY_ID: the 10-character id of the .p8 signing key (the JWT `kid`). */
  readonly keyId: string
  /** APNS_TEAM_ID: the Apple developer team that owns the key (the JWT `iss`). */
  readonly teamId: string
  /** APNS_KEY_P8: the PEM of the .p8 EC P-256 private key. SECRET — never logged or digested. */
  readonly keyP8: string
  /** APNS_TOPIC: the app's bundle id, sent as apns-topic. */
  readonly topic: string
  /** APNS_ENV: which APNs gateway to call. */
  readonly env: ApnsEnv
}

/** FCM HTTP v1 credentials from a Google service-account JSON; present only when FCM_SERVICE_ACCOUNT_JSON is set. */
export interface FcmConfig {
  /** project_id: the Firebase project messages:send is called on. */
  readonly projectId: string
  /** client_email: the service account (the OAuth JWT `iss`). */
  readonly clientEmail: string
  /** private_key: the service account's RSA private key PEM. SECRET — never logged or digested. */
  readonly privateKey: string
  /** token_uri: the OAuth token endpoint; Google's when the JSON omits it. */
  readonly tokenUri: string
}

/** The OBJECT_STORE_* keys: any one set makes all of them required (MSGR-2.2-SERVER avatars). */
export const OBJECT_STORE_KEYS: readonly string[] = [
  'OBJECT_STORE_ENDPOINT',
  'OBJECT_STORE_REGION',
  'OBJECT_STORE_BUCKET',
  'OBJECT_STORE_ACCESS_KEY_ID',
  'OBJECT_STORE_SECRET_ACCESS_KEY',
]

/** An S3-compatible object store (AWS S3, MinIO, R2, ...) addressed path-style; present only when the OBJECT_STORE_* keys are set. */
export interface ObjectStoreConfig {
  /** OBJECT_STORE_ENDPOINT: the store's http(s) origin, e.g. https://s3.eu-west-1.amazonaws.com. */
  readonly endpoint: string
  /** OBJECT_STORE_REGION: the SigV4 signing region, e.g. eu-west-1 (us-east-1 for most S3-compatibles). */
  readonly region: string
  /** OBJECT_STORE_BUCKET: the bucket avatars live in. */
  readonly bucket: string
  /** OBJECT_STORE_ACCESS_KEY_ID: the access key the presigned URLs are issued under. */
  readonly accessKeyId: string
  /** OBJECT_STORE_SECRET_ACCESS_KEY: the SigV4 signing secret. SECRET — never logged or digested. */
  readonly secretAccessKey: string
}

/** The TURN_* keys: any one set makes both required (MSGR-8.1-SERVER call relay). */
export const TURN_KEYS: readonly string[] = ['TURN_SECRET', 'TURN_URIS']

/** Shortest TURN_SECRET accepted: the HMAC key every TURN credential hangs on (MSGR-8.1-SERVER). */
export const MIN_TURN_SECRET_LENGTH = 32

/** How long an issued TURN credential is valid, in seconds (ticket MSGR-8.1-SERVER: "1-hour TTL"). */
export const TURN_CREDENTIAL_TTL_SECONDS = 3600

/** One TURN_URIS entry: turn: or turns:, a host name or IPv4 address, an optional port and transport. */
export const TURN_URI_PATTERN = /^turns?:[A-Za-z0-9.-]+(:[0-9]{1,5})?(\?transport=(udp|tcp))?$/

/** The coturn relay the server issues credentials for (MSGR-8.1-SERVER); present only when the TURN_* keys are set. */
export interface TurnConfig {
  /** TURN_SECRET: coturn's static-auth-secret, the HMAC key of every issued credential. SECRET — never logged or digested. */
  readonly secret: string
  /** TURN_URIS: the URIs clients are handed, at least one plain turn: and one TLS turns:. */
  readonly uris: readonly string[]
}

/** The OAuth token endpoint a service-account JSON without token_uri uses. */
export const GOOGLE_TOKEN_URI = 'https://oauth2.googleapis.com/token'

/** MSGR_COMPAT_MIN_PROTOCOL when unset (ticket MSGR-1.11-SERVER: protocol 1 is what every shipped client speaks). */
export const DEFAULT_COMPAT_MIN_PROTOCOL = 1

/** MSGR_COMPAT_MAX_PROTOCOL when unset (ticket MSGR-1.11-SERVER: the server implements protocol 1 only). */
export const DEFAULT_COMPAT_MAX_PROTOCOL = 1

/** Highest protocol version a policy bound or a client header may name (src/compat/policy.ts: at most 4 digits). */
export const MAX_COMPAT_PROTOCOL = 9999

/**
 * The messaging protocol compatibility policy (MSGR-1.11-SERVER), always
 * present: every device-authenticated route and the delivery socket refuse a
 * client whose declared protocol falls outside [minProtocol, maxProtocol].
 */
export interface CompatConfig {
  /** MSGR_COMPAT_MIN_PROTOCOL: oldest protocol still served; DEFAULT_COMPAT_MIN_PROTOCOL when unset. */
  readonly minProtocol: number
  /** MSGR_COMPAT_MAX_PROTOCOL: newest protocol this server implements; DEFAULT_COMPAT_MAX_PROTOCOL when unset. */
  readonly maxProtocol: number
  /**
   * MSGR_COMPAT_UPDATE_URL: the https update destination an incompatible client
   * is pointed at, or null when unset. Operator config only — never taken from a
   * request — and the desktop updater still checks it against its own pin.
   */
  readonly updateUrl: string | null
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
  /** USERNAME_LINK_RESOLVE_PER_MIN: per-IP username-link resolution budget per minute; DEFAULT_USERNAME_LINK_RESOLVE_PER_MIN when unset. */
  readonly usernameLinkResolvePerMin: number
  /** DISCOVERY_LOOKUPS_PER_MIN: per-account POST /v1/discovery/numbers requests per sliding minute; DEFAULT_DISCOVERY_LOOKUPS_PER_MIN when unset. */
  readonly discoveryLookupsPerMin: number
  /** DISCOVERY_HASHES_PER_DAY: per-account number hashes looked up per UTC day; DEFAULT_DISCOVERY_HASHES_PER_DAY when unset. */
  readonly discoveryHashesPerDay: number
  /**
   * NUMBER_HASH_PEPPER: HMAC-SHA256 key for accounts.number_hash. SECRET from
   * logs, errors and configDigest — but since MSGR-2.3-SERVER it is served to
   * authenticated devices (GET /v1/discovery/pepper) so clients can compute
   * the same hash for contact discovery, so it must never key anything else.
   */
  readonly numberHashPepper: string
  /**
   * MSGR_DESTINATION_SEAL_SECRET: HKDF input for the registration destination
   * seal (src/crypto/destination-seal.ts). Split from NUMBER_HASH_PEPPER when
   * the pepper became servable; must differ from it. SECRET — never logged,
   * digested or served.
   */
  readonly destinationSealSecret: string
  /**
   * MSGR_METRICS_ALLOW_CIDRS: the networks GET /metrics answers (ticket MSGR-1.7),
   * normalised `address/prefix` strings. Empty when unset: /metrics then refuses
   * every caller (closed by default).
   */
  readonly metricsAllowCidrs: readonly string[]
  /** TWILIO_*: required when verificationSender is 'twilio', absent (and ignored) otherwise. */
  readonly twilio?: TwilioConfig
  /** APNS_*: present when any APNS_* key is set (then all are required); absent means no APNs sender. */
  readonly apns?: ApnsConfig
  /** FCM_SERVICE_ACCOUNT_JSON: present when set; absent means no FCM sender. */
  readonly fcm?: FcmConfig
  /** OBJECT_STORE_*: present when any OBJECT_STORE_* key is set (then all are required); absent means avatar uploads are refused. */
  readonly objectStore?: ObjectStoreConfig
  /** TURN_*: present when any TURN_* key is set (then both are required); absent means GET /v1/calling/turn answers 503. */
  readonly turn?: TurnConfig
  /** MSGR_COMPAT_*: the protocol compatibility policy (MSGR-1.11-SERVER); defaults to [1, 1] with no update URL. */
  readonly compat: CompatConfig
  /** MSGR_MEDIA_HD_DEFAULT: the camera HD toggle's default served by GET /v1/config (MSGR-31.1-SERVER); false when unset or blank. */
  readonly mediaHdDefault: boolean
  /** MSGR_BUILD_SHA: reused from src/version.ts so the two can never disagree. */
  readonly buildSha: string
}

/** BUNDLE_FETCH_PER_MIN when unset (ticket MSGR-1.5: "configurable, default 60/min"). */
export const DEFAULT_BUNDLE_FETCH_PER_MIN = 60

/** USERNAME_LOOKUP_PER_MIN when unset (ticket MSGR-2.1-SERVER: "rate-limited at 30/min per caller"). */
export const DEFAULT_USERNAME_LOOKUP_PER_MIN = 30

/** USERNAME_LINK_RESOLVE_PER_MIN when unset (ticket MSGR-2.4-SERVER: "rate-limit link resolution at 30/min per IP"). */
export const DEFAULT_USERNAME_LINK_RESOLVE_PER_MIN = 30

/** DISCOVERY_LOOKUPS_PER_MIN when unset (ticket MSGR-2.3-SERVER: "rate-limit discovery at 2 requests/min ... per account"). */
export const DEFAULT_DISCOVERY_LOOKUPS_PER_MIN = 2

/** DISCOVERY_HASHES_PER_DAY when unset (ticket MSGR-2.3-SERVER: "20,000 hashes/day per account"). */
export const DEFAULT_DISCOVERY_HASHES_PER_DAY = 20_000

/** Every MSGR_* env key the server knows; any other MSGR_* key is a typo or a stale deploy and fails boot. */
export const KNOWN_MSGR_KEYS: readonly string[] = [
  'MSGR_BUILD_SHA',
  'MSGR_COMPAT_MAX_PROTOCOL',
  'MSGR_COMPAT_MIN_PROTOCOL',
  'MSGR_COMPAT_UPDATE_URL',
  'MSGR_DESTINATION_SEAL_SECRET',
  'MSGR_MEDIA_HD_DEFAULT',
  'MSGR_METRICS_ALLOW_CIDRS',
  'MSGR_TEST_DATABASE_URL',
]

/** Config keys whose values are secret: excluded from configDigest and never echoed in an error. */
export const SECRET_KEYS: readonly string[] = [
  'DATABASE_URL',
  'NUMBER_HASH_PEPPER',
  'MSGR_DESTINATION_SEAL_SECRET',
  'TWILIO_AUTH_TOKEN',
  'APNS_KEY_P8',
  'FCM_SERVICE_ACCOUNT_JSON',
  'OBJECT_STORE_SECRET_ACCESS_KEY',
  'TURN_SECRET',
]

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

// A tuning key that falls back to its ticket's default only when unset or empty;
// a malformed value still fails boot.
function positiveIntOr(env: NodeJS.ProcessEnv, key: string, fallback: number): number {
  const raw = env[key]
  return raw === undefined || raw === '' ? fallback : positiveInt(key, raw)
}

// Exactly true or false; unset or blank is false. Anything else (yes, 1, TRUE) fails
// boot rather than guessing which way the operator meant it.
function booleanOrFalse(env: NodeJS.ProcessEnv, key: string): boolean {
  const raw = env[key]
  if (raw === undefined || raw.trim() === '' || raw === 'false') return false
  if (raw === 'true') return true
  throw new ConfigError(key, 'must be true or false')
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

function isSet(env: NodeJS.ProcessEnv, key: string): boolean {
  const value = env[key]
  return value !== undefined && value.trim() !== ''
}

// Env files and secret stores often carry a PEM on one line with literal "\n"
// escapes; accept both forms rather than fail a correctly-provisioned key.
function pem(raw: string): string {
  return raw.includes('\\n') ? raw.replace(/\\n/g, '\n') : raw
}

// A key that does not parse must fail boot, not the first wake hours later.
// The message never echoes the value: it is a private key.
function privateKeyPem(key: string, raw: string, expected: 'ec' | 'rsa'): string {
  const value = pem(raw)
  let type: string | undefined
  try {
    type = createPrivateKey(value).asymmetricKeyType
  } catch {
    throw new ConfigError(key, 'must be a PEM private key')
  }
  if (type !== expected) throw new ConfigError(key, `must be an ${expected.toUpperCase()} private key`)
  return value
}

/**
 * APNs credentials, or undefined when no APNS_* key is set. Setting some but
 * not all is a half-provisioned deploy that would boot and then never wake an
 * iPhone, so it fails boot naming every missing key.
 */
function apnsConfig(env: NodeJS.ProcessEnv): ApnsConfig | undefined {
  if (!APNS_KEYS.some((key) => isSet(env, key))) return undefined
  const missing = APNS_KEYS.filter((key) => !isSet(env, key))
  if (missing.length > 0) {
    throw new ConfigError(missing.join(', '), 'is required when any APNS_* key is set')
  }
  const rawEnv = required(env, 'APNS_ENV')
  const apnsEnv = APNS_ENVS.find((name) => name === rawEnv)
  if (apnsEnv === undefined) throw new ConfigError('APNS_ENV', `must be one of ${APNS_ENVS.join(', ')}`)
  return {
    keyId: required(env, 'APNS_KEY_ID'),
    teamId: required(env, 'APNS_TEAM_ID'),
    // Secret: validated without echo, and configDigest never reads this field.
    keyP8: privateKeyPem('APNS_KEY_P8', required(env, 'APNS_KEY_P8'), 'ec'),
    topic: required(env, 'APNS_TOPIC'),
    env: apnsEnv,
  }
}

/**
 * Object-store credentials, or undefined when no OBJECT_STORE_* key is set.
 * Like APNs, a partial set is a half-provisioned deploy (it would boot and then
 * fail every avatar upload), so it fails boot naming every missing key.
 */
function objectStoreConfig(env: NodeJS.ProcessEnv): ObjectStoreConfig | undefined {
  if (!OBJECT_STORE_KEYS.some((key) => isSet(env, key))) return undefined
  const missing = OBJECT_STORE_KEYS.filter((key) => !isSet(env, key))
  if (missing.length > 0) {
    throw new ConfigError(missing.join(', '), 'is required when any OBJECT_STORE_* key is set')
  }
  const bucket = required(env, 'OBJECT_STORE_BUCKET')
  // Path-style addressing puts the bucket in the URL path, so it must be one plain segment.
  if (!/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/.test(bucket)) {
    throw new ConfigError('OBJECT_STORE_BUCKET', 'must be an S3 bucket name (3-63 of a-z, 0-9, . and -)')
  }
  const endpoint = httpUrl('OBJECT_STORE_ENDPOINT', required(env, 'OBJECT_STORE_ENDPOINT'))
  if (new URL(endpoint).search !== '' || new URL(endpoint).hash !== '') {
    throw new ConfigError('OBJECT_STORE_ENDPOINT', 'must be an origin without a query or fragment')
  }
  return {
    endpoint,
    region: required(env, 'OBJECT_STORE_REGION'),
    bucket,
    accessKeyId: required(env, 'OBJECT_STORE_ACCESS_KEY_ID'),
    // Secret: required() never echoes a value, and configDigest never reads this field.
    secretAccessKey: required(env, 'OBJECT_STORE_SECRET_ACCESS_KEY'),
  }
}

// The explicit port of a TURN URI, or 0 when it names none.
function turnPort(uri: string): number {
  return Number(/^turns?:[^:?]+:([0-9]+)/.exec(uri)?.[1] ?? 0)
}

/**
 * TURN relay config, or undefined when no TURN_* key is set. A partial set is
 * a half-provisioned deploy (it would boot and then hand out credentials for
 * no relay, or none at all), so it fails boot naming every missing key. Calls
 * that must relay ("Always relay calls") need both a plain and a TLS URI.
 */
function turnConfig(env: NodeJS.ProcessEnv): TurnConfig | undefined {
  if (!TURN_KEYS.some((key) => isSet(env, key))) return undefined
  const missing = TURN_KEYS.filter((key) => !isSet(env, key))
  if (missing.length > 0) {
    throw new ConfigError(missing.join(', '), 'is required when any TURN_* key is set')
  }
  // Secret: the length check never echoes the value, and configDigest never reads this field.
  const secret = required(env, 'TURN_SECRET')
  if (secret.length < MIN_TURN_SECRET_LENGTH) {
    throw new ConfigError('TURN_SECRET', `must be at least ${MIN_TURN_SECRET_LENGTH} characters`)
  }
  const uris = required(env, 'TURN_URIS').split(',').map((entry) => entry.trim())
  if (uris.some((uri) => !TURN_URI_PATTERN.test(uri) || turnPort(uri) > 65535)) {
    throw new ConfigError('TURN_URIS', 'must be a comma-separated list of turn:host[:port][?transport=udp|tcp] or turns: URIs')
  }
  if (!uris.some((uri) => uri.startsWith('turn:')) || !uris.some((uri) => uri.startsWith('turns:'))) {
    throw new ConfigError('TURN_URIS', 'must name at least one plain turn: and one TLS turns: URI')
  }
  return { secret, uris }
}

/**
 * The protocol compatibility policy (MSGR-1.11-SERVER). Both bounds default
 * when unset or empty (compose passes `${KEY:-}`); a malformed bound, an
 * inverted range or an update URL that is not a plain https URL fails boot, so
 * a typo can never widen what the server accepts or point clients somewhere
 * unexpected. The messages never echo the update URL.
 */
function compatConfig(env: NodeJS.ProcessEnv): CompatConfig {
  const minProtocol = positiveIntOr(env, 'MSGR_COMPAT_MIN_PROTOCOL', DEFAULT_COMPAT_MIN_PROTOCOL)
  const maxProtocol = positiveIntOr(env, 'MSGR_COMPAT_MAX_PROTOCOL', DEFAULT_COMPAT_MAX_PROTOCOL)
  if (maxProtocol > MAX_COMPAT_PROTOCOL) {
    throw new ConfigError('MSGR_COMPAT_MAX_PROTOCOL', `must be at most ${MAX_COMPAT_PROTOCOL}`)
  }
  if (minProtocol > maxProtocol) {
    throw new ConfigError('MSGR_COMPAT_MIN_PROTOCOL', 'must not exceed MSGR_COMPAT_MAX_PROTOCOL')
  }
  const raw = env['MSGR_COMPAT_UPDATE_URL']
  if (raw === undefined || raw.trim() === '') return { minProtocol, maxProtocol, updateUrl: null }
  let url: URL
  try {
    url = new URL(raw)
  } catch {
    throw new ConfigError('MSGR_COMPAT_UPDATE_URL', 'must be an absolute https URL')
  }
  // https only, and no userinfo: the URL is handed to every refused client verbatim.
  // WHATWG parsing is lenient (a backslash reads as a slash, `https:host` gains its
  // slashes), so the raw value must equal its canonical form: the string clients
  // receive is then exactly the URL these checks inspected, whatever parser reads it.
  if (url.protocol !== 'https:' || url.username !== '' || url.password !== '') {
    throw new ConfigError('MSGR_COMPAT_UPDATE_URL', 'must be an absolute https URL without credentials')
  }
  if (raw !== url.href) {
    throw new ConfigError('MSGR_COMPAT_UPDATE_URL', 'must be written in canonical URL form (as the WHATWG URL parser serializes it)')
  }
  return { minProtocol, maxProtocol, updateUrl: raw }
}

function jsonString(record: Record<string, unknown>, field: string): string | undefined {
  const value = record[field]
  return typeof value === 'string' && value.trim() !== '' ? value : undefined
}

/** FCM credentials from the service-account JSON, or undefined when the key is unset. */
function fcmConfig(env: NodeJS.ProcessEnv): FcmConfig | undefined {
  const key = 'FCM_SERVICE_ACCOUNT_JSON'
  if (!isSet(env, key)) return undefined
  let parsed: unknown
  try {
    parsed = JSON.parse(required(env, key))
  } catch {
    // Never echo the parse error: it quotes the (secret) input around the bad byte.
    throw new ConfigError(key, 'must be a service-account JSON object')
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new ConfigError(key, 'must be a service-account JSON object')
  }
  const record = parsed as Record<string, unknown>
  const projectId = jsonString(record, 'project_id')
  const clientEmail = jsonString(record, 'client_email')
  const privateKey = jsonString(record, 'private_key')
  if (projectId === undefined || clientEmail === undefined || privateKey === undefined) {
    throw new ConfigError(key, 'must carry project_id, client_email and private_key')
  }
  const tokenUri = jsonString(record, 'token_uri') ?? GOOGLE_TOKEN_URI
  return {
    projectId,
    clientEmail,
    privateKey: privateKeyPem(key, privateKey, 'rsa'),
    tokenUri: httpUrl(key, tokenUri),
  }
}

/**
 * Parse the whole config from an env object, failing closed: the first missing,
 * malformed or unknown key throws a ConfigError naming it. No required key is
 * ever defaulted; only the tuning keys fall back when UNSET: PORT (8080),
 * BUNDLE_FETCH_PER_MIN (60), USERNAME_LOOKUP_PER_MIN (30),
 * USERNAME_LINK_RESOLVE_PER_MIN (30), DISCOVERY_LOOKUPS_PER_MIN (2) and
 * DISCOVERY_HASHES_PER_DAY (20,000), each its ticket's stated default. A
 * malformed value for any of them still fails boot.
 * The optional MSGR_METRICS_ALLOW_CIDRS is the empty allow list when unset,
 * which keeps /metrics closed. The MSGR_COMPAT_* policy (MSGR-1.11-SERVER)
 * defaults to protocols [1, 1] with no update URL; MSGR_MEDIA_HD_DEFAULT to false.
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

  const usernameLinkResolvePerMin = positiveIntOr(env, 'USERNAME_LINK_RESOLVE_PER_MIN', DEFAULT_USERNAME_LINK_RESOLVE_PER_MIN)
  const discoveryLookupsPerMin = positiveIntOr(env, 'DISCOVERY_LOOKUPS_PER_MIN', DEFAULT_DISCOVERY_LOOKUPS_PER_MIN)
  const discoveryHashesPerDay = positiveIntOr(env, 'DISCOVERY_HASHES_PER_DAY', DEFAULT_DISCOVERY_HASHES_PER_DAY)

  const numberHashPepper = required(env, 'NUMBER_HASH_PEPPER')
  const destinationSealSecret = required(env, 'MSGR_DESTINATION_SEAL_SECRET')
  // The pepper is served to every authenticated device (MSGR-2.3-SERVER); a seal
  // keyed by the same value would let any of them open registration_sessions'
  // sealed destinations. The message never echoes either value.
  if (destinationSealSecret === numberHashPepper) {
    throw new ConfigError('MSGR_DESTINATION_SEAL_SECRET', 'must differ from NUMBER_HASH_PEPPER')
  }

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
    usernameLinkResolvePerMin,
    discoveryLookupsPerMin,
    discoveryHashesPerDay,
    // Secrets: required() never echoes a value, and configDigest never reads these fields.
    numberHashPepper,
    destinationSealSecret,
    metricsAllowCidrs: cidrList('MSGR_METRICS_ALLOW_CIDRS', env['MSGR_METRICS_ALLOW_CIDRS']),
    // Fail closed only for the sender that needs them: a 'log' deploy must not be
    // forced to carry Twilio credentials, and a 'twilio' deploy must not boot without them.
    ...(verificationSender === 'twilio' ? { twilio: twilioConfig(env) } : {}),
    // Push providers are each optional, but a provider that is configured at all
    // must be configured completely (MSGR-1.8: config fails closed).
    ...optional('apns', apnsConfig(env)),
    ...optional('fcm', fcmConfig(env)),
    // Optional like the push providers: without it the profile routes still work
    // and only an avatar upload is refused (503), never silently dropped.
    ...optional('objectStore', objectStoreConfig(env)),
    // Optional like the object store: without it GET /v1/calling/turn answers 503.
    ...optional('turn', turnConfig(env)),
    compat: compatConfig(env),
    mediaHdDefault: booleanOrFalse(env, 'MSGR_MEDIA_HD_DEFAULT'),
    buildSha,
  }
}

// exactOptionalPropertyTypes: an absent provider must be a missing key, never `apns: undefined`.
function optional<K extends string, V>(key: K, value: V | undefined): { [P in K]?: V } {
  return (value === undefined ? {} : { [key]: value }) as { [P in K]?: V }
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
 * NUMBER_HASH_PEPPER, MSGR_DESTINATION_SEAL_SECRET) may ever feed it.
 */
export function configDigest(config: Config): string {
  const publicView = {
    ARGON2_MEMORY_KIB: config.argon2MemoryKib,
    BUNDLE_FETCH_PER_MIN: config.bundleFetchPerMin,
    DISCOVERY_HASHES_PER_DAY: config.discoveryHashesPerDay,
    DISCOVERY_LOOKUPS_PER_MIN: config.discoveryLookupsPerMin,
    MSGR_BUILD_SHA: config.buildSha,
    // MSGR-1.11-SERVER: which protocols a deploy serves is exactly what an operator wants to compare.
    MSGR_COMPAT_MAX_PROTOCOL: config.compat.maxProtocol,
    MSGR_COMPAT_MIN_PROTOCOL: config.compat.minProtocol,
    MSGR_COMPAT_UPDATE_URL: config.compat.updateUrl,
    MSGR_MEDIA_HD_DEFAULT: config.mediaHdDefault,
    MSGR_METRICS_ALLOW_CIDRS: config.metricsAllowCidrs,
    PORT: config.port,
    PUBLIC_BASE_URL: config.publicBaseUrl,
    RATE_LIMIT_PER_MIN: config.rateLimitPerMin,
    USERNAME_LINK_RESOLVE_PER_MIN: config.usernameLinkResolvePerMin,
    USERNAME_LOOKUP_PER_MIN: config.usernameLookupPerMin,
    VERIFICATION_SENDER: config.verificationSender,
    // Only when configured, so a deploy without an object store keeps its digest.
    ...(config.objectStore === undefined
      ? {}
      : {
          OBJECT_STORE_ACCESS_KEY_ID: config.objectStore.accessKeyId,
          OBJECT_STORE_BUCKET: config.objectStore.bucket,
          OBJECT_STORE_ENDPOINT: config.objectStore.endpoint,
          OBJECT_STORE_REGION: config.objectStore.region,
        }),
    // Likewise only when configured; TURN_SECRET never feeds the digest.
    ...(config.turn === undefined ? {} : { TURN_URIS: config.turn.uris }),
  }
  return createHash('sha256').update(JSON.stringify(publicView)).digest('hex')
}

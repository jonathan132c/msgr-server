import { generateKeyPairSync, randomUUID } from 'node:crypto'
import pg from 'pg'
import type { Pool } from 'pg'
import { loadConfig } from '../config.js'
import { numberHash } from '../crypto/number-hash.js'
import type { Config } from '../config.js'

// Test support only (no *.test.ts suffix, so vitest never collects it as a suite).

/**
 * A valid env for loadConfig; ARGON2_MEMORY_KIB is small so hashing stays fast in tests.
 * Every APNS_* / FCM_* key stays unset: push providers are optional, and a
 * half-set provider would fail every suite's boot (MSGR-1.8 fails closed).
 * TURN_* stays unset for the same reason (MSGR-8.1); testTurnEnv() adds it.
 */
export const TEST_ENV: NodeJS.ProcessEnv = {
  DATABASE_URL: 'postgres://user:secret@db:5432/msgr',
  PUBLIC_BASE_URL: 'https://msgr.example.test',
  VERIFICATION_SENDER: 'log',
  ARGON2_MEMORY_KIB: '1024',
  RATE_LIMIT_PER_MIN: '60',
  BUNDLE_FETCH_PER_MIN: '60',
  USERNAME_LOOKUP_PER_MIN: '30',
  USERNAME_LINK_RESOLVE_PER_MIN: '30',
  DISCOVERY_LOOKUPS_PER_MIN: '2',
  DISCOVERY_HASHES_PER_DAY: '20000',
  NUMBER_HASH_PEPPER: 'test-pepper-not-a-real-secret',
  MSGR_DESTINATION_SEAL_SECRET: 'test-seal-secret-not-a-real-secret',
}

/** A parsed test config, optionally overriding env keys. */
export function testConfig(overrides: NodeJS.ProcessEnv = {}): Config {
  return loadConfig({ ...TEST_ENV, ...overrides })
}

/** MSGR_TEST_DATABASE_URL, or undefined when the DB suites must skip. */
export const testDbUrl: string | undefined =
  process.env['MSGR_TEST_DATABASE_URL'] === '' ? undefined : process.env['MSGR_TEST_DATABASE_URL']

/**
 * Loud skip: the default reporter only counts skipped tests, so name the
 * suite on stderr too — an unset URL must never read as a green DB run.
 */
export function announceDbSkip(suite: string): void {
  if (testDbUrl === undefined) {
    process.stderr.write(`SKIPPED: ${suite} — MSGR_TEST_DATABASE_URL is unset; set it to a scratch database to run it\n`)
  }
}

/** Drop and recreate a Postgres schema so each suite owns an isolated namespace. */
export async function resetSchema(schema: string): Promise<void> {
  const admin = new pg.Pool({ connectionString: testDbUrl, max: 1 })
  try {
    await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`)
    await admin.query(`CREATE SCHEMA ${schema}`)
  } finally {
    await admin.end()
  }
}

/** A pool whose search_path is the given schema. */
export function scratchPool(schema: string): Pool {
  return new pg.Pool({ connectionString: testDbUrl, options: `-c search_path=${schema}`, max: 4 })
}

/**
 * Insert a registration session that is already verified for e164 (hashed
 * with TEST_ENV's pepper), skipping the code round-trip the MSGR-1.3 suites
 * already cover. Returns its id.
 */
export async function insertVerifiedSession(pool: Pool, e164: string, clientIp = '198.51.100.250'): Promise<string> {
  const id = randomUUID()
  await pool.query(
    `INSERT INTO registration_sessions (id, number_hash, verified_at, expires_at, client_ip)
     VALUES ($1, $2, now(), now() + interval '15 minutes', $3::inet)`,
    [id, numberHash(e164, TEST_ENV['NUMBER_HASH_PEPPER'] ?? ''), clientIp],
  )
  return id
}

let pushKeys: { apnsP8: string, fcmPrivateKey: string } | undefined

/**
 * Throwaway push-provider private keys, generated per test process so no key
 * (even a fake one) is ever committed: an EC P-256 PEM shaped like an APNs
 * .p8 and an RSA PEM shaped like a service account's private_key.
 */
export function testPushKeys(): { apnsP8: string, fcmPrivateKey: string } {
  pushKeys ??= {
    apnsP8: generateKeyPairSync('ec', { namedCurve: 'prime256v1' }).privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
    fcmPrivateKey: generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
  }
  return pushKeys
}

/** A complete APNS_* env block for loadConfig, using testPushKeys(). */
export function apnsTestEnv(): NodeJS.ProcessEnv {
  return {
    APNS_KEY_ID: 'ABC123DEFG',
    APNS_TEAM_ID: 'TEAM123456',
    APNS_KEY_P8: testPushKeys().apnsP8,
    APNS_TOPIC: 'app.msgr.ios',
    APNS_ENV: 'sandbox',
  }
}

/** A complete FCM_SERVICE_ACCOUNT_JSON env block for loadConfig, using testPushKeys(). */
export function fcmTestEnv(): NodeJS.ProcessEnv {
  return {
    FCM_SERVICE_ACCOUNT_JSON: JSON.stringify({
      type: 'service_account',
      project_id: 'msgr-test',
      client_email: 'push@msgr-test.iam.gserviceaccount.com',
      private_key: testPushKeys().fcmPrivateKey,
      token_uri: 'https://oauth2.example.test/token',
    }),
  }
}

/** The TURN_SECRET testTurnEnv() sets: 32+ characters, obviously not a real secret. */
export const TEST_TURN_SECRET = 'test-turn-secret-not-a-real-secret-0123456789'

/** A complete TURN_* env block for loadConfig (MSGR-8.1-SERVER): a plain and a TLS URI. */
export function testTurnEnv(): NodeJS.ProcessEnv {
  return {
    TURN_SECRET: TEST_TURN_SECRET,
    TURN_URIS: 'turn:turn.msgr.example.test:3478?transport=udp,turn:turn.msgr.example.test:3478?transport=tcp,turns:turn.msgr.example.test:5349?transport=tcp',
  }
}

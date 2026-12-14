// MSGR-1.13-SERVER: the blackboard proposal contracts/msgr-1-13-server.yaml and its retained
// contract_gate.py receipts (test/contracts/receipts-msgr-1-13.json, written by
// scripts/contract-receipts-1-13.mjs). The receipts are pinned to the exact proposal, fixture and
// mutation bytes they checked. Editing any of them without re-running
// `node scripts/contract-receipts-1-13.mjs --kit <gantry> --instance <MSGR board>` fails here.
// The mock checker sees field names and wire facts only. The tests below take the same facts from
// the live production schemas and drive the required/nullable/renamed boundaries through the real
// routes. src/discovery/discovery-contract.test.ts does the same for the four discovery names.
import Fastify from 'fastify'
import pg from 'pg'
import type { Pool } from 'pg'
import type { FastifyError, FastifyInstance } from 'fastify'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import { PRIMARY_DEVICE_ID } from '../accounts/account-store.js'
import type { DeviceCheck } from '../accounts/account-store.js'
import { installDeviceAuth } from '../auth/device-auth.js'
import type { DeviceVerifier } from '../auth/device-auth.js'
import { buildApp } from '../server/app.js'
import { MSGR_1_13, captureRouteSchemas, loadMsgr113, mutate, readRepoFile, scenarioOf, sha256, specFromSchema } from '../testing/contract-pins.js'
import { LogCapture } from '../testing/log-capture.js'
import { testConfig } from '../testing/fixtures.js'
import { AVATAR_MAX_BYTES, InMemoryObjectStore, S3ObjectStore, UnconfiguredObjectStore } from './object-store.js'
import type { ObjectStore } from './object-store.js'
import type { StoredProfile } from './profile-store.js'
import { newAvatarKey, registerProfileRoutes } from './routes.js'

const { ticket: TICKET, pendingIos: IOS, legacy: LEGACY } = MSGR_1_13
// The registered store consumers of the profile names (each asserts less than the retired 2.15 fixture did).
const DESKTOP_PROFILE = 'MSGR-15.1-DESKTOP'
const DESKTOP_PROFILE_VIEW = 'MSGR-15.18-DESKTOP'
const IOS_FLAGS = 'MSGR-33.7-IOS'
const PROFILE_NAMES = [
  'msgr-server-profile-put-request-v1',
  'msgr-server-profile-get-response-v1',
  'msgr-server-avatar-upload-url-request-v1',
  'msgr-server-avatar-upload-url-response-v1',
  'msgr-server-avatar-blob-put-v1',
] as const
const DISCOVERY_NAMES = [
  'msgr-server-discovery-pepper-response-v1',
  'msgr-server-discovery-numbers-request-v1',
  'msgr-server-discovery-numbers-response-v1',
  'msgr-server-discoverability-request-v1',
] as const
const ALL_NAMES = [...PROFILE_NAMES, ...DISCOVERY_NAMES]

const { proposalText, receiptsText, receipts, mutations } = loadMsgr113()
const producerSpec = (name: string) => receipts.resolved[name]?.producers.find((p) => p.key === TICKET)?.spec

describe('MSGR-1.13 contract receipts (contract_gate.py on an isolated store)', () => {
  it('were taken on this exact proposal and these fixtures, and every scenario held', () => {
    expect(receipts.ticket).toBe(TICKET)
    expect(receipts.generatedBy).toBe('scripts/contract-receipts-1-13.mjs')
    expect(receipts.allPass).toBe(true)
    expect(receipts.assignedNames).toEqual(ALL_NAMES)
    expect(receipts.consumedNames).toEqual([])
    expect(receipts.producerProposal, 're-run scripts/contract-receipts-1-13.mjs').toEqual({ record: MSGR_1_13.proposal, sha256: sha256(proposalText) })
    // MSGR-2.15-IOS and later consumers registered their own records: only the legacy pair is still a fixture.
    expect(receipts.consumerFixtures).toEqual([
      { key: LEGACY, coverage: 'expectation-fixture', record: MSGR_1_13.legacyFixture, sha256: sha256(readRepoFile(MSGR_1_13.legacyFixture)) },
    ])
    // A revision of the published record (MSGR-33.2-SERVER): the receipts name the bytes it replaced.
    expect(receipts.storedProducer).toMatchObject({ record: MSGR_1_13.proposal })
    expect(receipts.storedProducer?.sha256).toMatch(/^[0-9a-f]{64}$/)
    expect(receipts.storedProducer?.sha256).not.toBe(receipts.producerProposal.sha256)
    expect(receipts.engine.map((e) => e.file)).toEqual(['contract_gate.py', 'contract_checkers.py', 'lane_contracts.py'])
    expect(receipts.legacyRecords.map((l) => [l.key, l.record])).toEqual([
      ['MSGR-2.8-ANDROID', 'contracts/msgr-2-8-android.yaml'],
      ['MSGR-2.9-IOS', 'contracts/msgr-2-9-ios.yaml'],
    ])
    for (const l of receipts.legacyRecords) expect(l.sha256, l.record).toMatch(/^[0-9a-f]{64}$/)
    expect(receiptsText).not.toMatch(/\/Users\/|\/home\/|\/private\/|\/var\/folders\//)
  })

  it('the lane resolved this ticket as the only producer of each name, with the exact registered and fixture consumers', () => {
    const expectedConsumers: Record<string, string[]> = {
      'msgr-server-profile-put-request-v1': [LEGACY, DESKTOP_PROFILE, IOS],
      'msgr-server-profile-get-response-v1': [LEGACY, DESKTOP_PROFILE_VIEW, IOS, IOS_FLAGS],
      'msgr-server-avatar-upload-url-request-v1': [LEGACY, DESKTOP_PROFILE, IOS],
      'msgr-server-avatar-upload-url-response-v1': [LEGACY, DESKTOP_PROFILE, IOS],
      'msgr-server-avatar-blob-put-v1': [LEGACY, DESKTOP_PROFILE, IOS],
    }
    for (const name of ALL_NAMES) {
      const resolved = receipts.resolved[name]
      expect(resolved?.producers.map((p) => [p.key, p.type]), name).toEqual([[TICKET, 'mock']])
      expect(resolved?.consumers.map((c) => c.key).sort(), name).toEqual([...(expectedConsumers[name] ?? [LEGACY])].sort())
    }
    // Registered store records are labelled as such, never as expectation fixtures.
    expect(receipts.registeredStoreConsumers.map((c) => c.key).sort()).toEqual([DESKTOP_PROFILE, DESKTOP_PROFILE_VIEW, IOS, IOS_FLAGS].sort())
    for (const c of receipts.registeredStoreConsumers) {
      expect(c.coverage, c.key).toBe('registered-store')
      expect(c.sha256, c.key).toMatch(/^[0-9a-f]{64}$/)
    }
  })

  it('MSGR-33.7-IOS is a registered consumer of the get response and requires the optional flagsCiphertext', () => {
    const consumer = receipts.resolved['msgr-server-profile-get-response-v1']?.consumers.find((c) => c.key === IOS_FLAGS)
    expect(consumer?.requires.fields).toEqual(['flagsCiphertext'])
    expect(consumer?.requires.wire['flagsCiphertext']).toEqual({ name: 'flagsCiphertext', nullable: false, optional: true })
    // The compatible pair was checked with it present, and a rename of the field breaks exactly it.
    const s = scenarioOf(receipts, 'compatible candidate pair')
    expect(s.consumers['msgr-server-profile-get-response-v1']?.some((c) => c.key === IOS_FLAGS && c.coverage === 'registered-store')).toBe(true)
    expect(s.verdict.breaking).toBe(false)
    expect(scenarioOf(receipts, 'wire-name mismatch (msgr-server-profile-get-response-v1 flagsCiphertext').verdict.breaking_consumers).toEqual([IOS_FLAGS])
  })

  it('MSGR-2.15-IOS is bound to the server facts: updatedAt required, avatarUrl optional', () => {
    const ios = receipts.resolved['msgr-server-profile-get-response-v1']?.consumers.find((c) => c.key === IOS)
    expect(ios?.requires.fields).toContain('updatedAt')
    expect(ios?.requires.wire['updatedAt']).toEqual({ name: 'updatedAt', nullable: false, optional: false })
    // The registered record tolerates a null avatarUrl (the retired fixture did not); the server never sends one.
    expect(ios?.requires.wire['avatarUrl']).toEqual({ name: 'avatarUrl', nullable: true, optional: true })
  })

  it('the compatible pair passed with the checker seeing a consumer for every one of the nine names', () => {
    const s = scenarioOf(receipts, 'compatible candidate pair')
    expect(s.exit).toBe(0)
    expect(s.countsAsEvidence).toBe(true)
    expect(s.producer).toMatchObject({ key: TICKET, source: 'candidate-proposal', sha256: sha256(proposalText) })
    expect(s.verdict.contracts).toEqual(ALL_NAMES.map((name) => ({ name, type: 'mock' })))
    expect(s.verdict).toMatchObject({ breaking: false, error: false, breaking_consumers: [] })
    for (const name of ALL_NAMES) {
      expect(s.verdict.details.some((d) => d.startsWith(`${name}: no consumers`)), name).toBe(false)
      expect(s.consumers[name]?.length, name).toBeGreaterThan(0)
      for (const c of s.consumers[name] ?? []) {
        expect(c.coverage, `${name} ${c.key}`).toBe(c.key === LEGACY ? 'expectation-fixture' : 'registered-store')
      }
    }
  })

  it('every deliberate mutation applies once, is bound to its exact mutant, and fails as expected naming the consumers', () => {
    for (const kind of ['required-field removal', 'wire-name mismatch', 'nullable boundary', 'optional boundary', 'unverifiable']) {
      expect(mutations.some((m) => m.scenario.startsWith(kind)), kind).toBe(true)
    }
    for (const name of ALL_NAMES) {
      // Every consumer fixture asserts nullable: false and optional: false on a field of every name, so
      // each name's incompatible nullable and optional boundaries are real and must be exercised.
      for (const kind of ['required-field removal', 'wire-name mismatch', 'nullable boundary', 'optional boundary']) {
        expect(mutations.some((m) => m.name === name && m.expectedExit === 1 && m.scenario.startsWith(kind)), `${kind} for ${name}`).toBe(true)
      }
    }
    for (const m of mutations) {
      const s = scenarioOf(receipts, m.scenario)
      expect(s.producer.sha256, m.scenario).toBe(sha256(mutate(proposalText, m.from, m.to)))
      expect(s.exit, m.scenario).toBe(m.expectedExit)
      expect(s.pass, m.scenario).toBe(true)
      if (m.expectedExit === 1) {
        expect(s.verdict.breaking, m.scenario).toBe(true)
        expect([...s.verdict.breaking_consumers].sort(), m.scenario).toEqual([...m.consumers].sort())
      } else {
        expect(s.verdict, m.scenario).toMatchObject({ error: true, breaking: false })
        expect(s.verdict.details.some((d) => d.startsWith(`${m.name}: could not run`)), m.scenario).toBe(true)
      }
    }
  })

  it('dropping updatedAt breaks only the consumers that ask for it: the legacy records never knew it', () => {
    const s = scenarioOf(receipts, 'required-field removal (msgr-server-profile-get-response-v1 drops updatedAt')
    expect([...s.verdict.breaking_consumers].sort()).toEqual([DESKTOP_PROFILE_VIEW, IOS].sort())
  })

  it('a zero exit with no consumer is recorded as a no-op for every name, never as evidence', () => {
    const s = scenarioOf(receipts, 'no consumer in the store')
    expect(s.exit).toBe(0)
    expect(s.countsAsEvidence).toBe(false)
    for (const name of ALL_NAMES) expect(s.verdict.details).toContain(`${name}: no consumers in the store — nothing can break`)
  })

  it('the --publish rehearsal stored the proposal, read every spec back equal, and never published a fixture', () => {
    const s = scenarioOf(receipts, 'publish rehearsal')
    expect(s.exit).toBe(0)
    expect(s.countsAsEvidence).toBe(false)
    expect(s.verdict.published).toBe(true)
    expect(s.readBack).toMatchObject({ specEqualsProposal: true, candidateFixturePublished: false })
    expect(s.readBack?.sha256).toMatch(/^[0-9a-f]{64}$/)
  })
})

describe('MSGR-1.13 profile/avatar wire facts agree with the production schemas', () => {
  const schemasOf = () => captureRouteSchemas((scope) => registerProfileRoutes(scope, {
    profiles: {
      upsertProfile: async () => ({ kind: 'saved', previousAvatarKey: null }),
      getProfile: async () => undefined,
      issueAvatarUpload: async () => ({ kind: 'issued' }),
      sweepExpiredAvatarUploads: async () => [],
      sweepDueAvatarDeletions: async () => [],
    },
    objects: new InMemoryObjectStore(),
  }))

  it('each request/response name equals the field and wire map its route schema implies', async () => {
    const schemas = await schemasOf()
    const put = schemas.get('PUT /v1/profile')
    const get = schemas.get('GET /v1/profile/:aci')
    const upload = schemas.get('POST /v1/profile/avatar/upload-url')
    expect(producerSpec('msgr-server-profile-put-request-v1')).toEqual(specFromSchema(put?.body))
    expect(producerSpec('msgr-server-profile-get-response-v1')).toEqual(specFromSchema(get?.response?.['200']))
    expect(producerSpec('msgr-server-avatar-upload-url-request-v1')).toEqual(specFromSchema(upload?.body))
    expect(producerSpec('msgr-server-avatar-upload-url-response-v1')).toEqual(specFromSchema(upload?.response?.['200']))
    // Non-vacuous: the derivation sees the optional and nested facts the contract publishes.
    expect(specFromSchema(get?.response?.['200']).wire['avatarUrl']?.optional).toBe(true)
    // MSGR-33.2-SERVER: the optional, never-null flags blob on both sides of the profile.
    const optionalFlags = { name: 'flagsCiphertext', nullable: false, optional: true }
    expect(specFromSchema(put?.body).wire['flagsCiphertext']).toEqual(optionalFlags)
    expect(specFromSchema(get?.response?.['200']).wire['flagsCiphertext']).toEqual(optionalFlags)
    expect(Object.keys(specFromSchema(upload?.response?.['200']).wire)).toContain('uploadHeaders.content-length')
  })

  it('msgr-server-avatar-blob-put-v1: the presigned PUT signs exactly the Content-Length header the contract names', () => {
    const store = new S3ObjectStore({ endpoint: 'https://s3.example.test', region: 'eu-west-1', bucket: 'msgr-avatars', accessKeyId: 'AKIDEXAMPLE', secretAccessKey: 'test-secret-not-a-real-key' }, { now: () => new Date('2026-10-26T00:00:00Z') })
    const upload = store.signedUploadUrl('avatars/7c3f2a0e-1b2c-4d5e-8f90-123456789abc/AAAAAAAAAAAAAAAAAAAAAA', 1234, 300)
    const spec = producerSpec('msgr-server-avatar-blob-put-v1')
    expect(spec?.fields).toEqual(Object.keys(upload.headers))
    expect(spec?.wire['content-length']?.name.toLowerCase()).toBe('content-length')
    expect(upload.headers).toEqual({ 'content-length': '1234' })
    expect(new URL(upload.url).searchParams.get('X-Amz-SignedHeaders')?.split(';')).toContain('content-length')
  })
})

describe('MSGR-1.13 profile/avatar request boundaries through the production routes (no database)', () => {
  // Never connects: every request below is refused, or reaches auth, before a store call.
  let idlePool: Pool
  let app: FastifyInstance | undefined
  const PROFILE_BODY = { nameCiphertext: 'AQ==', aboutCiphertext: 'Ag==' }

  beforeAll(() => {
    idlePool = new pg.Pool({ connectionString: 'postgres://nobody@127.0.0.1:1/none' })
  })
  afterEach(async () => {
    await app?.close()
    app = undefined
  })
  afterAll(async () => {
    await idlePool.end()
  })

  async function send(method: 'PUT' | 'POST', url: string, payload: Record<string, unknown>): Promise<{ status: number, code: string | undefined }> {
    app = buildApp(testConfig(), { logStream: new LogCapture(), accounts: { pool: idlePool }, objectStore: new InMemoryObjectStore() })
    const res = await app.inject({ method, url, payload })
    await app.close()
    app = undefined
    return { status: res.statusCode, code: res.statusCode === 400 ? (res.json() as { error: { code: string } }).error.code : undefined }
  }
  const putProfile = (payload: Record<string, unknown>) => send('PUT', '/v1/profile', payload)
  const postUpload = (payload: Record<string, unknown>) => send('POST', '/v1/profile/avatar/upload-url', payload)
  const refused = { status: 400, code: 'VALIDATION_FAILED' }

  it('valid bodies clear validation and meet the one fixed 401 without credentials', async () => {
    expect((await putProfile(PROFILE_BODY)).status).toBe(401)
    expect((await putProfile({ ...PROFILE_BODY, avatarKey: newAvatarKey('7c3f2a0e-1b2c-4d5e-8f90-123456789abc') })).status).toBe(401)
    expect((await postUpload({ contentLength: 1 })).status).toBe(401)
    expect((await postUpload({ contentLength: AVATAR_MAX_BYTES })).status).toBe(401)
  })

  it.each(['nameCiphertext', 'aboutCiphertext'])('PUT /v1/profile %s absent, null or renamed is a 400 VALIDATION_FAILED', async (field) => {
    const body: Record<string, unknown> = { ...PROFILE_BODY }
    const { [field]: value, ...without } = body
    expect(await putProfile(without), 'absent (optional: false)').toEqual(refused)
    expect(await putProfile({ ...without, [field]: null }), 'null (nullable: false)').toEqual(refused)
    expect(await putProfile({ ...without, [`${field}X`]: value }), 'another wire name').toEqual(refused)
  })

  it('PUT /v1/profile avatarKey may be absent (optional: true) but never null, renamed or client-made', async () => {
    const avatarKey = newAvatarKey('7c3f2a0e-1b2c-4d5e-8f90-123456789abc')
    expect((await putProfile(PROFILE_BODY)).status, 'absent reaches auth').toBe(401)
    expect(await putProfile({ ...PROFILE_BODY, avatarKey: null }), 'null (nullable: false)').toEqual(refused)
    expect(await putProfile({ ...PROFILE_BODY, avatar_key: avatarKey }), 'another wire name').toEqual(refused)
    expect(await putProfile({ ...PROFILE_BODY, avatarKey: 'avatars/mine.jpg' }), 'pattern').toEqual(refused)
  })

  it('PUT /v1/profile flagsCiphertext may be absent (optional: true) but never null, renamed, empty or non-base64', async () => {
    const flagsCiphertext = Buffer.alloc(61, 7).toString('base64')
    expect((await putProfile({ ...PROFILE_BODY, flagsCiphertext })).status, 'present reaches auth').toBe(401)
    expect(await putProfile({ ...PROFILE_BODY, flagsCiphertext: null }), 'null (nullable: false)').toEqual(refused)
    expect(await putProfile({ ...PROFILE_BODY, flags_ciphertext: flagsCiphertext }), 'another wire name').toEqual(refused)
    expect(await putProfile({ ...PROFILE_BODY, flagsCiphertext: '' }), 'empty').toEqual(refused)
    expect(await putProfile({ ...PROFILE_BODY, flagsCiphertext: 'not base64!' }), 'non-base64').toEqual(refused)
  })

  it.each([
    ['absent', {}],
    ['null', { contentLength: null }],
    ['renamed', { content_length: 10 }],
    ['zero bytes', { contentLength: 0 }],
    ['1 MiB + 1 byte', { contentLength: AVATAR_MAX_BYTES + 1 }],
    ['a numeric string (no coercion)', { contentLength: '5' }],
  ])('POST /v1/profile/avatar/upload-url contentLength %s is a 400 VALIDATION_FAILED', async (_what, payload) => {
    expect(await postUpload(payload)).toEqual(refused)
  })
})

describe('MSGR-1.13 profile/avatar response shapes (stub store, no database)', () => {
  const PASSWORD = 'device-password-0123456789abcdef'
  const ACI = '7c3f2a0e-1b2c-4d5e-8f90-123456789abc'
  const OTHER = '0b9e1c2d-3f4a-4b5c-8d6e-7f8091a2b3c4'
  const authorization = `Basic ${Buffer.from(`${ACI}.${PRIMARY_DEVICE_ID}:${PASSWORD}`).toString('base64')}`
  let app: FastifyInstance | undefined

  afterEach(async () => {
    await app?.close()
    app = undefined
  })

  const verifier: DeviceVerifier = {
    async verifyDevice(aci: string, deviceId: number, password: string): Promise<DeviceCheck> {
      return aci === ACI && deviceId === PRIMARY_DEVICE_ID && password === PASSWORD ? { kind: 'ok' } : { kind: 'unauthorized' }
    },
    async touchLastSeen(): Promise<boolean> {
      return true
    },
  }

  /** The routes over a stub store with buildApp's strict ajv and error envelope. */
  function harness(objects: ObjectStore, profile: StoredProfile | undefined): FastifyInstance {
    const built = Fastify({ logger: false, ajv: { customOptions: { removeAdditional: false, coerceTypes: false, useDefaults: false } } })
    built.setErrorHandler((error: FastifyError, request, reply) => {
      const status = error.validation === undefined ? 500 : 400
      return reply.status(status).send({ error: { code: status === 400 ? 'VALIDATION_FAILED' : 'INTERNAL', message: error.message, requestId: request.id } })
    })
    void built.register(async (scope) => {
      installDeviceAuth(scope, verifier)
      registerProfileRoutes(scope, {
        profiles: {
          upsertProfile: async () => ({ kind: 'saved', previousAvatarKey: null }),
          getProfile: async () => profile,
          issueAvatarUpload: async () => ({ kind: 'issued' }),
          sweepExpiredAvatarUploads: async () => [],
          sweepDueAvatarDeletions: async () => [],
        },
        objects,
      })
    })
    return built
  }

  function stored(avatarKey: string | null, flagsCiphertext: Buffer | null = null): StoredProfile {
    const row = {
      nameCiphertext: Buffer.from([1]),
      aboutCiphertext: Buffer.from([2]),
      avatarKey,
      flagsCiphertext,
      identityKey: Buffer.from([5, 1]),
      version: 'q3Xv9TzR0bLw7mKc1aYdEg',
      updatedAt: new Date('2026-10-23T12:34:56.789Z'),
    }
    return row
  }

  async function getProfile(objects: ObjectStore, profile: StoredProfile | undefined) {
    app = harness(objects, profile)
    return app.inject({ method: 'GET', url: `/v1/profile/${OTHER}`, headers: { authorization } })
  }

  it('GET 200 carries exactly the four required fields without an avatar, and exactly one more with one', async () => {
    const bare = await getProfile(new InMemoryObjectStore(), stored(null))
    expect(bare.statusCode).toBe(200)
    expect(Object.keys(bare.json() as object).sort()).toEqual(['aboutCiphertext', 'identityKey', 'nameCiphertext', 'updatedAt'])
    await app?.close()
    const withAvatar = await getProfile(new InMemoryObjectStore(), stored(newAvatarKey(OTHER)))
    expect(withAvatar.statusCode).toBe(200)
    expect(Object.keys(withAvatar.json() as object).sort()).toEqual(['aboutCiphertext', 'avatarUrl', 'identityKey', 'nameCiphertext', 'updatedAt'])
    expect((withAvatar.json() as { updatedAt: string }).updatedAt).toBe('q3Xv9TzR0bLw7mKc1aYdEg')
  })

  it('GET 200 adds exactly flagsCiphertext when one is stored, byte-identical, and never serves null when none is', async () => {
    const flags = Buffer.from([1, 0, 255, 9, 8, 7])
    const withFlags = await getProfile(new InMemoryObjectStore(), stored(null, flags))
    expect(withFlags.statusCode).toBe(200)
    expect(Object.keys(withFlags.json() as object).sort()).toEqual(['aboutCiphertext', 'flagsCiphertext', 'identityKey', 'nameCiphertext', 'updatedAt'])
    expect((withFlags.json() as { flagsCiphertext: string }).flagsCiphertext).toBe(flags.toString('base64'))
    await app?.close()
    const without = await getProfile(new InMemoryObjectStore(), stored(null))
    expect(Object.hasOwn(without.json() as object, 'flagsCiphertext')).toBe(false)
  })

  it('GET distinguishes 404 NOT_FOUND (no profile) from 503 UNAVAILABLE (an avatar but no object store)', async () => {
    const missing = await getProfile(new InMemoryObjectStore(), undefined)
    expect([missing.statusCode, (missing.json() as { error: { code: string } }).error.code]).toEqual([404, 'NOT_FOUND'])
    await app?.close()
    const unavailable = await getProfile(new UnconfiguredObjectStore(), stored(newAvatarKey(OTHER)))
    expect([unavailable.statusCode, (unavailable.json() as { error: { code: string } }).error.code]).toEqual([503, 'UNAVAILABLE'])
    await app?.close()
    // The store is only consulted for an avatar: without one the same deployment still answers 200.
    expect((await getProfile(new UnconfiguredObjectStore(), stored(null))).statusCode).toBe(200)
  })

  it('POST upload-url 200 carries exactly avatarKey, uploadUrl and uploadHeaders, and uploadHeaders only content-length', async () => {
    app = harness(new InMemoryObjectStore(), undefined)
    const res = await app.inject({ method: 'POST', url: '/v1/profile/avatar/upload-url', payload: { contentLength: 777 }, headers: { authorization } })
    expect(res.statusCode).toBe(200)
    const body = res.json() as { uploadHeaders: Record<string, string> }
    expect(Object.keys(body).sort()).toEqual(['avatarKey', 'uploadHeaders', 'uploadUrl'])
    expect(body.uploadHeaders).toEqual({ 'content-length': '777' })
  })
})

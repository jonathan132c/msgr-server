// MSGR-1.15-SERVER: the blackboard proposal contracts/msgr-1-15-server.yaml (four server-owned attachment
// transport names) and its retained contract_gate.py receipts (test/contracts/attachment-receipts.json,
// written by scripts/attachment-contract-receipts.mjs). The receipts are pinned to the exact proposal,
// fixture and mutation bytes they checked, so editing any of them without re-running
// `npm run contract:attachment-receipts -- --kit <gantry> --instance <MSGR board>` fails here. The
// lane-parsed contract is pinned to the constants the production fastify schemas are built from, and each
// required/non-null/wire-name fact is carried through those schemas, the response serializer and the
// object stores' signed headers by the probes below. Rate-limit windows, expiry and the database path
// stay with src/attachments/routes.test.ts.
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import Fastify from 'fastify'
import pg from 'pg'
import type { Pool } from 'pg'
import type { FastifyError, FastifyInstance } from 'fastify'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import { installDeviceAuth } from '../auth/device-auth.js'
import type { DeviceVerifier } from '../auth/device-auth.js'
import { ATTACHMENT_MAX_BYTES, InMemoryObjectStore, S3ObjectStore, UnconfiguredObjectStore } from '../profiles/object-store.js'
import type { ObjectStore } from '../profiles/object-store.js'
import { buildApp } from '../server/app.js'
import { LogCapture } from '../testing/log-capture.js'
import { testConfig } from '../testing/fixtures.js'
import { attachmentObjectKey } from './attachment-store.js'
import {
  ATTACHMENT_UPLOADS_PER_HOUR,
  DOWNLOAD_URL_RESPONSE_FIELDS,
  UPLOAD_HEADERS_REQUIRED,
  UPLOAD_URL_REQUEST_FIELDS,
  UPLOAD_URL_REQUEST_REQUIRED,
  UPLOAD_URL_RESPONSE_FIELDS,
  registerAttachmentRoutes,
} from './routes.js'

const TICKET = 'MSGR-1.15-SERVER'
const REQUEST = 'msgr-server-attachment-upload-url-request-v1'
const RESPONSE = 'msgr-server-attachment-upload-url-response-v1'
const BLOB_PUT = 'msgr-server-attachment-blob-put-v1'
const DOWNLOAD = 'msgr-server-attachment-download-url-response-v1'
const NAMES = [REQUEST, RESPONSE, BLOB_PUT, DOWNLOAD]
const CONSUMERS = ['MSGR-5.14-ANDROID', 'MSGR-5.15-IOS']
const FIXTURES = ['test/contracts/msgr-5-14-android.expectation.yaml', 'test/contracts/msgr-5-15-ios.expectation.yaml']
const LEGACY = [
  { key: 'MSGR-5.4-ANDROID', record: 'contracts/msgr-5-4-android.yaml' },
  { key: 'MSGR-5.5-IOS', record: 'contracts/msgr-5-5-ios.yaml' },
]
const PROPOSAL = 'contracts/msgr-1-15-server.yaml'

const read = (path: string): string => readFileSync(new URL(`../../${path}`, import.meta.url), 'utf8')
const sha256 = (text: string): string => createHash('sha256').update(text).digest('hex')

interface Wire { name: string, nullable: boolean, optional: boolean, enum?: string[] }
interface Spec { fields: string[], wire: Record<string, Wire> }
interface Mutation { scenario: string, expectedExit: number, contract: string, from: string, to: string }
interface Verdict { breaking: boolean, breaking_consumers: string[], details: string[], error: boolean, published: boolean, contracts: Array<{ name: string, type: string }> }
interface Consumer { key: string, coverage: string, record: string, sha256: string }
interface Scenario {
  scenario: string
  expectedExit: number
  exit: number
  pass: boolean
  countsAsEvidence: boolean
  producer: { key: string, source: string, sha256: string } | null
  consumers: Record<string, Consumer[]>
  verdict: Verdict
  consumerOnly?: Array<{ key: string, record: string, sha256: string, exit: number, verdict: Verdict }>
  readBack?: { specEqualsProposal: boolean, candidateFixturePublished: boolean, legacyRecordsUnchanged: boolean, sha256: string | null, copiedFiles: unknown }
}
interface Receipts {
  ticket: string
  sourceRevision: string
  allPass: boolean
  assignedNames: string[]
  consumedNames: string[]
  uncoveredNames: Array<{ name: string, reason: string }>
  boundaries: Record<string, string>
  producerProposal: { record: string, sha256: string }
  mutationsFile: { record: string, sha256: string }
  consumerFixtures: Consumer[]
  registeredStoreConsumers: unknown[]
  referencedFiles: unknown[]
  isolatedStore: { publishedRecords: Array<{ file: string, key: string | null, sha256: string }> }
  reconciledRecords: Array<{ key: string, record: string, sha256: string | null }>
  legacyNames: Record<string, { producers: string[], consumers: string[] }>
  resolved: Record<string, { consumers: Array<{ key: string, requires: Spec }>, producers: Array<{ key: string, type: string, spec: Spec }> }>
  scenarios: Scenario[]
}

const proposalText = read(PROPOSAL)
const receiptsText = read('test/contracts/attachment-receipts.json')
const receipts = JSON.parse(receiptsText) as Receipts
const mutationsText = read('test/contracts/attachment-mutations.json')
const { mutations } = JSON.parse(mutationsText) as { mutations: Mutation[] }

/** Mirrors scripts/contract-receipts.mjs mutate(): one exact, unique replacement. */
function mutate(text: string, from: string, to: string): string {
  const at = text.indexOf(from)
  if (at < 0 || text.indexOf(from, at + 1) >= 0) throw new Error(`mutation target not unique: ${JSON.stringify(from)}`)
  return text.slice(0, at) + to + text.slice(at + from.length)
}

const scenario = (name: string): Scenario => {
  const s = receipts.scenarios.find((x) => x.scenario === name || x.scenario.startsWith(name))
  if (s === undefined) throw new Error(`no receipt scenario ${name}`)
  return s
}

/** The wire facts the production schemas imply: every listed field non-null, optional unless required. */
const fact = (name: string, optional = false): Wire => ({ name, nullable: false, optional })
function wireOf(fields: readonly string[], required: readonly string[], prefix = ''): Record<string, Wire> {
  return Object.fromEntries(fields.map((f) => [`${prefix}${f}`, fact(f, !required.includes(f))]))
}
const EXPECTED: Record<string, Spec> = {
  [REQUEST]: { fields: [...UPLOAD_URL_REQUEST_FIELDS], wire: wireOf(UPLOAD_URL_REQUEST_FIELDS, UPLOAD_URL_REQUEST_REQUIRED) },
  [RESPONSE]: {
    fields: [...UPLOAD_URL_RESPONSE_FIELDS],
    wire: { ...wireOf(UPLOAD_URL_RESPONSE_FIELDS, UPLOAD_URL_RESPONSE_FIELDS), ...wireOf(UPLOAD_HEADERS_REQUIRED, UPLOAD_HEADERS_REQUIRED, 'uploadHeaders.') },
  },
  [BLOB_PUT]: { fields: [...UPLOAD_HEADERS_REQUIRED], wire: wireOf(UPLOAD_HEADERS_REQUIRED, UPLOAD_HEADERS_REQUIRED) },
  [DOWNLOAD]: { fields: [...DOWNLOAD_URL_RESPONSE_FIELDS], wire: wireOf(DOWNLOAD_URL_RESPONSE_FIELDS, DOWNLOAD_URL_RESPONSE_FIELDS) },
}

describe('server attachment contracts: receipts (contract_gate.py on an isolated store)', () => {
  it('were taken on this exact proposal, fixtures and mutations, and every scenario held', () => {
    expect(receipts.ticket).toBe(TICKET)
    expect(receipts.allPass).toBe(true)
    expect(receipts.assignedNames).toEqual(NAMES)
    expect(receipts.consumedNames).toEqual([])
    expect(receipts.referencedFiles).toEqual([])
    expect(receipts.producerProposal, 're-run npm run contract:attachment-receipts').toEqual({ record: PROPOSAL, sha256: sha256(proposalText) })
    expect(receipts.mutationsFile).toEqual({ record: 'test/contracts/attachment-mutations.json', sha256: sha256(mutationsText) })
    expect(receipts.consumerFixtures).toEqual(CONSUMERS.map((key, i) => ({
      key, coverage: 'expectation-fixture', record: FIXTURES[i], sha256: sha256(read(FIXTURES[i] ?? '')),
    })))
    expect(receipts.sourceRevision).toMatch(/^[0-9a-f]{40}$/)
    expect(proposalText).toContain(receipts.sourceRevision)
    expect(receiptsText).not.toMatch(/\/Users\/|\/home\/|\/private\/|\/var\/folders\//)
  })

  it('the proposal exposes exactly the four assigned names, all mock, and depends on nothing', () => {
    const exposed = [...proposalText.matchAll(/^- name: (\S+)\n {2}type: (\S+)$/gm)].map((m) => [m[1], m[2]])
    expect(exposed).toEqual(NAMES.map((n) => [n, 'mock']))
    expect(proposalText).toMatch(/^key: MSGR-1\.15-SERVER$/m)
    expect(proposalText).toMatch(/^dependsOn: \[\]\n$/m)
  })

  it('the lane resolved this producer for every name and both expectation fixtures as its only consumers', () => {
    for (const name of NAMES) {
      expect(receipts.resolved[name]?.producers.map((p) => p.key), name).toEqual([TICKET])
      expect(receipts.resolved[name]?.consumers.map((c) => c.key), name).toEqual(CONSUMERS)
    }
    expect(receipts.uncoveredNames).toEqual([])
    expect(receipts.registeredStoreConsumers).toEqual([])
  })

  it('the lane-parsed proposal equals the production schema constants, and each fixture asserts the same facts', () => {
    expect(UPLOAD_HEADERS_REQUIRED).toEqual(['content-length'])
    for (const name of NAMES) {
      const producer = receipts.resolved[name]?.producers[0]
      expect(producer?.type, name).toBe('mock')
      expect(producer?.spec, name).toEqual(EXPECTED[name])
      for (const consumer of receipts.resolved[name]?.consumers ?? []) {
        expect(consumer.requires, `${consumer.key} ${name}`).toEqual(EXPECTED[name])
      }
    }
  })

  it('the compatible pair passed with the checker seeing all four contracts and both consumers', () => {
    const s = scenario('compatible candidate pair')
    expect(s.exit).toBe(0)
    expect(s.countsAsEvidence).toBe(true)
    expect(s.producer).toMatchObject({ key: TICKET, source: 'candidate-proposal', sha256: sha256(proposalText) })
    expect(s.verdict.contracts).toEqual(NAMES.map((name) => ({ name, type: 'mock' })))
    expect(s.verdict).toMatchObject({ breaking: false, error: false, breaking_consumers: [] })
    for (const name of NAMES) {
      expect(s.consumers[name]?.map((c) => [c.key, c.coverage]), name).toEqual(CONSUMERS.map((k) => [k, 'expectation-fixture']))
      expect(s.verdict.details.some((d) => d.startsWith(`${name}: no consumers`)), name).toBe(false)
    }
  })

  it('every deliberate mutation applies once, is bound to its exact mutant, and fails as expected naming both consumers', () => {
    const kinds = ['required-field removal', 'wire-name mismatch', 'nullable boundary', 'optional boundary', 'unverifiable wire assertion', 'unverifiable: unknown checker type artifact']
    for (const kind of kinds) expect(mutations.some((m) => m.scenario.startsWith(kind)), kind).toBe(true)
    expect(receipts.boundaries['enum']).toMatch(/^none/)
    for (const m of mutations) {
      expect(NAMES, m.scenario).toContain(m.contract)
      const s = scenario(m.scenario)
      expect(s.producer?.sha256, m.scenario).toBe(sha256(mutate(proposalText, m.from, m.to)))
      expect(s.exit, m.scenario).toBe(m.expectedExit)
      expect(s.pass, m.scenario).toBe(true)
      expect(s.countsAsEvidence, m.scenario).toBe(true)
      if (m.expectedExit === 1) {
        expect(s.verdict.breaking_consumers, m.scenario).toEqual(CONSUMERS)
        for (const key of CONSUMERS) expect(s.verdict.details.some((d) => d.startsWith(key)), `${m.scenario} names ${key}`).toBe(true)
      } else {
        expect(m.expectedExit, m.scenario).toBe(2)
        expect(s.verdict, m.scenario).toMatchObject({ error: true, breaking: false })
        expect(s.verdict.details.some((d) => d.startsWith(`${m.contract}: could not run`)), m.scenario).toBe(true)
      }
    }
  })

  it('a zero exit with no consumer, or on a consumer-only record, is recorded as a no-op, never as evidence', () => {
    const none = scenario('no consumer in the store')
    expect(none.exit).toBe(0)
    expect(none.countsAsEvidence).toBe(false)
    for (const name of NAMES) expect(none.verdict.details).toContain(`${name}: no consumers in the store — nothing can break`)
    const consumerOnly = scenario('consumer-only record gated')
    expect(consumerOnly.countsAsEvidence).toBe(false)
    expect(consumerOnly.consumerOnly?.map((c) => [c.key, c.exit, c.verdict.contracts])).toEqual(CONSUMERS.map((k) => [k, 0, []]))
  })

  it('the --publish rehearsal stored the proposal, read it back equal, and touched no fixture or legacy record', () => {
    const s = scenario('publish rehearsal')
    expect(s.exit).toBe(0)
    expect(s.verdict.published).toBe(true)
    expect(s.readBack).toMatchObject({ specEqualsProposal: true, candidateFixturePublished: false, legacyRecordsUnchanged: true, copiedFiles: [] })
    expect(s.readBack?.sha256).toMatch(/^[0-9a-f]{64}$/)
  })

  it('reconciles against the untouched legacy MSGR-5.4-ANDROID / MSGR-5.5-IOS records and names the pending consumers', () => {
    for (const legacy of LEGACY) {
      const stored = receipts.isolatedStore.publishedRecords.find((r) => r.file === legacy.record)
      expect(stored?.key, legacy.record).toBe(legacy.key)
      expect(stored?.sha256, legacy.record).toMatch(/^[0-9a-f]{64}$/)
      expect(receipts.reconciledRecords).toContainEqual({ ...legacy, sha256: stored?.sha256 })
    }
    // The legacy names keep their legacy producers (including the duplicate upload-url-request); no server producer joins them.
    expect(receipts.legacyNames['upload-url-request']).toEqual({ producers: ['MSGR-5.4-ANDROID', 'MSGR-5.5-IOS'], consumers: [] })
    for (const n of ['upload-url-response', 'blob-put', 'download-url-response']) {
      expect(receipts.legacyNames[n]?.producers, n).toEqual(['MSGR-5.4-ANDROID'])
    }
    expect(receipts.isolatedStore.publishedRecords.some((r) => r.key === TICKET || CONSUMERS.includes(r.key ?? ''))).toBe(false)
    for (const key of ['MSGR-5.4-ANDROID', 'MSGR-5.5-IOS', ...CONSUMERS]) expect(proposalText, key).toContain(key)
    // The one reported difference: the legacy blob-put spelling, which the checker refuses against the actual consumers.
    expect(proposalText).toContain('blob-put (MSGR-5.4-ANDROID) -> msgr-server-attachment-blob-put-v1: DIFFERS')
    expect(scenario('wire-name mismatch (blob PUT header spelled Content-Length').exit).toBe(1)
  })
})

describe('server attachment contracts through the production schemas, serializer and object stores', () => {
  const PASSWORD = 'device-password-0123456789abcdef'
  const ACI = '7c3f2a0e-1b2c-4d5e-8f90-123456789abc'
  const ID = '3d1c9a7e-5b2f-4c8d-9e0a-1f2b3c4d5e6f'
  const UPLOAD = '/v1/attachments/upload-url'
  const download = (id: string): string => `/v1/attachments/${id}/download-url`
  const authorization = `Basic ${Buffer.from(`${ACI}.1:${PASSWORD}`).toString('base64')}`
  const rejected = { status: 400, code: 'VALIDATION_FAILED' }
  // Never connects: every buildApp request below is refused, or reaches auth, before a store call.
  let idlePool: Pool
  let app: FastifyInstance | undefined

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

  /** POST through the full production app (no database): validation answers before device auth. */
  async function post(payload: unknown): Promise<{ status: number, code: string | undefined }> {
    app = buildApp(testConfig(), { logStream: new LogCapture(), accounts: { pool: idlePool }, objectStore: new InMemoryObjectStore() })
    const res = await app.inject({ method: 'POST', url: UPLOAD, payload: payload as Record<string, unknown> })
    await app.close()
    app = undefined
    return { status: res.statusCode, code: res.statusCode === 400 ? (res.json() as { error: { code: string } }).error.code : undefined }
  }

  const verifier: DeviceVerifier = {
    async verifyDevice(aci, deviceId, password) {
      return aci === ACI && deviceId === 1 && password === PASSWORD ? { kind: 'ok' } : { kind: 'unauthorized' }
    },
    async touchLastSeen() {
      return true
    },
  }

  /** The production attachment routes behind device auth over stub rows, with buildApp's strict ajv. */
  function harness(objects: ObjectStore, known: readonly string[] = [], now?: () => number): FastifyInstance {
    const built = Fastify({ logger: false, ajv: { customOptions: { removeAdditional: false, coerceTypes: false, useDefaults: false } } })
    built.setErrorHandler((error: FastifyError, request, reply) => {
      const status = error.validation === undefined ? 500 : 400
      return reply.status(status).send({ error: { code: status === 400 ? 'VALIDATION_FAILED' : 'INTERNAL', message: error.message, requestId: request.id } })
    })
    void built.register(async (scope) => {
      installDeviceAuth(scope, verifier)
      registerAttachmentRoutes(scope, {
        attachments: { issue: async () => ({ kind: 'issued' }), exists: async (id) => known.includes(id) },
        objects,
        ...(now === undefined ? {} : { now }),
      })
    })
    return built
  }

  it(`${REQUEST}: a body of exactly the contract fields clears validation and reaches the one fixed 401`, async () => {
    expect(UPLOAD_URL_REQUEST_FIELDS).toEqual(UPLOAD_URL_REQUEST_REQUIRED)
    expect((await post(Object.fromEntries(UPLOAD_URL_REQUEST_FIELDS.map((f) => [f, 1])))).status).toBe(401)
    expect((await post({ contentLength: ATTACHMENT_MAX_BYTES })).status).toBe(401)
  })

  it(`${REQUEST}: contentLength absent, null, renamed, out of 1..max or joined by any other key is a 400 VALIDATION_FAILED`, async () => {
    expect(await post({}), 'absent (optional: false)').toEqual(rejected)
    expect(await post({ contentLength: null }), 'null (nullable: false)').toEqual(rejected)
    expect(await post({ content_length: 1 }), 'another wire name').toEqual(rejected)
    expect(await post({ ContentLength: 1 }), 'another case').toEqual(rejected)
    expect(await post({ contentLength: 0 }), 'zero').toEqual(rejected)
    expect(await post({ contentLength: ATTACHMENT_MAX_BYTES + 1 }), 'max + 1').toEqual(rejected)
    expect(await post({ contentLength: '10' }), 'a string').toEqual(rejected)
    expect(await post({ contentLength: 10, contentType: 'image/gif' }), 'additionalProperties: false (no MIME type reaches the relay)').toEqual(rejected)
  })

  it('both routes answer an unauthenticated or wrongly authenticated request with the one fixed 401', async () => {
    app = harness(new InMemoryObjectStore(), [ID])
    const wrong = `Basic ${Buffer.from(`${ACI}.1:not-the-password`).toString('base64')}`
    for (const headers of [{}, { authorization: wrong }]) {
      const up = await app.inject({ method: 'POST', url: UPLOAD, payload: { contentLength: 1 }, headers })
      const down = await app.inject({ method: 'GET', url: download(ID), headers })
      expect(up.statusCode).toBe(401)
      expect(down.statusCode).toBe(401)
      expect(down.body).not.toContain('downloadUrl')
    }
  })

  it(`${RESPONSE}: the serialized 200 carries exactly the contract fields, uploadHeaders exactly content-length = String(contentLength)`, async () => {
    app = harness(new InMemoryObjectStore())
    for (const contentLength of [1, 2 * 1_048_576, ATTACHMENT_MAX_BYTES]) {
      const res = await app.inject({ method: 'POST', url: UPLOAD, payload: { contentLength }, headers: { authorization } })
      expect(res.statusCode).toBe(200)
      const body = res.json() as Record<string, unknown>
      expect(Object.keys(body)).toEqual([...UPLOAD_URL_RESPONSE_FIELDS])
      for (const field of UPLOAD_URL_RESPONSE_FIELDS) expect(body[field], field).not.toBeNull()
      expect(body['uploadHeaders']).toEqual({ [UPLOAD_HEADERS_REQUIRED[0]]: String(contentLength) })
      expect(res.body).toContain('"content-length"')
      expect(res.body).not.toContain('Content-Length')
    }
  })

  it(`${BLOB_PUT}: both stores sign exactly the lowercase content-length the response echoes, and the PUT must match it`, () => {
    const key = attachmentObjectKey(ID)
    const s3 = new S3ObjectStore({ endpoint: 'https://s3.example.test', region: 'eu-west-1', bucket: 'msgr', accessKeyId: 'AKIDEXAMPLE', secretAccessKey: 'test-secret-not-a-real-key' }, { now: () => new Date('2026-10-08T12:00:00Z') })
    const memory = new InMemoryObjectStore()
    for (const store of [s3, memory]) {
      expect(Object.keys(store.signedUploadUrl(key, 10, 3600).headers)).toEqual([...UPLOAD_HEADERS_REQUIRED])
      expect(store.signedUploadUrl(key, 10, 3600).headers['content-length']).toBe('10')
    }
    expect(new URL(s3.signedUploadUrl(key, 10, 3600).url).searchParams.get('X-Amz-SignedHeaders')).toBe('content-length;host')
    const upload = memory.signedUploadUrl(key, 10, 3600)
    expect(memory.putViaUploadUrl(upload.url, Buffer.alloc(11))).toBe('length-mismatch')
    expect(memory.putViaUploadUrl(upload.url, Buffer.alloc(10))).toBe('stored')
  })

  it(`${DOWNLOAD}: 200 is exactly {downloadUrl}, no-store; an unknown or expired id is 404, an unconfigured store 503`, async () => {
    app = harness(new InMemoryObjectStore(), [ID])
    const ok = await app.inject({ method: 'GET', url: download(ID), headers: { authorization } })
    expect(ok.statusCode).toBe(200)
    expect(Object.keys(ok.json() as object)).toEqual([...DOWNLOAD_URL_RESPONSE_FIELDS])
    expect(typeof (ok.json() as { downloadUrl: unknown }).downloadUrl).toBe('string')
    expect(ok.headers['cache-control']).toBe('no-store')
    const missing = await app.inject({ method: 'GET', url: download(ACI), headers: { authorization } })
    expect(missing.statusCode).toBe(404)
    expect((missing.json() as { error: { code: string } }).error.code).toBe('NOT_FOUND')
    expect((await app.inject({ method: 'GET', url: download('not-an-id'), headers: { authorization } })).statusCode).toBe(400)
    await app.close()

    app = harness(new UnconfiguredObjectStore(), [ID])
    for (const req of [{ method: 'GET' as const, url: download(ID) }, { method: 'POST' as const, url: UPLOAD, payload: { contentLength: 1 } }]) {
      const res = await app.inject({ ...req, headers: { authorization } })
      expect(res.statusCode, req.url).toBe(503)
      expect((res.json() as { error: { code: string } }).error.code, req.url).toBe('UNAVAILABLE')
    }
  })

  it('concurrent upload-url requests: a burst past the hourly budget gets exactly 100 contract bodies and the rest 429', async () => {
    const t = Date.UTC(2026, 9, 9, 1, 0, 0)
    app = harness(new InMemoryObjectStore(), [], () => t)
    const burst = await Promise.all(Array.from({ length: ATTACHMENT_UPLOADS_PER_HOUR + 5 }, () =>
      app?.inject({ method: 'POST', url: UPLOAD, payload: { contentLength: 1 }, headers: { authorization } })))
    const ok = burst.filter((r) => r?.statusCode === 200)
    const limited = burst.filter((r) => r?.statusCode === 429)
    expect(ok).toHaveLength(ATTACHMENT_UPLOADS_PER_HOUR)
    expect(limited).toHaveLength(5)
    expect(new Set(ok.map((r) => (r?.json() as { attachmentId: string }).attachmentId)).size).toBe(ATTACHMENT_UPLOADS_PER_HOUR)
    for (const r of limited) expect((r?.json() as { error: { code: string } }).error.code).toBe('RATE_LIMITED')
  })
})

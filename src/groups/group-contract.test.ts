// MSGR-1.14-SERVER: the blackboard proposal contracts/msgr-1-14-server.yaml (three server-owned group
// names) and its retained contract_gate.py receipts (test/contracts/group-receipts.json, written by
// scripts/group-contract-receipts.mjs). The receipts are pinned to the exact proposal, fixture and
// mutation bytes they checked, so editing any of them without re-running
// `npm run contract:group-receipts -- --kit <gantry> --instance <MSGR board>` fails here. The lane-parsed
// contract is pinned to the constants the production fastify schemas are built from, and the mock
// checker's required/non-null/enum facts are carried through those schemas by app.inject probes below.
// Authorization (403), revision (409) and concurrency stay with src/groups/routes.test.ts.
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import pg from 'pg'
import type { Pool } from 'pg'
import type { FastifyInstance } from 'fastify'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { buildApp } from '../server/app.js'
import { LogCapture } from '../testing/log-capture.js'
import { testConfig } from '../testing/fixtures.js'
import { GROUP_PERMISSION_KEYS } from './group-store.js'
import {
  CREATE_GROUP_FIELDS,
  CREATE_GROUP_REQUIRED,
  CREATE_MEMBER_ROLES,
  GROUP_RECORD_FIELDS,
  PATCH_GROUP_FIELDS,
  PATCH_GROUP_REQUIRED,
  PERMISSION_LEVELS,
  ROSTER_MEMBER_ROLES,
} from './routes.js'

const TICKET = 'MSGR-1.14-SERVER'
const CREATE = 'msgr-server-create-group-request-v1'
const PATCH = 'msgr-server-patch-group-request-v1'
const RECORD = 'msgr-server-group-record-response-v1'
const NAMES = [CREATE, PATCH, RECORD]
/** The names MSGR-6.4-ANDROID and MSGR-6.5-IOS are assigned to consume (the store's other registered consumers are in the receipts). */
const CONSUMED = [PATCH, RECORD]
/** MSGR-6.5-IOS has no store record, so only it is still an expectation fixture; MSGR-6.4-ANDROID registered its own. */
const FIXTURE_CONSUMER = 'MSGR-6.5-IOS'
const REGISTERED_CONSUMER = 'MSGR-6.4-ANDROID'
const FIXTURE = 'test/contracts/msgr-6-5-ios.expectation.yaml'
/** MSGR-33.18-SERVER: the one field the producer has that no assigned consumer requires yet. */
const PRODUCER_ONLY = ['blockScreenshotters']
const PROPOSAL = 'contracts/msgr-1-14-server.yaml'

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
  producer: { key: string, source: string, sha256: string }
  consumers: Record<string, Consumer[]>
  verdict: Verdict
  readBack?: { specEqualsProposal: boolean, candidateFixturePublished: boolean, legacyRecordsUnchanged: boolean, sha256: string | null }
}
interface Receipts {
  ticket: string
  sourceRevision: string
  allPass: boolean
  assignedNames: string[]
  consumedNames: string[]
  uncoveredNames: Array<{ name: string, reason: string }>
  producerProposal: { record: string, sha256: string }
  mutationsFile: { record: string, sha256: string }
  consumerFixtures: Consumer[]
  storedProducer: { record: string, sha256: string } | null
  registeredStoreConsumers: Consumer[]
  referencedFiles: unknown[]
  isolatedStore: { publishedRecords: Array<{ file: string, key: string | null, sha256: string }> }
  reconciledRecord: { key: string, record: string, sha256: string | null, names: Record<string, { producers: string[], consumers: string[] }> }
  resolved: Record<string, { consumers: Array<{ key: string, requires: Spec }>, producers: Array<{ key: string, type: string, spec: Spec }> }>
  scenarios: Scenario[]
}

const proposalText = read(PROPOSAL)
const receiptsText = read('test/contracts/group-receipts.json')
const receipts = JSON.parse(receiptsText) as Receipts
const mutationsText = read('test/contracts/group-mutations.json')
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

/** The wire facts the production schemas imply: top-level fields, then the nested member and permission facts. */
function expectedWire(fields: readonly string[], required: readonly string[], roles: readonly string[]): Record<string, Wire> {
  const fact = (name: string, optional = false): Wire => ({ name, nullable: false, optional })
  return {
    ...Object.fromEntries(fields.map((f) => [f, fact(f, !required.includes(f))])),
    'members.aci': fact('aci'),
    'members.role': { ...fact('role'), enum: [...roles] },
    ...Object.fromEntries(GROUP_PERMISSION_KEYS.map((k) => [`permissions.${k}`, { ...fact(k), enum: [...PERMISSION_LEVELS] }])),
  }
}
const EXPECTED: Record<string, Spec> = {
  [CREATE]: { fields: [...CREATE_GROUP_FIELDS], wire: expectedWire(CREATE_GROUP_FIELDS, CREATE_GROUP_REQUIRED, CREATE_MEMBER_ROLES) },
  [PATCH]: { fields: [...PATCH_GROUP_FIELDS], wire: expectedWire(PATCH_GROUP_FIELDS, PATCH_GROUP_REQUIRED, ROSTER_MEMBER_ROLES) },
  [RECORD]: { fields: [...GROUP_RECORD_FIELDS], wire: expectedWire(GROUP_RECORD_FIELDS, GROUP_RECORD_FIELDS, ROSTER_MEMBER_ROLES) },
}

describe('server group contracts: receipts (contract_gate.py on an isolated store)', () => {
  it('were taken on this exact proposal, fixtures and mutations, and every scenario held', () => {
    expect(receipts.ticket).toBe(TICKET)
    expect(receipts.allPass).toBe(true)
    expect(receipts.assignedNames).toEqual(NAMES)
    expect(receipts.consumedNames).toEqual([])
    expect(receipts.referencedFiles).toEqual([])
    expect(receipts.producerProposal, 're-run npm run contract:group-receipts').toEqual({ record: PROPOSAL, sha256: sha256(proposalText) })
    expect(receipts.mutationsFile).toEqual({ record: 'test/contracts/group-mutations.json', sha256: sha256(mutationsText) })
    expect(receipts.consumerFixtures).toEqual([
      { key: FIXTURE_CONSUMER, coverage: 'expectation-fixture', record: FIXTURE, sha256: sha256(read(FIXTURE)) },
    ])
    // A revision of the published record: the receipts name the stored bytes the candidate replaced.
    expect(receipts.storedProducer).toMatchObject({ record: PROPOSAL })
    expect(receipts.storedProducer?.sha256).toMatch(/^[0-9a-f]{64}$/)
    expect(receipts.storedProducer?.sha256).not.toBe(receipts.producerProposal.sha256)
    expect(receipts.sourceRevision).toMatch(/^[0-9a-f]{40}$/)
    expect(proposalText).toContain(receipts.sourceRevision)
    expect(receiptsText).not.toMatch(/\/Users\/|\/home\/|\/private\/|\/var\/folders\//)
  })

  it('the lane resolved this producer for every name and the expectation fixtures for the consumed names only', () => {
    for (const name of NAMES) expect(receipts.resolved[name]?.producers.map((p) => p.key), name).toEqual([TICKET])
    const registered = receipts.registeredStoreConsumers.map((c) => c.key)
    expect(registered).toContain(REGISTERED_CONSUMER)
    expect(registered).not.toContain(FIXTURE_CONSUMER)
    expect(receipts.registeredStoreConsumers.every((c) => c.coverage === 'registered-store' && c.sha256 !== null)).toBe(true)
    for (const name of CONSUMED) {
      const keys = receipts.resolved[name]?.consumers.map((c) => c.key) ?? []
      expect(keys, name).toEqual(expect.arrayContaining([REGISTERED_CONSUMER, FIXTURE_CONSUMER]))
      expect(keys.every((k) => k === FIXTURE_CONSUMER || registered.includes(k)), `${name}: every consumer is the fixture or registered`).toBe(true)
    }
    for (const name of NAMES) {
      const keys = receipts.resolved[name]?.consumers.map((c) => c.key) ?? []
      expect(keys.every((k) => k === FIXTURE_CONSUMER || registered.includes(k)), name).toBe(true)
    }
    expect(receipts.uncoveredNames.map((u) => u.name)).toEqual(NAMES.filter((n) => (receipts.resolved[n]?.consumers.length ?? 0) === 0))
  })

  it('the lane-parsed proposal equals the production schema constants, and each fixture asserts the same facts', () => {
    for (const name of NAMES) {
      const producer = receipts.resolved[name]?.producers[0]
      expect(producer?.type, name).toBe('mock')
      expect(producer?.spec, name).toEqual(EXPECTED[name])
    }
    expect(GROUP_PERMISSION_KEYS).toEqual(['addMembers', 'sendMessages', 'editInfo', 'pinMessages'])
    for (const name of NAMES) {
      const producer = EXPECTED[name]
      for (const consumer of receipts.resolved[name]?.consumers ?? []) {
        // Every consumer is satisfied by a producer superset: nothing it requires is missing.
        expect(producer?.fields, `${consumer.key} ${name}`).toEqual(expect.arrayContaining(consumer.requires.fields))
      }
    }
    // The fixture states every fact but the producer-only one, so the pin cannot silently widen.
    for (const name of CONSUMED) {
      const producer = EXPECTED[name]
      const fixture = receipts.resolved[name]?.consumers.find((c) => c.key === FIXTURE_CONSUMER)
      const { blockScreenshotters: _flag, ...sharedWire } = producer?.wire ?? {}
      expect(fixture?.requires, name).toEqual({ fields: producer?.fields.filter((f) => !PRODUCER_ONLY.includes(f)), wire: sharedWire })
      expect(producer?.fields.filter((f) => !fixture?.requires.fields.includes(f)), name).toEqual(PRODUCER_ONLY)
    }
  })

  it('the compatible pair passed with the checker seeing all three contracts and both consumers', () => {
    const s = scenario('compatible candidate pair')
    expect(s.exit).toBe(0)
    expect(s.countsAsEvidence).toBe(true)
    expect(s.producer).toMatchObject({ key: TICKET, source: 'candidate-proposal', sha256: sha256(proposalText) })
    expect(s.verdict.contracts).toEqual(NAMES.map((name) => ({ name, type: 'mock' })))
    for (const name of CONSUMED) {
      const coverage = new Map(s.consumers[name]?.map((c) => [c.key, c.coverage]))
      expect(coverage.get(FIXTURE_CONSUMER), name).toBe('expectation-fixture')
      expect(coverage.get(REGISTERED_CONSUMER), name).toBe('registered-store')
      expect(s.verdict.details.some((d) => d.startsWith(`${name}: no consumers`)), name).toBe(false)
    }
    expect(s.verdict.details.filter((d) => d.includes('never emits'))).toEqual([])
  })

  it('every deliberate mutation applies once, is bound to its exact mutant, and fails as expected naming the fixture consumer', () => {
    const kinds = ['required-field removal', 'wire-name mismatch', 'nullable boundary', 'optional boundary', 'enum boundary', 'unverifiable']
    for (const kind of kinds) expect(mutations.some((m) => m.scenario.startsWith(kind)), kind).toBe(true)
    for (const m of mutations) {
      expect(CONSUMED, m.scenario).toContain(m.contract)
      const s = scenario(m.scenario)
      expect(s.producer.sha256, m.scenario).toBe(sha256(mutate(proposalText, m.from, m.to)))
      expect(s.exit, m.scenario).toBe(m.expectedExit)
      expect(s.pass, m.scenario).toBe(true)
      if (m.expectedExit === 1) {
        // The fixture asserts every wire fact; a registered consumer breaks only on the facts it asserts.
        const consumers = receipts.resolved[m.contract]?.consumers.map((c) => c.key) ?? []
        expect(s.verdict.breaking_consumers, m.scenario).toContain(FIXTURE_CONSUMER)
        expect(s.verdict.breaking_consumers.every((k) => consumers.includes(k)), m.scenario).toBe(true)
      } else {
        expect(s.exit, 'could-not-run never passes').not.toBe(0)
        expect(s.verdict, m.scenario).toMatchObject({ error: true, breaking: false })
        expect(s.verdict.details.some((d) => d.startsWith(`${m.contract}: could not run`)), m.scenario).toBe(true)
      }
    }
  })

  it('a zero exit with no consumer is recorded as a no-op, never as evidence', () => {
    const s = scenario('no consumer in the store')
    expect(s.exit).toBe(0)
    expect(s.countsAsEvidence).toBe(false)
    for (const name of NAMES) expect(s.verdict.details).toContain(`${name}: no consumers in the store — nothing can break`)
  })

  it('the --publish rehearsal stored the proposal, read it back equal, and touched no fixture or legacy record', () => {
    const s = scenario('publish rehearsal')
    expect(s.exit).toBe(0)
    expect(s.verdict.published).toBe(true)
    expect(s.readBack).toMatchObject({ specEqualsProposal: true, candidateFixturePublished: false, legacyRecordsUnchanged: true })
    expect(s.readBack?.sha256).toMatch(/^[0-9a-f]{64}$/)
  })

  it('reconciles against the untouched legacy MSGR-6.2-ANDROID record and names no producer for the new names there', () => {
    const legacy = receipts.isolatedStore.publishedRecords.find((r) => r.key === 'MSGR-6.2-ANDROID')
    expect(legacy?.sha256).toMatch(/^[0-9a-f]{64}$/)
    expect(receipts.reconciledRecord).toMatchObject({ key: 'MSGR-6.2-ANDROID', record: 'contracts/msgr-6-2-android.yaml', sha256: legacy?.sha256 })
    expect(receipts.reconciledRecord.names['create-group-request']).toEqual({ producers: ['MSGR-6.2-ANDROID'], consumers: [] })
    expect(receipts.reconciledRecord.names['patch-group-request']).toEqual({ producers: ['MSGR-6.2-ANDROID'], consumers: [] })
    const published = receipts.isolatedStore.publishedRecords.map((r) => r.key)
    expect(published).toEqual(expect.arrayContaining([TICKET, REGISTERED_CONSUMER]))
    expect(published).not.toContain(FIXTURE_CONSUMER)
    for (const key of ['MSGR-6.2-ANDROID', REGISTERED_CONSUMER, FIXTURE_CONSUMER]) expect(proposalText, key).toContain(key)
  })
})

describe('server group contracts through the production fastify schemas (no database)', () => {
  // Never connects: every request below is refused, or reaches auth, before a store call.
  let idlePool: Pool
  let app: FastifyInstance
  const id = randomUUID()
  const open = Object.fromEntries(GROUP_PERMISSION_KEYS.map((k) => [k, 'members']))
  const createBody = (): Record<string, unknown> => ({
    members: [{ aci: randomUUID(), role: 'member' }], stateCiphertext: randomBytes(32).toString('base64'), permissions: { ...open }, inviteLinkApproval: true,
    blockScreenshotters: true,
  })
  const patchBody = (): Record<string, unknown> => ({
    revision: 1, members: [{ aci: randomUUID(), role: 'pending' }], permissions: { ...open }, stateCiphertext: randomBytes(32).toString('base64'), inviteLinkApproval: false,
    blockScreenshotters: false,
  })

  beforeAll(() => {
    idlePool = new pg.Pool({ connectionString: 'postgres://nobody@127.0.0.1:1/none' })
    // One app for the whole suite (MSGR-1.14 review nit): building one per request re-registered
    // every route and recompiled every ajv schema ~83 times. The shared app also shares one per-IP
    // token bucket (src/auth/rate-limit.ts) across every inject, and TEST_ENV's 60/min would turn the
    // ~61st expected 400/401 into a 429, so the limit is raised far above this suite's request count.
    app = buildApp(testConfig({ RATE_LIMIT_PER_MIN: '100000' }), { logStream: new LogCapture(), accounts: { pool: idlePool } })
  })
  afterAll(async () => {
    await app.close()
    await idlePool.end()
  })

  async function send(method: 'POST' | 'PATCH', payload: Record<string, unknown>): Promise<{ status: number, code: string | undefined }> {
    const res = await app.inject({ method, url: method === 'POST' ? '/v1/groups' : `/v1/groups/${id}`, payload })
    return { status: res.statusCode, code: res.statusCode === 400 ? (res.json() as { error: { code: string } }).error.code : undefined }
  }
  const rejected = { status: 400, code: 'VALIDATION_FAILED' }
  const cases = [
    ['POST', createBody, CREATE_GROUP_FIELDS, CREATE_GROUP_REQUIRED, CREATE_MEMBER_ROLES],
    ['PATCH', patchBody, PATCH_GROUP_FIELDS, PATCH_GROUP_REQUIRED, ROSTER_MEMBER_ROLES],
  ] as const

  it.each(cases)('%s: a body carrying every contract field clears validation and reaches the one fixed 401', async (method, body, fields) => {
    expect(Object.keys(body())).toEqual([...fields])
    expect((await send(method, body())).status).toBe(401)
  })

  it.each(cases)('%s: each required field absent, and any field null or renamed, is a 400 VALIDATION_FAILED', async (method, body, fields, required) => {
    for (const field of fields) {
      // A PATCH body keeps at least two properties after one is dropped, so minProperties never decides it.
      const { [field]: value, ...without } = body()
      if ((required as readonly string[]).includes(field)) expect(await send(method, without), `${field} absent`).toEqual(rejected)
      else expect((await send(method, without)).status, `${field} absent (optional: true)`).toBe(401)
      expect(await send(method, { ...without, [field]: null }), `${field} null (nullable: false)`).toEqual(rejected)
      expect(await send(method, { ...without, [`${field}X`]: value }), `${field} under another wire name`).toEqual(rejected)
    }
  })

  it.each(cases)('%s: member roles and permission levels are exact, case-sensitive spellings', async (method, body, _fields, _required, roles) => {
    for (const role of roles) {
      expect((await send(method, { ...body(), members: [{ aci: randomUUID(), role }] })).status, role).toBe(401)
    }
    for (const role of ['Admin', 'MEMBER', 'owner', ...(roles.length === 2 ? ['pending'] : [])]) {
      expect(await send(method, { ...body(), members: [{ aci: randomUUID(), role }] }), role).toEqual(rejected)
    }
    for (const key of GROUP_PERMISSION_KEYS) {
      for (const level of PERMISSION_LEVELS) {
        expect((await send(method, { ...body(), permissions: { ...open, [key]: level } })).status, `${key} ${level}`).toBe(401)
      }
      expect(await send(method, { ...body(), permissions: { ...open, [key]: 'ADMINS' } }), `${key} ADMINS`).toEqual(rejected)
      const { [key]: _dropped, ...partial } = open
      expect(await send(method, { ...body(), permissions: partial }), `${key} absent`).toEqual(rejected)
    }
    expect(await send(method, { ...body(), members: [{ role: roles[0] }] }), 'members.aci absent').toEqual(rejected)
    expect(await send(method, { ...body(), members: [{ aci: randomUUID() }] }), 'members.role absent').toEqual(rejected)
    expect(await send(method, { ...body(), unknown: true }), 'additionalProperties: false').toEqual(rejected)
  })

  it('PATCH: revision alone is refused (minProperties 2), as is a revision outside 1..2147483647', async () => {
    expect(await send('PATCH', { revision: 1 })).toEqual(rejected)
    expect(await send('PATCH', { revision: 0, inviteLinkApproval: true })).toEqual(rejected)
    expect(await send('PATCH', { revision: 2_147_483_648, inviteLinkApproval: true })).toEqual(rejected)
    expect((await send('PATCH', { revision: 2_147_483_647, inviteLinkApproval: true })).status).toBe(401)
  })
})

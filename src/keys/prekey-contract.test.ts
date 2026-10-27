// MSGR-1.10-SERVER: the blackboard proposal contracts/msgr-1-10-server.yaml and its retained
// contract_gate.py receipts (test/contracts/receipts.json, written by scripts/contract-receipts.mjs).
// The receipts are pinned to the exact proposal and consumer-fixture bytes they checked, so editing
// either without re-running `npm run contract:receipts -- --kit <gantry> --instance <MSGR board>`
// fails here. The mock checker sees field names and wire facts only; the route tests below carry
// the required/non-null boundary through the production PUT /v1/keys schema.
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import pg from 'pg'
import type { Pool } from 'pg'
import type { FastifyInstance } from 'fastify'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import { buildApp } from '../server/app.js'
import { LogCapture } from '../testing/log-capture.js'
import { testConfig } from '../testing/fixtures.js'
import { loadRetainedPrekeyVectors } from '../testing/prekey-vectors.js'
import { KEY_UPLOAD_FIELDS } from './routes.js'

const TICKET = 'MSGR-1.10-SERVER'
const NAME = 'msgr-prekey-upload-v1'
const CONSUMER = 'MSGR-12.5-DESKTOP'
const FIXTURE = 'test/contracts/msgr-12-5-desktop.expectation.yaml'

const read = (path: string): string => readFileSync(new URL(`../../${path}`, import.meta.url), 'utf8')
const sha256 = (text: string): string => createHash('sha256').update(text).digest('hex')

interface Wire { name: string, nullable: boolean, optional: boolean }
interface Spec { fields: string[], wire: Record<string, Wire> }
interface Mutation { scenario: string, expectedExit: number, from: string, to: string }
interface Verdict { breaking: boolean, breaking_consumers: string[], details: string[], error: boolean, published: boolean, contracts: Array<{ name: string, type: string }> }
interface Scenario {
  scenario: string
  expectedExit: number
  exit: number
  pass: boolean
  countsAsEvidence: boolean
  producer: { key: string, source: string, sha256: string }
  consumers: Array<{ key: string, coverage: string, record: string, sha256: string }>
  verdict: Verdict
  readBack?: { specEqualsProposal: boolean, candidateFixturePublished: boolean, sha256: string | null }
}
interface Receipts {
  ticket: string
  allPass: boolean
  assignedNames: string[]
  consumedNames: string[]
  producerProposal: { record: string, sha256: string }
  consumerFixtures: Array<{ key: string, coverage: string, record: string, sha256: string }>
  registeredStoreConsumers: unknown[]
  citedFiles: Array<{ file: string, sha256: string }>
  resolved: Record<string, { consumers: Array<{ key: string, requires: Spec }>, producers: Array<{ key: string, type: string, spec: Spec }> }>
  scenarios: Scenario[]
}

const proposalText = read('contracts/msgr-1-10-server.yaml')
const receiptsText = read('test/contracts/receipts.json')
const receipts = JSON.parse(receiptsText) as Receipts
const { mutations } = JSON.parse(read('test/contracts/mutations.json')) as { mutations: Mutation[] }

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
const expectedWire = Object.fromEntries(KEY_UPLOAD_FIELDS.map((f) => [f, { name: f, nullable: false, optional: false }]))

describe('msgr-prekey-upload-v1 contract receipts (contract_gate.py on an isolated store)', () => {
  it('were taken on this exact proposal, consumer fixture and cited vectors, and every scenario held', () => {
    expect(receipts.ticket).toBe(TICKET)
    expect(receipts.allPass).toBe(true)
    expect(receipts.assignedNames).toEqual([NAME])
    expect(receipts.consumedNames).toEqual([])
    expect(receipts.producerProposal, 're-run npm run contract:receipts').toEqual({ record: 'contracts/msgr-1-10-server.yaml', sha256: sha256(proposalText) })
    expect(receipts.consumerFixtures).toEqual([{ key: CONSUMER, coverage: 'expectation-fixture', record: FIXTURE, sha256: sha256(read(FIXTURE)) }])
    for (const cited of receipts.citedFiles) expect(cited.sha256, cited.file).toBe(sha256(read(cited.file)))
    expect(receiptsText).not.toMatch(/\/Users\/|\/home\/|\/private\/|\/var\/folders\//)
  })

  it('the lane resolved exactly this producer and the expectation-fixture consumer, and no registered-store consumer is claimed', () => {
    const resolved = receipts.resolved[NAME]
    expect(resolved?.consumers.map((c) => c.key)).toEqual([CONSUMER])
    expect(resolved?.producers.map((p) => p.key)).toEqual([TICKET])
    expect(receipts.registeredStoreConsumers).toEqual([])
  })

  it('the lane-parsed proposal publishes the production field list, each field required and non-null under its own wire name', () => {
    const producer = receipts.resolved[NAME]?.producers[0]
    expect(producer?.type).toBe('mock')
    expect(producer?.spec.fields).toEqual([...KEY_UPLOAD_FIELDS])
    expect(producer?.spec.wire).toEqual(expectedWire)
    const consumer = receipts.resolved[NAME]?.consumers[0]
    expect(consumer?.requires.fields).toEqual([...KEY_UPLOAD_FIELDS])
    expect(consumer?.requires.wire).toEqual(expectedWire)
  })

  it('the compatible pair passed with the checker seeing the consumer', () => {
    const s = scenario('compatible candidate pair')
    expect(s.exit).toBe(0)
    expect(s.countsAsEvidence).toBe(true)
    expect(s.producer).toMatchObject({ key: TICKET, source: 'candidate-proposal', sha256: sha256(proposalText) })
    expect(s.consumers.map((c) => [c.key, c.coverage])).toEqual([[CONSUMER, 'expectation-fixture']])
    expect(s.verdict.contracts).toEqual([{ name: NAME, type: 'mock' }])
    expect(s.verdict.details.some((d) => d.startsWith(`${NAME}: no consumers`))).toBe(false)
  })

  it('every deliberate mutation applies once, is bound to its exact mutant, and fails as expected naming the consumer', () => {
    for (const kind of ['required-field removal', 'wire-name mismatch', 'nullable boundary', 'optional boundary', 'unverifiable']) {
      expect(mutations.some((m) => m.scenario.startsWith(kind)), kind).toBe(true)
    }
    for (const m of mutations) {
      const mutant = mutate(proposalText, m.from, m.to)
      const s = scenario(m.scenario)
      expect(s.producer.sha256, m.scenario).toBe(sha256(mutant))
      expect(s.exit, m.scenario).toBe(m.expectedExit)
      expect(s.pass, m.scenario).toBe(true)
      if (m.expectedExit === 1) expect(s.verdict.breaking_consumers, m.scenario).toEqual([CONSUMER])
      else expect(s.verdict, m.scenario).toMatchObject({ error: true, breaking: false })
    }
  })

  it('a zero exit with no consumer is recorded as a no-op, never as evidence', () => {
    const s = scenario('no consumer in the store')
    expect(s.exit).toBe(0)
    expect(s.countsAsEvidence).toBe(false)
    expect(s.verdict.details).toContain(`${NAME}: no consumers in the store — nothing can break`)
  })

  it('the --publish rehearsal stored the proposal, read it back equal, and never published the fixture', () => {
    const s = scenario('publish rehearsal')
    expect(s.exit).toBe(0)
    expect(s.verdict.published).toBe(true)
    expect(s.readBack).toMatchObject({ specEqualsProposal: true, candidateFixturePublished: false })
    expect(s.readBack?.sha256).toMatch(/^[0-9a-f]{64}$/)
  })
})

describe('msgr-prekey-upload-v1 required/non-null boundaries through the production PUT /v1/keys schema (no database)', () => {
  // Never connects: every request below is refused, or reaches auth, before a store call.
  let idlePool: Pool
  let app: FastifyInstance | undefined
  const body = (): Record<string, unknown> => structuredClone(loadRetainedPrekeyVectors().body) as Record<string, unknown>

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

  async function put(payload: Record<string, unknown>): Promise<{ status: number, code: string | undefined }> {
    app = buildApp(testConfig(), { logStream: new LogCapture(), accounts: { pool: idlePool } })
    const res = await app.inject({ method: 'PUT', url: '/v1/keys', payload })
    await app.close()
    app = undefined
    return { status: res.statusCode, code: res.statusCode === 400 ? (res.json() as { error: { code: string } }).error.code : undefined }
  }

  it('the retained native body carries exactly the contract fields and clears validation to reach auth', async () => {
    expect(Object.keys(body())).toEqual([...KEY_UPLOAD_FIELDS])
    expect((await put(body())).status).toBe(401)
  })

  it.each([...KEY_UPLOAD_FIELDS])('%s absent, null or renamed is a 400 VALIDATION_FAILED', async (field) => {
    const { [field]: value, ...without } = body()
    expect(await put(without), 'absent (optional: false)').toEqual({ status: 400, code: 'VALIDATION_FAILED' })
    expect(await put({ ...without, [field]: null }), 'null (nullable: false)').toEqual({ status: 400, code: 'VALIDATION_FAILED' })
    expect(await put({ ...without, [`${field}X`]: value }), 'another wire name').toEqual({ status: 400, code: 'VALIDATION_FAILED' })
  })
})

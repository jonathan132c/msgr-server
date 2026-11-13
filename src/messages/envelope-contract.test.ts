// MSGR-23.1-SERVER: the blackboard proposal contracts/msgr-23-1-server.yaml (the server-owned envelope type
// vocabulary, story appended) and its retained contract_gate.py receipts (test/contracts/envelope-receipts.json,
// written by scripts/envelope-contract-receipts.mjs). The receipts are pinned to the exact proposal, fixture
// and mutation bytes they checked, so editing any of them without re-running
// `npm run contract:envelope-receipts -- --kit <gantry> --instance <MSGR board>` fails here. The lane-parsed
// enum is pinned to ENVELOPE_TYPES, the header's code/wake/retention table to the live constants, and the
// enum is carried through the production 1:1 and group PUT schemas and the delivered-envelope schema below.
// Storage, expiry and push behavior stay with story.test.ts, message-store.test.ts and the push suites.
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import pg from 'pg'
import type { Pool } from 'pg'
import type { FastifyInstance } from 'fastify'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import { buildApp } from '../server/app.js'
import { LogCapture } from '../testing/log-capture.js'
import { testConfig } from '../testing/fixtures.js'
import { ENVELOPE_STORY, ENVELOPE_TYPES, ENVELOPE_TYPE_CODES } from './envelope-type.js'
import { MESSAGE_TTL_DAYS, STORY_TTL_HOURS, deliveredEnvelopeSchema } from './message-store.js'
import { wakeKindOf } from './routes.js'

const TICKET = 'MSGR-23.1-SERVER'
const NAME = 'msgr-server-envelope-type-v1'
const CONSUMERS = ['MSGR-23.2-ANDROID', 'MSGR-23.3-IOS', 'MSGR-23.4-DESKTOP']
const FIXTURES = [
  'test/contracts/msgr-23-2-android.expectation.yaml',
  'test/contracts/msgr-23-3-ios.expectation.yaml',
  'test/contracts/msgr-23-4-desktop.expectation.yaml',
]
const PROPOSAL = 'contracts/msgr-23-1-server.yaml'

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
  consumerOnly?: Array<{ key: string, exit: number, verdict: Verdict }>
  readBack?: { specEqualsProposal: boolean, candidateFixturePublished: boolean, publishedRecordsUnchanged: boolean, sha256: string | null, copiedFiles: unknown }
}
interface Receipts {
  ticket: string
  sourceRevision: string
  allPass: boolean
  assignedNames: string[]
  consumedNames: string[]
  uncoveredNames: unknown[]
  boundaries: Record<string, string>
  producerProposal: { record: string, sha256: string }
  mutationsFile: { record: string, sha256: string }
  consumerFixtures: Consumer[]
  registeredStoreConsumers: unknown[]
  referencedFiles: unknown[]
  isolatedStore: { publishedRecords: Array<{ file: string, key: string | null, sha256: string }> }
  resolved: Record<string, { consumers: Array<{ key: string, requires: Spec }>, producers: Array<{ key: string, type: string, spec: Spec }> }>
  scenarios: Scenario[]
}

const proposalText = read(PROPOSAL)
const receiptsText = read('test/contracts/envelope-receipts.json')
const receipts = JSON.parse(receiptsText) as Receipts
const mutationsText = read('test/contracts/envelope-mutations.json')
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

/** The spec the production constants imply: one required, non-null `type` whose enum is ENVELOPE_TYPES. */
const EXPECTED: Spec = { fields: ['type'], wire: { type: { name: 'type', nullable: false, optional: false, enum: [...ENVELOPE_TYPES] } } }

describe('server envelope type contract: receipts (contract_gate.py on an isolated store)', () => {
  it('were taken on this exact proposal, fixtures and mutations, and every scenario held', () => {
    expect(receipts.ticket).toBe(TICKET)
    expect(receipts.allPass).toBe(true)
    expect(receipts.assignedNames).toEqual([NAME])
    expect(receipts.consumedNames).toEqual([])
    expect(receipts.referencedFiles).toEqual([])
    expect(receipts.producerProposal, 're-run npm run contract:envelope-receipts').toEqual({ record: PROPOSAL, sha256: sha256(proposalText) })
    expect(receipts.mutationsFile).toEqual({ record: 'test/contracts/envelope-mutations.json', sha256: sha256(mutationsText) })
    expect(receipts.consumerFixtures).toEqual(CONSUMERS.map((key, i) => ({
      key, coverage: 'expectation-fixture', record: FIXTURES[i], sha256: sha256(read(FIXTURES[i] ?? '')),
    })))
    expect(receipts.sourceRevision).toMatch(/^[0-9a-f]{40}$/)
    expect(proposalText).toContain(receipts.sourceRevision)
    expect(receiptsText).not.toMatch(/\/Users\/|\/home\/|\/private\/|\/var\/folders\//)
  })

  it('the proposal exposes exactly the one assigned name, mock, and depends on nothing', () => {
    const exposed = [...proposalText.matchAll(/^- name: (\S+)\n {2}type: (\S+)$/gm)].map((m) => [m[1], m[2]])
    expect(exposed).toEqual([[NAME, 'mock']])
    expect(proposalText).toMatch(/^key: MSGR-23\.1-SERVER$/m)
    expect(proposalText).toMatch(/^dependsOn: \[\]\n$/m)
  })

  it('the lane resolved this producer and the three expectation fixtures as its only consumers', () => {
    expect(receipts.resolved[NAME]?.producers.map((p) => p.key)).toEqual([TICKET])
    expect(receipts.resolved[NAME]?.consumers.map((c) => c.key)).toEqual(CONSUMERS)
    expect(receipts.uncoveredNames).toEqual([])
    expect(receipts.registeredStoreConsumers).toEqual([])
    expect(receipts.isolatedStore.publishedRecords.some((r) => r.key === TICKET || CONSUMERS.includes(r.key ?? ''))).toBe(false)
  })

  it('the lane-parsed enum is ENVELOPE_TYPES, story last, and each fixture asserts the same facts', () => {
    expect(ENVELOPE_TYPES.at(-1)).toBe(ENVELOPE_STORY)
    const producer = receipts.resolved[NAME]?.producers[0]
    expect(producer?.type).toBe('mock')
    expect(producer?.spec).toEqual(EXPECTED)
    for (const consumer of receipts.resolved[NAME]?.consumers ?? []) expect(consumer.requires, consumer.key).toEqual(EXPECTED)
  })

  it('the compatible pair passed with the checker seeing the contract and all three consumers', () => {
    const s = scenario('compatible candidate pair')
    expect(s.exit).toBe(0)
    expect(s.countsAsEvidence).toBe(true)
    expect(s.producer).toMatchObject({ key: TICKET, source: 'candidate-proposal', sha256: sha256(proposalText) })
    expect(s.verdict.contracts).toEqual([{ name: NAME, type: 'mock' }])
    expect(s.verdict).toMatchObject({ breaking: false, error: false, breaking_consumers: [] })
    expect(s.consumers[NAME]?.map((c) => [c.key, c.coverage])).toEqual(CONSUMERS.map((k) => [k, 'expectation-fixture']))
    expect(s.verdict.details.some((d) => d.startsWith(`${NAME}: no consumers`))).toBe(false)
  })

  it('every deliberate mutation applies once, is bound to its exact mutant, and fails as expected naming every consumer', () => {
    const kinds = ['enum boundary (story emitted as Story', 'enum boundary (producer also emits stories', 'required-field removal', 'wire-name mismatch', 'nullable boundary', 'optional boundary', 'unverifiable wire assertion', 'unverifiable: unknown checker type artifact']
    for (const kind of kinds) expect(mutations.some((m) => m.scenario.startsWith(kind)), kind).toBe(true)
    expect(receipts.boundaries['enum']).toMatch(/^exercised/)
    for (const m of mutations) {
      expect(m.contract, m.scenario).toBe(NAME)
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
    expect(none.verdict.details).toContain(`${NAME}: no consumers in the store — nothing can break`)
    const consumerOnly = scenario('consumer-only record gated')
    expect(consumerOnly.countsAsEvidence).toBe(false)
    expect(consumerOnly.consumerOnly?.map((c) => [c.key, c.exit, c.verdict.contracts])).toEqual(CONSUMERS.map((k) => [k, 0, []]))
  })

  it('the --publish rehearsal stored the proposal, read it back equal, and touched no fixture or published record', () => {
    const s = scenario('publish rehearsal')
    expect(s.exit).toBe(0)
    expect(s.verdict.published).toBe(true)
    expect(s.readBack).toMatchObject({ specEqualsProposal: true, candidateFixturePublished: false, publishedRecordsUnchanged: true, copiedFiles: [] })
    expect(s.readBack?.sha256).toMatch(/^[0-9a-f]{64}$/)
  })

  it('the header table states each type\'s persisted code, wake kind and retention exactly as the code does', () => {
    for (const type of ENVELOPE_TYPES) {
      const retention = type === ENVELOPE_STORY ? `${STORY_TTL_HOURS} hours` : `${MESSAGE_TTL_DAYS} days`
      const row = `#   ${type.padEnd(12)}${String(ENVELOPE_TYPE_CODES[type]).padEnd(6)}${wakeKindOf({ type }).padEnd(12)}${retention}\n`
      expect(proposalText, type).toContain(row)
    }
    expect(proposalText).toContain('#   story       7     ordinary    24 hours\n')
    for (const key of CONSUMERS) expect(proposalText, key).toContain(key)
  })
})

describe('server envelope type contract through the production schemas (no database)', () => {
  const ACI = '7c3f2a0e-1b2c-4d5e-8f90-123456789abc'
  const GROUP = '3d1c9a7e-5b2f-4c8d-9e0a-1f2b3c4d5e6f'
  // Never connects: every request below is refused, or reaches device auth, before a store call.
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

  async function status(url: string, item: Record<string, unknown>): Promise<number> {
    app ??= buildApp(testConfig(), { logStream: new LogCapture(), accounts: { pool: idlePool } })
    const payload = { timestamp: 1, messages: [{ destinationDeviceId: 1, destinationRegistrationId: 1, content: 'AAAA', ...item }] }
    return (await app.inject({ method: 'PUT', url, payload })).statusCode
  }

  const routes = [
    ['PUT /v1/messages/:aci', `/v1/messages/${ACI}`, {}],
    ['PUT /v1/groups/:id/messages', `/v1/groups/${GROUP}/messages`, { destinationAci: ACI }],
  ] as const

  it.each(routes)('%s: every contract spelling clears validation (the one fixed 401)', async (_route, url, extra) => {
    for (const type of ENVELOPE_TYPES) expect(await status(url, { ...extra, type }), type).toBe(401)
  })

  it.each(routes)('%s: stories, Story, a null or an absent type is a 400', async (_route, url, extra) => {
    expect(await status(url, { ...extra, type: 'stories' })).toBe(400)
    expect(await status(url, { ...extra, type: 'Story' })).toBe(400)
    expect(await status(url, { ...extra, type: null })).toBe(400)
    expect(await status(url, { ...extra })).toBe(400)
  })

  it('the delivered envelope (GET item, WebSocket frame) requires type and emits exactly the contract enum', () => {
    expect(deliveredEnvelopeSchema.required).toContain('type')
    expect(deliveredEnvelopeSchema.properties.type).toEqual({ type: 'string', enum: [...ENVELOPE_TYPES] })
  })
})

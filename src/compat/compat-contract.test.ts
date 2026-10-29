// MSGR-1.11-SERVER: the blackboard proposal contracts/msgr-1-11-server.yaml and its retained
// contract_gate.py receipts (test/contracts/receipts-1-11.json, written by
// scripts/contract-receipts-1-11.mjs). The receipts are pinned to the exact proposal, consumer-fixture
// and vector bytes they checked, so editing any of them without re-running
// `node scripts/contract-receipts-1-11.mjs --kit <gantry> --instance <MSGR board>` fails here. The
// lane-parsed proposal is also checked against the production encoder's real output, so the yaml cannot
// drift from src/compat/policy.ts. The mock checker sees field names and wire facts only; status,
// ordering, auth and downgrade refusal are pinned by policy/http-gate/websocket-compat tests.
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { CLIENT_HEADER, INCOMPATIBLE_CODE, PROTOCOL_HEADER, compatRefusal } from './policy.js'

const TICKET = 'MSGR-1.11-SERVER'
const NAME = 'msgr-protocol-compatibility-v1'
const CONSUMERS = ['MSGR-12.12-DESKTOP', 'MSGR-16.13-DESKTOP']
const FIXTURES = ['test/contracts/msgr-12-12-desktop.expectation.yaml', 'test/contracts/msgr-16-13-desktop.expectation.yaml']

const read = (path: string): string => readFileSync(new URL(`../../${path}`, import.meta.url), 'utf8')
const sha256 = (text: string): string => createHash('sha256').update(text).digest('hex')

interface Wire { name: string, nullable?: boolean, optional?: boolean, enum?: string[] }
interface Spec { fields: string[], wire: Record<string, Wire> }
interface Mutation { scenario: string, expectedExit: number, breaking: string[], target?: string, from: string, to: string }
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

const proposalText = read('contracts/msgr-1-11-server.yaml')
const receiptsText = read('test/contracts/receipts-1-11.json')
const receipts = JSON.parse(receiptsText) as Receipts
const { mutations } = JSON.parse(read('test/contracts/mutations-1-11.json')) as { mutations: Mutation[] }

/** Mirrors scripts/contract-receipts-1-11.mjs mutate(): one exact, unique replacement. */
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

/** Every leaf path of a JSON object, e.g. error.code. */
function leafPaths(value: unknown, prefix = ''): string[] {
  if (typeof value !== 'object' || value === null) return [prefix]
  return Object.entries(value).flatMap(([key, child]) => leafPaths(child, prefix === '' ? key : `${prefix}.${key}`))
}

describe('msgr-protocol-compatibility-v1 contract receipts (contract_gate.py on an isolated store)', () => {
  it('were taken on this exact proposal, both consumer fixtures and the cited vectors, and every scenario held', () => {
    expect(receipts.ticket).toBe(TICKET)
    expect(receipts.allPass).toBe(true)
    expect(receipts.assignedNames).toEqual([NAME])
    expect(receipts.consumedNames).toEqual([])
    expect(receipts.producerProposal, 're-run scripts/contract-receipts-1-11.mjs').toEqual({ record: 'contracts/msgr-1-11-server.yaml', sha256: sha256(proposalText) })
    expect(receipts.consumerFixtures).toEqual(CONSUMERS.map((key, i) => ({ key, coverage: 'expectation-fixture', record: FIXTURES[i], sha256: sha256(read(FIXTURES[i] ?? '')) })))
    expect(receipts.citedFiles.map((c) => c.file)).toEqual(['src/compat/compat-vectors.json'])
    for (const cited of receipts.citedFiles) expect(cited.sha256, cited.file).toBe(sha256(read(cited.file)))
    expect(receiptsText).not.toMatch(/\/Users\/|\/home\/|\/private\/|\/var\/folders\//)
  })

  it('the lane resolved exactly this producer and both expectation-fixture consumers, and no registered-store consumer is claimed', () => {
    const resolved = receipts.resolved[NAME]
    expect(resolved?.consumers.map((c) => c.key).sort()).toEqual(CONSUMERS)
    expect(resolved?.producers.map((p) => p.key)).toEqual([TICKET])
    expect(receipts.registeredStoreConsumers).toEqual([])
  })

  it('the lane-parsed proposal matches the production encoder: every body path, serialized name, nullability and the exact code', () => {
    const spec = receipts.resolved[NAME]?.producers[0]?.spec
    expect(receipts.resolved[NAME]?.producers[0]?.type).toBe('mock')
    const withUrl = compatRefusal({ kind: 'incompatible', protocol: 0 }, { minProtocol: 1, maxProtocol: 1, updateUrl: 'https://u.example.test/' }, 'r')
    const withoutUrl = compatRefusal({ kind: 'incompatible', protocol: 0 }, { minProtocol: 1, maxProtocol: 1, updateUrl: null }, 'r')
    const paths = leafPaths(withUrl?.body)
    expect(spec?.fields).toEqual([PROTOCOL_HEADER, CLIENT_HEADER, ...paths])
    for (const path of paths) {
      const wire = spec?.wire[path]
      expect(wire?.name, path).toBe(path.split('.').pop())
      expect(wire?.optional, path).toBe(false)
      // nullable exactly where the encoder can emit null: updateUrl with no configured destination.
      const nullable = path.split('.').reduce<unknown>((at, key) => (at as Record<string, unknown>)[key], withoutUrl?.body) === null
      expect(wire?.nullable, path).toBe(nullable)
    }
    expect(spec?.wire['compat.updateUrl']?.nullable).toBe(true)
    expect(spec?.wire['error.code']?.enum).toEqual([INCOMPATIBLE_CODE])
    for (const header of [PROTOCOL_HEADER, CLIENT_HEADER]) expect(spec?.wire[header]).toEqual({ name: header, nullable: false, optional: true })
  })

  it('the compatible pair passed with the checker seeing both consumers', () => {
    const s = scenario('compatible candidate pair')
    expect(s.exit).toBe(0)
    expect(s.countsAsEvidence).toBe(true)
    expect(s.producer).toMatchObject({ key: TICKET, source: 'candidate-proposal', sha256: sha256(proposalText) })
    expect(s.consumers.map((c) => [c.key, c.coverage]).sort()).toEqual(CONSUMERS.map((key) => [key, 'expectation-fixture']))
    expect(s.verdict.contracts).toEqual([{ name: NAME, type: 'mock' }])
    expect(s.verdict.details.some((d) => d.startsWith(`${NAME}: no consumers`))).toBe(false)
  })

  it('every deliberate mutation applies once, is bound to its exact mutant, and fails as expected naming the consumers', () => {
    for (const kind of ['required-field removal', 'wire-name mismatch', 'enum boundary', 'nullable boundary (acceptedMax', 'nullable boundary (updateUrl', 'optional boundary', 'unverifiable']) {
      expect(mutations.some((m) => m.scenario.startsWith(kind)), kind).toBe(true)
    }
    for (const m of mutations) {
      const s = scenario(m.scenario)
      if (m.target === undefined) {
        expect(s.producer.sha256, m.scenario).toBe(sha256(mutate(proposalText, m.from, m.to)))
      } else {
        const fixture = FIXTURES[CONSUMERS.indexOf(m.target)] ?? ''
        expect(s.producer.sha256, m.scenario).toBe(sha256(proposalText))
        expect(s.consumers.find((c) => c.key === m.target)?.sha256, m.scenario).toBe(sha256(mutate(read(fixture), m.from, m.to)))
      }
      expect(s.exit, m.scenario).toBe(m.expectedExit)
      expect(s.pass, m.scenario).toBe(true)
      if (m.expectedExit === 1) expect([...s.verdict.breaking_consumers].sort(), m.scenario).toEqual([...m.breaking].sort())
      else expect(s.verdict, m.scenario).toMatchObject({ error: true, breaking: false })
    }
  })

  it('a zero exit with no consumer is recorded as a no-op, never as evidence', () => {
    const s = scenario('no consumer in the store')
    expect(s.exit).toBe(0)
    expect(s.countsAsEvidence).toBe(false)
    expect(s.verdict.details).toContain(`${NAME}: no consumers in the store — nothing can break`)
  })

  it('the --publish rehearsal stored the proposal, read it back equal, and never published a fixture', () => {
    const s = scenario('publish rehearsal')
    expect(s.exit).toBe(0)
    expect(s.verdict.published).toBe(true)
    expect(s.readBack).toMatchObject({ specEqualsProposal: true, candidateFixturePublished: false })
    expect(s.readBack?.sha256).toMatch(/^[0-9a-f]{64}$/)
  })
})

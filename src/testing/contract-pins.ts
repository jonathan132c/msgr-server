import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import Fastify from 'fastify'
import type { FastifyInstance } from 'fastify'

// Test support only (no *.test.ts suffix, so vitest never collects it as a suite). Shared by the
// MSGR-1.13-SERVER contract tests (src/profiles/profile-contract.test.ts and
// src/discovery/discovery-contract.test.ts). They pin test/contracts/receipts-msgr-1-13.json to the
// proposal and fixture bytes, and derive the expected field/wire maps from the live route schemas.

/** One wire fact set, as the run-ticket-lane mock checker reads it. */
export interface Wire {
  name: string
  nullable?: boolean
  optional?: boolean
}

/** A mock contract spec (exposes[].spec) or a consumer's requires. */
export interface Spec {
  fields: string[]
  wire: Record<string, Wire>
}

export interface Mutation {
  scenario: string
  name: string
  expectedExit: number
  consumers: string[]
  from: string
  to: string
}

export interface Verdict {
  breaking: boolean
  breaking_consumers: string[]
  details: string[]
  error: boolean
  published: boolean
  contracts: Array<{ name: string, type: string }>
}

export interface CoveredConsumer {
  key: string
  coverage: string
  record: string | null
  sha256: string | null
}

export interface Scenario {
  scenario: string
  name?: string
  expectedExit: number
  exit: number
  pass: boolean
  countsAsEvidence: boolean
  producer: { key: string, source: string, sha256: string }
  consumers: Record<string, CoveredConsumer[]>
  verdict: Verdict
  readBack?: { specEqualsProposal: boolean, candidateFixturePublished: boolean, sha256: string | null }
}

export interface Receipts {
  ticket: string
  generatedBy: string
  allPass: boolean
  assignedNames: string[]
  consumedNames: string[]
  engine: Array<{ file: string, sha256: string }>
  producerProposal: { record: string, sha256: string }
  consumerFixtures: CoveredConsumer[]
  /** The published record the candidate proposal revises (null on a first publication). */
  storedProducer?: { record: string, sha256: string } | null
  registeredStoreConsumers: CoveredConsumer[]
  legacyRecords: Array<{ key: string, record: string, sha256: string | null }>
  resolved: Record<string, { consumers: Array<{ key: string, requires: Spec }>, producers: Array<{ key: string, type: string, spec: Spec }> }>
  scenarios: Scenario[]
}

/** A file under the repository root, as text. */
export const readRepoFile = (path: string): string => readFileSync(new URL(`../../${path}`, import.meta.url), 'utf8')

export const sha256 = (text: string): string => createHash('sha256').update(text).digest('hex')

/** Mirrors scripts/contract-receipts.mjs mutate() (re-exported by contract-receipts-lib.mjs): one exact, unique replacement. */
export function mutate(text: string, from: string, to: string): string {
  const at = text.indexOf(from)
  if (at < 0 || text.indexOf(from, at + 1) >= 0) throw new Error(`mutation target not unique: ${JSON.stringify(from)}`)
  return text.slice(0, at) + to + text.slice(at + from.length)
}

/** The ticket, its proposal and the two expectation fixtures the MSGR-1.13 receipts were taken on. */
export const MSGR_1_13 = Object.freeze({
  ticket: 'MSGR-1.13-SERVER',
  proposal: 'contracts/msgr-1-13-server.yaml',
  receipts: 'test/contracts/receipts-msgr-1-13.json',
  mutations: 'test/contracts/mutations-msgr-1-13.json',
  pendingIos: 'MSGR-2.15-IOS',
  pendingIosFixture: 'test/contracts/msgr-2-15-ios.expectation.yaml',
  legacy: 'LEGACY-MSGR-2.8-ANDROID-2.9-IOS',
  legacyFixture: 'test/contracts/legacy-mobile.expectation.yaml',
})

/** Read the retained receipts and mutations. The receipts throw a clear error when they were never generated. */
export function loadMsgr113(): { proposalText: string, receiptsText: string, receipts: Receipts, mutations: Mutation[] } {
  const proposalText = readRepoFile(MSGR_1_13.proposal)
  const receiptsText = readRepoFile(MSGR_1_13.receipts)
  const { mutations } = JSON.parse(readRepoFile(MSGR_1_13.mutations)) as { mutations: Mutation[] }
  return { proposalText, receiptsText, receipts: JSON.parse(receiptsText) as Receipts, mutations }
}

/** One receipt scenario by exact name or prefix. */
export function scenarioOf(receipts: Receipts, name: string): Scenario {
  const s = receipts.scenarios.find((x) => x.scenario === name || x.scenario.startsWith(name))
  if (s === undefined) throw new Error(`no receipt scenario ${name}`)
  return s
}

interface JsonSchema {
  type?: string | string[]
  nullable?: boolean
  required?: string[]
  properties?: Record<string, JsonSchema>
  items?: JsonSchema
}

function walk(schema: JsonSchema, prefix: string, wire: Record<string, Wire>): void {
  const required = schema.required ?? []
  for (const [key, prop] of Object.entries(schema.properties ?? {})) {
    const nullable = prop.nullable === true || prop.type === 'null' || (Array.isArray(prop.type) && prop.type.includes('null'))
    wire[`${prefix}${key}`] = { name: key, nullable, optional: !required.includes(key) }
    // Nested objects, and objects inside arrays, publish dotted keys (uploadHeaders.content-length, matches.aci).
    const inner = prop.type === 'array' ? prop.items : prop
    if (inner?.properties !== undefined) walk(inner, `${prefix}${key}.`, wire)
  }
}

/** The mock-contract spec a fastify JSON schema implies: top-level fields, and wire facts for every (nested) property. */
export function specFromSchema(schema: unknown): Spec {
  const s = schema as JsonSchema
  const wire: Record<string, Wire> = {}
  walk(s, '', wire)
  return { fields: Object.keys(s.properties ?? {}), wire }
}

/** The body and response schemas of every route `register` declares, keyed `METHOD url`. */
export async function captureRouteSchemas(register: (scope: FastifyInstance) => void): Promise<Map<string, { body?: unknown, response?: Record<string, unknown> }>> {
  const app = Fastify({ logger: false })
  const schemas = new Map<string, { body?: unknown, response?: Record<string, unknown> }>()
  app.addHook('onRoute', (route) => {
    const methods = Array.isArray(route.method) ? route.method : [route.method]
    for (const method of methods) schemas.set(`${method} ${route.url}`, (route.schema ?? {}) as { body?: unknown, response?: Record<string, unknown> })
  })
  register(app)
  await app.ready()
  await app.close()
  return schemas
}

// MSGR-1.12-SERVER: the blackboard proposal contracts/msgr-1-12-server.yaml (eight server-owned secure-backup
// names) and its retained contract_gate.py receipts (test/contracts/backup-receipts.json, written by
// scripts/backup-contract-receipts.mjs). The receipts are pinned to the exact proposal, fixture and mutation
// bytes they checked, so editing any of them without re-running
// `npm run contract:backup-receipts -- --kit <gantry> --instance <MSGR board>` fails here. The lane-parsed
// contract is pinned to the constants the production fastify schemas are built from (src/backups/routes.ts,
// src/backups/signature.ts); each required/optional/non-null/enum/wire-name fact, plus the runtime facts the
// mock checker cannot see (signature, timestamp window, caps, omission vs null, 401 vs 404), is carried
// through the real routes by src/backups/backup-contract-probes.test.ts. The database path stays with
// src/backups/routes.test.ts. (Not contract.test.ts: that is the recovery-key HKDF vector suite.)
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import {
  BACKUP_AUTH_REQUEST_FIELDS,
  BACKUP_INFO_RESPONSE_FIELDS,
  BACKUP_INFO_RESPONSE_REQUIRED,
  BACKUP_MEDIA_DOWNLOAD_URL_RESPONSE_FIELDS,
  BACKUP_MEDIA_UPLOAD_URL_REQUEST_FIELDS,
  BACKUP_SIGNED_HEADER_FIELDS,
  BACKUP_TIER_REQUEST_FIELDS,
  BACKUP_TIER_REQUEST_REQUIRED,
  BACKUP_TIER_VALUES,
  BACKUP_UPLOAD_HEADERS_REQUIRED,
  BACKUP_UPLOAD_URL_REQUEST_FIELDS,
  BACKUP_UPLOAD_URL_RESPONSE_FIELDS,
} from './routes.js'
import { BACKUP_ID_HEADER, BACKUP_SIGNATURE_HEADER, BACKUP_TIMESTAMP_HEADER } from './signature.js'

const TICKET = 'MSGR-1.12-SERVER'
const AUTH_V1 = 'msgr-server-backups-auth-v1'
const UPLOAD_URL_V1 = 'msgr-server-backups-upload-url-v1'
const UPLOAD_URL_RESPONSE_V1 = 'msgr-server-backups-upload-url-response-v1'
const MEDIA_UPLOAD_URL_V1 = 'msgr-server-backups-media-upload-url-v1'
const MEDIA_DOWNLOAD_URL_RESPONSE_V1 = 'msgr-server-backups-media-download-url-response-v1'
const INFO_RESPONSE_V1 = 'msgr-server-backups-info-response-v1'
const TIER_V1 = 'msgr-server-backups-tier-v1'
const DELETE_V1 = 'msgr-server-backups-delete-v1'
const NAMES = [AUTH_V1, UPLOAD_URL_V1, UPLOAD_URL_RESPONSE_V1, MEDIA_UPLOAD_URL_V1, MEDIA_DOWNLOAD_URL_RESPONSE_V1, INFO_RESPONSE_V1, TIER_V1, DELETE_V1]
const CONSUMERS = ['MSGR-9.4-IOS', 'MSGR-9.5-IOS', 'MSGR-9.6-IOS', 'MSGR-9.7-IOS']
const FIXTURES = CONSUMERS.map((key) => `test/contracts/${key.toLowerCase().replace(/\./g, '-')}.expectation.yaml`)
/** Each pending consumer's blackboard dependsOn assignment, per server name. */
const CONSUMERS_OF: Record<string, string[]> = {
  [AUTH_V1]: ['MSGR-9.4-IOS'],
  [UPLOAD_URL_V1]: ['MSGR-9.4-IOS'],
  [UPLOAD_URL_RESPONSE_V1]: ['MSGR-9.4-IOS', 'MSGR-9.5-IOS'],
  [MEDIA_UPLOAD_URL_V1]: ['MSGR-9.5-IOS'],
  [MEDIA_DOWNLOAD_URL_RESPONSE_V1]: ['MSGR-9.6-IOS'],
  [INFO_RESPONSE_V1]: ['MSGR-9.6-IOS', 'MSGR-9.7-IOS'],
  [TIER_V1]: ['MSGR-9.5-IOS'],
  [DELETE_V1]: ['MSGR-9.7-IOS'],
}
const LEGACY = { key: 'MSGR-9.2-ANDROID', record: 'contracts/msgr-9-2-android.yaml' }
const LEGACY_NAMES = ['backups-auth', 'backups-upload-url', 'backups-upload-url-response', 'backups-media-upload-url',
  'backups-media-download-url-response', 'backups-info-response', 'backups-tier']
const PROPOSAL = 'contracts/msgr-1-12-server.yaml'

const read = (path: string): string => readFileSync(new URL(`../../${path}`, import.meta.url), 'utf8')
const sha256 = (text: string): string => createHash('sha256').update(text).digest('hex')
const sorted = (values: readonly string[] | undefined): string[] => [...(values ?? [])].sort()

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
  producer: { key: string, source: string, sha256: string, contract?: string } | null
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
const receiptsText = read('test/contracts/backup-receipts.json')
const receipts = JSON.parse(receiptsText) as Receipts
const mutationsText = read('test/contracts/backup-mutations.json')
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

/** The wire facts the production schemas imply: every listed field non-null, optional unless required, tier an exact enum. */
function wireOf(fields: readonly string[], required: readonly string[], prefix = ''): Record<string, Wire> {
  return Object.fromEntries(fields.map((f) => [`${prefix}${f}`, {
    name: f, nullable: false, optional: !required.includes(f), ...(f === 'tier' ? { enum: [...BACKUP_TIER_VALUES] } : {}),
  }]))
}
const spec = (fields: readonly string[], required: readonly string[] = fields): Spec => ({ fields: [...fields], wire: wireOf(fields, required) })
const EXPECTED: Record<string, Spec> = {
  [AUTH_V1]: spec(BACKUP_AUTH_REQUEST_FIELDS),
  [UPLOAD_URL_V1]: spec(BACKUP_UPLOAD_URL_REQUEST_FIELDS),
  [UPLOAD_URL_RESPONSE_V1]: {
    fields: [...BACKUP_UPLOAD_URL_RESPONSE_FIELDS],
    wire: { ...wireOf(BACKUP_UPLOAD_URL_RESPONSE_FIELDS, BACKUP_UPLOAD_URL_RESPONSE_FIELDS), ...wireOf(BACKUP_UPLOAD_HEADERS_REQUIRED, BACKUP_UPLOAD_HEADERS_REQUIRED, 'uploadHeaders.') },
  },
  [MEDIA_UPLOAD_URL_V1]: spec(BACKUP_MEDIA_UPLOAD_URL_REQUEST_FIELDS),
  [MEDIA_DOWNLOAD_URL_RESPONSE_V1]: spec(BACKUP_MEDIA_DOWNLOAD_URL_RESPONSE_FIELDS),
  [INFO_RESPONSE_V1]: spec(BACKUP_INFO_RESPONSE_FIELDS, BACKUP_INFO_RESPONSE_REQUIRED),
  [TIER_V1]: spec(BACKUP_TIER_REQUEST_FIELDS, BACKUP_TIER_REQUEST_REQUIRED),
  [DELETE_V1]: spec(BACKUP_SIGNED_HEADER_FIELDS),
}

describe('server backup contracts: receipts (contract_gate.py on an isolated store)', () => {
  it('were taken on this exact proposal, fixtures and mutations, and every scenario held', () => {
    expect(receipts.ticket).toBe(TICKET)
    expect(receipts.allPass).toBe(true)
    expect(receipts.assignedNames).toEqual(NAMES)
    expect(receipts.consumedNames).toEqual([])
    expect(receipts.referencedFiles).toEqual([])
    expect(receipts.producerProposal, 're-run npm run contract:backup-receipts').toEqual({ record: PROPOSAL, sha256: sha256(proposalText) })
    expect(receipts.mutationsFile).toEqual({ record: 'test/contracts/backup-mutations.json', sha256: sha256(mutationsText) })
    expect(receipts.consumerFixtures).toEqual(CONSUMERS.map((key, i) => ({
      key, coverage: 'expectation-fixture', record: FIXTURES[i], sha256: sha256(read(FIXTURES[i] ?? '')),
    })))
    expect(receipts.sourceRevision).toMatch(/^[0-9a-f]{40}$/)
    expect(proposalText).toContain(receipts.sourceRevision)
    expect(receiptsText).not.toMatch(/\/Users\/|\/home\/|\/private\/|\/var\/folders\//)
  })

  it('the proposal exposes exactly the eight assigned names, all mock, and depends on nothing', () => {
    const exposed = [...proposalText.matchAll(/^- name: (\S+)\n {2}type: (\S+)$/gm)].map((m) => [m[1], m[2]])
    expect(exposed).toEqual(NAMES.map((n) => [n, 'mock']))
    expect(proposalText).toMatch(/^key: MSGR-1\.12-SERVER$/m)
    expect(proposalText).toMatch(/^dependsOn: \[\]\n$/m)
    expect(proposalText).not.toMatch(/^\s+path:/m)
  })

  it('the lane resolved this producer for every name and exactly each name\'s assigned consumers', () => {
    for (const name of NAMES) {
      expect(receipts.resolved[name]?.producers.map((p) => p.key), name).toEqual([TICKET])
      expect(sorted(receipts.resolved[name]?.consumers.map((c) => c.key)), name).toEqual(CONSUMERS_OF[name])
    }
    expect(receipts.uncoveredNames).toEqual([])
    expect(receipts.registeredStoreConsumers).toEqual([])
  })

  it('the lane-parsed proposal equals the production schema constants, and each fixture asserts the same facts', () => {
    expect(BACKUP_SIGNED_HEADER_FIELDS).toEqual([BACKUP_ID_HEADER, BACKUP_TIMESTAMP_HEADER, BACKUP_SIGNATURE_HEADER])
    expect(BACKUP_UPLOAD_HEADERS_REQUIRED).toEqual(['content-length'])
    expect(BACKUP_TIER_VALUES).toEqual(['free', 'paid'])
    for (const name of NAMES) {
      const producer = receipts.resolved[name]?.producers[0]
      expect(producer?.type, name).toBe('mock')
      expect(producer?.spec, name).toEqual(EXPECTED[name])
      for (const consumer of receipts.resolved[name]?.consumers ?? []) {
        expect(consumer.requires, `${consumer.key} ${name}`).toEqual(EXPECTED[name])
      }
    }
  })

  it('the compatible pair passed with the checker seeing all eight contracts and every assigned consumer', () => {
    const s = scenario('compatible candidate pair')
    expect(s.exit).toBe(0)
    expect(s.countsAsEvidence).toBe(true)
    expect(s.producer).toMatchObject({ key: TICKET, source: 'candidate-proposal', sha256: sha256(proposalText) })
    expect(s.verdict.contracts).toEqual(NAMES.map((name) => ({ name, type: 'mock' })))
    expect(s.verdict).toMatchObject({ breaking: false, error: false, breaking_consumers: [] })
    for (const name of NAMES) {
      expect(sorted(s.consumers[name]?.map((c) => c.key)), name).toEqual(CONSUMERS_OF[name])
      for (const c of s.consumers[name] ?? []) expect(c.coverage, `${name} ${c.key}`).toBe('expectation-fixture')
      expect(s.verdict.details.some((d) => d.startsWith(`${name}: no consumers`)), name).toBe(false)
    }
  })

  it('every deliberate mutation applies once, is bound to its exact mutant, and fails naming exactly its name\'s consumers', () => {
    const kinds = ['required-field removal', 'wire-name mismatch', 'nullable boundary', 'optional boundary', 'enum boundary',
      'unverifiable wire assertion', 'unverifiable: unknown checker type artifact']
    for (const kind of kinds) expect(mutations.some((m) => m.scenario.startsWith(kind)), kind).toBe(true)
    expect(receipts.boundaries['enum']).toMatch(/^exercised/)
    for (const m of mutations) {
      expect(NAMES, m.scenario).toContain(m.contract)
      const s = scenario(m.scenario)
      expect(s.producer?.sha256, m.scenario).toBe(sha256(mutate(proposalText, m.from, m.to)))
      expect(s.producer?.contract, m.scenario).toBe(m.contract)
      expect(s.exit, m.scenario).toBe(m.expectedExit)
      expect(s.pass, m.scenario).toBe(true)
      expect(s.countsAsEvidence, m.scenario).toBe(true)
      if (m.expectedExit === 1) {
        expect(sorted(s.verdict.breaking_consumers), m.scenario).toEqual(CONSUMERS_OF[m.contract])
        for (const key of CONSUMERS_OF[m.contract] ?? []) expect(s.verdict.details.some((d) => d.startsWith(key)), `${m.scenario} names ${key}`).toBe(true)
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

  it('reconciles against the untouched legacy MSGR-9.2-ANDROID record and names every pending consumer per name', () => {
    const stored = receipts.isolatedStore.publishedRecords.find((r) => r.file === LEGACY.record)
    expect(stored?.key).toBe(LEGACY.key)
    expect(receipts.reconciledRecords).toEqual([{ ...LEGACY, sha256: stored?.sha256 }])
    // The legacy names keep their one mobile producer; no server producer joins them, and no legacy delete name exists.
    for (const n of LEGACY_NAMES) expect(receipts.legacyNames[n], n).toEqual({ producers: [LEGACY.key], consumers: [] })
    expect(receipts.legacyNames['backups-delete']).toEqual({ producers: [], consumers: [] })
    expect(receipts.isolatedStore.publishedRecords.some((r) => r.key === TICKET || r.key === 'MSGR-9.3-IOS' || CONSUMERS.includes(r.key ?? ''))).toBe(false)
    for (const key of [LEGACY.key, ...CONSUMERS]) expect(proposalText, key).toContain(key)
    for (const line of [
      'backups-upload-url-response (MSGR-9.2-ANDROID) -> msgr-server-backups-upload-url-response-v1: ADDS',
      'backups-info-response (MSGR-9.2-ANDROID) -> msgr-server-backups-info-response-v1: ADDS',
      'backups-tier (MSGR-9.2-ANDROID) -> msgr-server-backups-tier-v1: DIFFERS',
      '(no legacy name) -> msgr-server-backups-delete-v1: NEW',
    ]) expect(proposalText).toContain(line)
    // Client-owned archive records are never republished under a server name.
    expect(proposalText).not.toMatch(/^- name: (archive-|chunked-aead)/m)
  })
})

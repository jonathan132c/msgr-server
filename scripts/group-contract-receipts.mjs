// Contract-gate receipts (MSGR-1.14-SERVER, the server-owned group membership contracts):
//   node scripts/group-contract-receipts.mjs --kit <gantry checkout> --instance <MSGR board dir>
// The MSGR-1.10 procedure (scripts/contract-receipts.mjs, whose helpers this reuses) for three names:
// contract_gate.py runs on an ISOLATED copy of the instance contract store (never the live store) that
// holds this round's exact candidate proposal (contracts/msgr-1-14-server.yaml, replacing the published
// record of the same name), the store's registered consumers (MSGR-6.4-ANDROID among them) and the
// MSGR-6.5-IOS candidate-consumer expectation fixture, then replays the deliberate mutations in
// test/contracts/group-mutations.json. Each receipt binds its exit code and verdict to SHA-256 hashes of
// the exact producer/consumer/store records checked; producer/name/consumer pairs are resolved through
// the lane's own readers (test/contracts/resolve_pair.py). It also records the no-consumer run (a no-op,
// never evidence) and a --publish rehearsal on a second isolated copy, read back. The real publication
// is the workflow's own Contracts step. Writes test/contracts/group-receipts.json, which
// src/groups/group-contract.test.ts pins to the current proposal, fixture and mutation bytes. No host
// path is retained.
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, stat, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { isolate, mutate, run, sha256, storeRecords } from './contract-receipts.mjs'

export const ticket = 'MSGR-1.14-SERVER'
export const contractNames = Object.freeze([
  'msgr-server-create-group-request-v1', 'msgr-server-patch-group-request-v1', 'msgr-server-group-record-response-v1'])
export const proposalFile = 'contracts/msgr-1-14-server.yaml'
export const receiptsFile = 'test/contracts/group-receipts.json'
export const mutationsFile = 'test/contracts/group-mutations.json'
/** The legacy mobile-owned producer record the proposal's equivalence map reconciles against (not edited here). */
const reconciled = Object.freeze({ key: 'MSGR-6.2-ANDROID', record: 'contracts/msgr-6-2-android.yaml',
  names: ['create-group-request', 'patch-group-request'] })
/**
 * Candidate consumers with no store record, so each is an expectation fixture. MSGR-6.4-ANDROID and others
 * registered their own records since MSGR-1.14 (coverage() labels them registered-store, and each asserts
 * less than the old 6.4 fixture did, so a mutation need not break every one). The retained 6.4 expectation
 * fixture stays in test/contracts/ unedited and is no longer replayed.
 */
export const consumerFixtures = Object.freeze([
  { key: 'MSGR-6.5-IOS', coverage: 'expectation-fixture', file: 'test/contracts/msgr-6-5-ios.expectation.yaml', storeName: 'msgr-6-5-ios.yaml' },
])
/** The consumers every exit-1 mutation of a consumed name must name: the fixtures, which assert every wire fact. */
export const consumerKeys = Object.freeze(consumerFixtures.map((f) => f.key))

const root = fileURLToPath(new URL('../', import.meta.url)).replace(/\/$/, '')
const storeFile = `${proposalFile.split('/').pop()}`

export async function collectGroupReceipts({ kit, instance }) {
  const engine = join(kit, '.claude/skills/run-ticket-lane/engine')
  const gate = join(engine, 'contract_gate.py')
  const resolver = join(root, 'test/contracts/resolve_pair.py')
  const proposal = await readFile(join(root, proposalFile), 'utf8')
  const mutationsText = await readFile(join(root, mutationsFile), 'utf8')
  const { mutations } = JSON.parse(mutationsText)
  const fixtures = await Promise.all(consumerFixtures.map(async (f) => ({ ...f, text: await readFile(join(root, f.file), 'utf8') })))
  const store = await storeRecords(instance)
  for (const f of fixtures) {
    if (store.some((r) => r.key === f.key)) throw new Error(`${f.key} now has a registered store record: label it registered-store, not a fixture`)
  }
  // A revision of an already published record: the candidate proposal replaces it in the isolated copies
  // (same file name), and the receipts name the published bytes it was checked against.
  const storedProducer = store.find((r) => r.key === ticket)
  const head = run('git', ['-C', root, 'rev-parse', 'HEAD'])
  const sourceRevision = head.stdout.trim()
  if (head.exit !== 0 || !/^[0-9a-f]{40}$/.test(sourceRevision)) throw new Error('could not read the source revision')
  if (!proposal.includes(sourceRevision)) throw new Error(`${proposalFile} does not record the source revision ${sourceRevision}`)

  const tmp = await realpath(await mkdtemp(join(root, '.contract-receipts-')))
  const realRoot = await realpath(root)
  const scrub = (text) => text.split(tmp).join('<isolated>').split(realRoot).join('<worktree>').split(root).join('<worktree>')
    .split(kit.replace(/\/$/, '')).join('<gantry>')
  try {
    const iso = join(tmp, 'instance'), bare = join(tmp, 'instance-no-consumer'), pub = join(tmp, 'instance-publish')
    await isolate(instance, iso, [[storeFile, proposal], ...fixtures.map((f) => [f.storeName, f.text])])
    await isolate(instance, pub, [])
    const resolvedRun = run('python3', [resolver, engine, iso, ticket, ...contractNames, ...reconciled.names])
    if (resolvedRun.exit !== 0) throw new Error(`resolve_pair.py failed: ${scrub(resolvedRun.stderr)}`)
    const resolvedAll = JSON.parse(resolvedRun.stdout)
    const resolved = Object.fromEntries(contractNames.map((n) => [n, resolvedAll[n]]))
    // The no-consumer copy drops every registered consumer's record, so "no consumers" stays true.
    await isolate(instance, bare, [])
    const registeredKeys = new Set(contractNames.flatMap((n) => resolved[n].consumers.map((c) => c.key))
      .filter((key) => !fixtures.some((f) => f.key === key)))
    for (const r of store.filter((s) => registeredKeys.has(s.key))) await rm(join(bare, r.file))
    const coverage = () => Object.fromEntries(contractNames.map((n) => [n, resolved[n].consumers.map((c) => {
      const fixture = fixtures.find((f) => f.key === c.key)
      const stored = store.find((r) => r.key === c.key)
      return fixture ? { key: c.key, coverage: fixture.coverage, record: fixture.file, sha256: sha256(fixture.text) }
        : { key: c.key, coverage: 'registered-store', record: stored?.file ?? null, sha256: stored?.sha256 ?? null }
    })]))
    const consumed = contractNames.filter((n) => resolved[n].consumers.length > 0)
    const gateRun = (instanceDir, worktree, extra = []) => {
      const r = run('python3', [gate, instanceDir, ticket, '--worktree', worktree, ...extra])
      let verdict = null
      try { verdict = JSON.parse(r.stdout) } catch { verdict = null }
      return { exit: r.exit, verdict: verdict && JSON.parse(scrub(JSON.stringify(verdict))), stderr: scrub(r.stderr).slice(0, 2000) }
    }
    const noConsumerLine = (n) => `${n}: no consumers in the store — nothing can break`
    const sawAll = (v) => contractNames.every((n) => v?.contracts?.some((c) => c.name === n && c.type === 'mock'))
    const candidate = { key: ticket, source: 'candidate-proposal', record: proposalFile, sha256: sha256(proposal) }
    const scenarios = []

    const compatible = gateRun(iso, root)
    scenarios.push({ scenario: 'compatible candidate pair', expectedExit: 0, countsAsEvidence: true, producer: candidate,
      consumers: coverage(), ...compatible,
      pass: compatible.exit === 0 && compatible.verdict?.breaking === false && sawAll(compatible.verdict)
        && consumed.length > 0 && consumed.every((n) => !compatible.verdict?.details?.includes(noConsumerLine(n))) })

    for (const m of mutations) {
      if (!consumed.includes(m.contract)) throw new Error(`mutation ${m.scenario} edits ${m.contract}, which no consumer is checked against`)
      const text = mutate(proposal, m.from, m.to)
      const wt = join(tmp, `mutant-${scenarios.length}`)
      await mkdir(join(wt, 'contracts'), { recursive: true })
      await writeFile(join(wt, proposalFile), text)
      const r = gateRun(iso, wt)
      const named = consumerKeys.every((key) => r.verdict?.breaking_consumers?.includes(key))
      const couldNotRun = r.verdict?.details?.some((d) => d.startsWith(`${m.contract}: could not run`)) === true
      scenarios.push({ scenario: m.scenario, expectedExit: m.expectedExit, countsAsEvidence: true,
        producer: { key: ticket, source: 'mutant-of-candidate-proposal', contract: m.contract, mutation: { from: m.from, to: m.to }, sha256: sha256(text) },
        consumers: coverage(), ...r,
        pass: r.exit === m.expectedExit && sawAll(r.verdict) && (m.expectedExit === 1
          ? named && r.verdict?.breaking === true
          : couldNotRun && r.verdict?.error === true && r.verdict?.breaking === false) })
    }

    const noop = gateRun(bare, root)
    scenarios.push({ scenario: 'no consumer in the store (rejected as a no-op, never compatibility evidence)', expectedExit: 0,
      countsAsEvidence: false, producer: candidate, consumers: {}, ...noop,
      pass: noop.exit === 0 && contractNames.every((n) => noop.verdict?.details?.includes(noConsumerLine(n))) })

    // Publish rehearsal: the same --publish the workflow runs, against a private copy of the real store.
    const published = gateRun(pub, root, ['--publish'])
    const storedText = await readFile(join(pub, 'contracts', storeFile), 'utf8').catch(() => null)
    const readBack = JSON.parse(run('python3', [resolver, engine, pub, '__none__', ...contractNames]).stdout)
    const specsEqual = contractNames.every((n) => {
      const proposed = resolved[n].producers.find((p) => p.key === ticket)?.spec
      const stored = readBack[n].producers.find((p) => p.key === ticket)?.spec
      return proposed !== undefined && JSON.stringify(stored) === JSON.stringify(proposed)
    })
    const fixtureLeaked = (await readdir(join(pub, 'contracts'))).some((n) => consumerFixtures.some((f) => f.storeName === n))
    const after = await storeRecords(pub)
    // Publishing replaces this ticket's own stored record by design; every other record must be untouched.
    const legacyUnchanged = store.filter((r) => r.key !== ticket)
      .every((r) => after.some((a) => a.file === r.file && a.sha256 === r.sha256))
    scenarios.push({ scenario: 'publish rehearsal on an isolated copy of the real store, read back', expectedExit: 0,
      countsAsEvidence: false, producer: candidate, consumers: {}, ...published,
      readBack: { record: `contracts/${storeFile}`, sha256: storedText === null ? null : sha256(storedText),
        specEqualsProposal: specsEqual, copiedFiles: published.verdict?.copied_files ?? null,
        candidateFixturePublished: fixtureLeaked, legacyRecordsUnchanged: legacyUnchanged },
      pass: published.exit === 0 && published.verdict?.published === true && storedText !== null && specsEqual
        && !fixtureLeaked && legacyUnchanged })

    const engineFiles = await Promise.all(['contract_gate.py', 'contract_checkers.py', 'lane_contracts.py', 'lane_lib.py'].map(async (file) =>
      ({ file, sha256: sha256(await readFile(join(engine, file), 'utf8')) })))
    const reconciledStored = store.find((r) => r.file === reconciled.record)
    return {
      ticket, sourceRevision, contractNames, generatedBy: 'scripts/group-contract-receipts.mjs',
      command: `python3 <gantry>/.claude/skills/run-ticket-lane/engine/contract_gate.py <isolated>/instance ${ticket} --worktree <worktree|mutant>`,
      engine: engineFiles, assignedNames: [...contractNames], consumedNames: [], referencedFiles: [],
      uncoveredNames: contractNames.filter((n) => !consumed.includes(n)).map((name) => ({ name,
        reason: 'no ticket is assigned to consume it; the gate cannot check it, so its evidence is the production schema tests only' })),
      producerProposal: { record: proposalFile, sha256: sha256(proposal) },
      mutationsFile: { record: mutationsFile, sha256: sha256(mutationsText) },
      consumerFixtures: fixtures.map((f) => ({ key: f.key, coverage: f.coverage, record: f.file, sha256: sha256(f.text) })),
      isolatedStore: { publishedRecords: store, candidates: [{ record: proposalFile, as: `contracts/${storeFile}` },
        ...fixtures.map((f) => ({ record: f.file, as: `contracts/${f.storeName}` }))] },
      storedProducer: storedProducer === undefined ? null : { record: storedProducer.file, sha256: storedProducer.sha256 },
      registeredStoreConsumers: [...new Map(Object.values(coverage()).flat()
        .filter((c) => c.coverage === 'registered-store').map((c) => [c.key, c])).values()],
      reconciledRecord: { key: reconciled.key, record: reconciled.record, sha256: reconciledStored?.sha256 ?? null,
        names: Object.fromEntries(reconciled.names.map((n) => [n, {
          producers: (resolvedAll[n]?.producers ?? []).map((p) => p.key), consumers: (resolvedAll[n]?.consumers ?? []).map((c) => c.key) }])),
        note: 'different contract names: neither record gates the other, and this ticket does not edit it; see the proposal header map' },
      resolved, scenarios, allPass: scenarios.every((s) => s.pass),
    }
  } finally {
    await rm(tmp, { recursive: true, force: true })
  }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const arg = (flag) => { const i = process.argv.indexOf(flag); return i > 0 ? process.argv[i + 1] : undefined }
  const kit = arg('--kit') && resolve(arg('--kit')), instance = arg('--instance') && resolve(arg('--instance'))
  if (!kit || !instance || !(await stat(join(instance, 'contracts')).catch(() => null))) {
    console.error('usage: node scripts/group-contract-receipts.mjs --kit <gantry checkout> --instance <MSGR board dir>')
    process.exit(2)
  }
  const receipts = await collectGroupReceipts({ kit: await realpath(kit), instance: await realpath(instance) })
  await writeFile(join(root, receiptsFile), JSON.stringify(receipts, null, 2) + '\n')
  for (const s of receipts.scenarios) console.log(`${s.pass ? 'ok' : 'FAIL'} - ${s.scenario}: exit ${s.exit} (want ${s.expectedExit})`)
  process.exit(receipts.allPass ? 0 : 1)
}

// Contract-gate receipts (MSGR-1.12-SERVER, the server-owned secure-backup contracts):
//   node scripts/backup-contract-receipts.mjs --kit <gantry checkout> --instance <MSGR board dir>
// The MSGR-1.15 procedure (scripts/attachment-contract-receipts.mjs) for eight names, reusing the helpers of
// scripts/contract-receipts.mjs: contract_gate.py runs on an ISOLATED copy of the instance contract store
// (never the live store) that holds this round's exact candidate proposal (contracts/msgr-1-12-server.yaml),
// the MSGR-9.4/9.5/9.6/9.7-IOS candidate-consumer expectation fixtures and every published record unchanged
// (including the legacy mobile-owned MSGR-9.2-ANDROID backups-* record), then replays the deliberate
// mutations in test/contracts/backup-mutations.json. Unlike 1.15, each name has its OWN consumers, so a
// breaking mutation passes only when the verdict names exactly the consumers the lane resolved for the
// mutated name. Each receipt binds its exit code and verdict to SHA-256 hashes of the exact
// producer/consumer/store records checked; pairs are resolved through the lane's own readers
// (test/contracts/resolve_pair.py). It also records the no-consumer run and the consumer-only record runs
// (both no-ops, never evidence) and a --publish rehearsal on a second isolated copy, read back. The real
// publication is the workflow's own Contracts step. Writes test/contracts/backup-receipts.json, which
// src/backups/backup-contract.test.ts pins to the current proposal, fixture and mutation bytes. No host
// path is retained.
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, stat, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { isolate, mutate, run, sha256, storeRecords } from './contract-receipts.mjs'

export const ticket = 'MSGR-1.12-SERVER'
export const contractNames = Object.freeze([
  'msgr-server-backups-auth-v1', 'msgr-server-backups-upload-url-v1', 'msgr-server-backups-upload-url-response-v1',
  'msgr-server-backups-media-upload-url-v1', 'msgr-server-backups-media-download-url-response-v1',
  'msgr-server-backups-info-response-v1', 'msgr-server-backups-tier-v1', 'msgr-server-backups-delete-v1'])
export const proposalFile = 'contracts/msgr-1-12-server.yaml'
export const receiptsFile = 'test/contracts/backup-receipts.json'
export const mutationsFile = 'test/contracts/backup-mutations.json'
/** The legacy mobile-owned record the proposal's equivalence map reconciles against (not edited here). */
const reconciled = Object.freeze([{ key: 'MSGR-9.2-ANDROID', record: 'contracts/msgr-9-2-android.yaml' }])
/** The legacy names, plus a delete name nobody publishes (resolved to show it stays absent). */
const legacyNames = Object.freeze(['backups-auth', 'backups-upload-url', 'backups-upload-url-response', 'backups-media-upload-url',
  'backups-media-download-url-response', 'backups-info-response', 'backups-tier', 'backups-delete'])
/** Candidate consumers: none is registered in the store, so each is an expectation fixture. */
export const consumerFixtures = Object.freeze(['9-4', '9-5', '9-6', '9-7'].map((n) => ({
  key: `MSGR-${n.replace('-', '.')}-IOS`, coverage: 'expectation-fixture',
  file: `test/contracts/msgr-${n}-ios.expectation.yaml`, storeName: `msgr-${n}-ios.yaml` })))

const root = fileURLToPath(new URL('../', import.meta.url)).replace(/\/$/, '')
const storeFile = `${proposalFile.split('/').pop()}`
const sorted = (values) => [...(values ?? [])].sort()

export async function collectBackupReceipts({ kit, instance }) {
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
  if (store.some((r) => r.key === ticket)) throw new Error(`${ticket} already has a published record: receipts must name it as the stored producer`)
  // The iOS recovery/auth ticket has no record: if one appears, the map must reconcile against it too.
  if (store.some((r) => r.key === 'MSGR-9.3-IOS')) throw new Error('MSGR-9.3-IOS now has a store record: add it to the reconciled legacy records')
  for (const r of reconciled) {
    if (!store.some((s) => s.file === r.record && s.key === r.key)) throw new Error(`legacy record ${r.record} is missing from the store`)
  }
  if (!/^exposes:\n- name: /m.test(proposal)) throw new Error(`${proposalFile} declares no exposes: an empty record is never evidence`)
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
    await isolate(instance, bare, [])
    await isolate(instance, pub, [])
    const resolvedRun = run('python3', [resolver, engine, iso, ticket, ...contractNames, ...legacyNames])
    if (resolvedRun.exit !== 0) throw new Error(`resolve_pair.py failed: ${scrub(resolvedRun.stderr)}`)
    const resolvedAll = JSON.parse(resolvedRun.stdout)
    const resolved = Object.fromEntries(contractNames.map((n) => [n, resolvedAll[n]]))
    const consumersOf = (n) => sorted(resolved[n].consumers.map((c) => c.key))
    const coverage = () => Object.fromEntries(contractNames.map((n) => [n, resolved[n].consumers.map((c) => {
      const fixture = fixtures.find((f) => f.key === c.key)
      const stored = store.find((r) => r.key === c.key)
      return fixture ? { key: c.key, coverage: fixture.coverage, record: fixture.file, sha256: sha256(fixture.text) }
        : { key: c.key, coverage: 'registered-store', record: stored?.file ?? null, sha256: stored?.sha256 ?? null }
    })]))
    const consumed = contractNames.filter((n) => resolved[n].consumers.length > 0)
    const gateRun = (instanceDir, key, worktree, extra = []) => {
      const r = run('python3', [gate, instanceDir, key, '--worktree', worktree, ...extra])
      let verdict = null
      try { verdict = JSON.parse(r.stdout) } catch { verdict = null }
      return { exit: r.exit, verdict: verdict && JSON.parse(scrub(JSON.stringify(verdict))), stderr: scrub(r.stderr).slice(0, 2000) }
    }
    const noConsumerLine = (n) => `${n}: no consumers in the store — nothing can break`
    // The checker saw every name: a verdict that lists fewer contracts checked fewer than assigned.
    const sawAll = (v) => JSON.stringify((v?.contracts ?? []).map((c) => c.name)) === JSON.stringify(contractNames)
    const candidate = { key: ticket, source: 'candidate-proposal', record: proposalFile, sha256: sha256(proposal) }
    const scenarios = []

    const compatible = gateRun(iso, ticket, root)
    scenarios.push({ scenario: 'compatible candidate pair', expectedExit: 0, countsAsEvidence: true, producer: candidate,
      consumers: coverage(), ...compatible,
      pass: compatible.exit === 0 && compatible.verdict?.breaking === false && compatible.verdict?.error === false
        && sawAll(compatible.verdict) && compatible.verdict.contracts.every((c) => c.type === 'mock')
        && consumed.length === contractNames.length
        && consumed.every((n) => !compatible.verdict?.details?.includes(noConsumerLine(n))) })

    for (const m of mutations) {
      if (!consumed.includes(m.contract)) throw new Error(`mutation ${m.scenario} edits ${m.contract}, which no consumer is checked against`)
      const text = mutate(proposal, m.from, m.to)
      const wt = join(tmp, `mutant-${scenarios.length}`)
      await mkdir(join(wt, 'contracts'), { recursive: true })
      await writeFile(join(wt, proposalFile), text)
      const r = gateRun(iso, ticket, wt)
      // Per-name attribution: exactly the consumers of the mutated name, and each one named in the details.
      const want = consumersOf(m.contract)
      const named = JSON.stringify(sorted(r.verdict?.breaking_consumers)) === JSON.stringify(want)
        && want.every((k) => r.verdict?.details?.some((d) => d.startsWith(k)))
      const couldNotRun = r.verdict?.details?.some((d) => d.startsWith(`${m.contract}: could not run`)) === true
      scenarios.push({ scenario: m.scenario, expectedExit: m.expectedExit, countsAsEvidence: true,
        producer: { key: ticket, source: 'mutant-of-candidate-proposal', contract: m.contract, mutation: { from: m.from, to: m.to }, sha256: sha256(text) },
        expectedBreakingConsumers: m.expectedExit === 1 ? want : [],
        consumers: coverage(), ...r,
        pass: r.exit === m.expectedExit && sawAll(r.verdict) && (m.expectedExit === 1
          ? named && r.verdict?.breaking === true
          : couldNotRun && r.verdict?.error === true && r.verdict?.breaking === false) })
    }

    const noop = gateRun(bare, ticket, root)
    scenarios.push({ scenario: 'no consumer in the store (rejected as a no-op, never compatibility evidence)', expectedExit: 0,
      countsAsEvidence: false, producer: candidate, consumers: {}, ...noop,
      pass: noop.exit === 0 && contractNames.every((n) => noop.verdict?.details?.includes(noConsumerLine(n))) })

    // The gate checks a record's exposes against stored consumers only: gating a consumer-only record
    // checks nothing about its dependsOn. Each consumed name is therefore checked from the producer side
    // (the scenarios above); this run is retained to show the zero exit it would otherwise pass off.
    const consumerOnly = []
    for (const f of fixtures) {
      const wt = join(tmp, `consumer-${f.storeName.replace(/\.yaml$/, '')}`)
      await mkdir(join(wt, 'contracts'), { recursive: true })
      await writeFile(join(wt, 'contracts', f.storeName), f.text)
      consumerOnly.push({ key: f.key, record: f.file, sha256: sha256(f.text), ...gateRun(iso, f.key, wt) })
    }
    scenarios.push({ scenario: 'consumer-only record gated (exposes nothing, so dependsOn is never checked: rejected as a no-op)',
      expectedExit: 0, countsAsEvidence: false, producer: null, consumers: {}, consumerOnly,
      exit: Math.max(...consumerOnly.map((c) => c.exit ?? 2)),
      pass: consumerOnly.every((c) => c.exit === 0 && Array.isArray(c.verdict?.contracts) && c.verdict.contracts.length === 0) })

    // Publish rehearsal: the same --publish the workflow runs, against a private copy of the real store.
    const published = gateRun(pub, ticket, root, ['--publish'])
    const storedText = await readFile(join(pub, 'contracts', storeFile), 'utf8').catch(() => null)
    const readBack = JSON.parse(run('python3', [resolver, engine, pub, '__none__', ...contractNames]).stdout)
    const specsEqual = contractNames.every((n) => {
      const proposed = resolved[n].producers.find((p) => p.key === ticket)?.spec
      const stored = readBack[n].producers.find((p) => p.key === ticket)?.spec
      return proposed !== undefined && JSON.stringify(stored) === JSON.stringify(proposed)
    })
    const fixtureLeaked = (await readdir(join(pub, 'contracts'))).some((n) => consumerFixtures.some((f) => f.storeName === n))
    const after = await storeRecords(pub)
    const legacyUnchanged = store.every((r) => after.some((a) => a.file === r.file && a.sha256 === r.sha256))
    const isoAfter = await storeRecords(iso)
    const isoLegacyUnchanged = store.every((r) => isoAfter.some((a) => a.file === r.file && a.sha256 === r.sha256))
    scenarios.push({ scenario: 'publish rehearsal on an isolated copy of the real store, read back', expectedExit: 0,
      countsAsEvidence: false, producer: candidate, consumers: {}, ...published,
      readBack: { record: `contracts/${storeFile}`, sha256: storedText === null ? null : sha256(storedText),
        specEqualsProposal: specsEqual, copiedFiles: published.verdict?.copied_files ?? null,
        candidateFixturePublished: fixtureLeaked, legacyRecordsUnchanged: legacyUnchanged && isoLegacyUnchanged },
      pass: published.exit === 0 && published.verdict?.published === true && storedText !== null && specsEqual
        && !fixtureLeaked && legacyUnchanged && isoLegacyUnchanged
        && Array.isArray(published.verdict?.copied_files) && published.verdict.copied_files.length === 0 })

    const engineFiles = await Promise.all(['contract_gate.py', 'contract_checkers.py', 'lane_contracts.py', 'lane_lib.py'].map(async (file) =>
      ({ file, sha256: sha256(await readFile(join(engine, file), 'utf8')) })))
    return {
      ticket, sourceRevision, contractNames, generatedBy: 'scripts/backup-contract-receipts.mjs',
      command: `python3 <gantry>/.claude/skills/run-ticket-lane/engine/contract_gate.py <isolated>/instance ${ticket} --worktree <worktree|mutant>`,
      engine: engineFiles, assignedNames: [...contractNames], consumedNames: [], referencedFiles: [],
      uncoveredNames: contractNames.filter((n) => !consumed.includes(n)).map((name) => ({ name,
        reason: 'no consumer record names it; the gate cannot check it, so its evidence is the production schema tests only' })),
      boundaries: {
        nullable: 'exercised (info-response lastUsedAt nullable: true)',
        optional: 'exercised (upload-url-response uploadHeaders.content-length optional: true)',
        enum: 'exercised (tier-v1 enum gains premium, which the consumer enum [free, paid] cannot decode)',
        version: 'none on the wire: no body carries a version field; the version is the immutable -v1 name, and a renamed fact breaks the v1 consumers (the wire-name mismatch scenarios)',
      },
      producerProposal: { record: proposalFile, sha256: sha256(proposal) },
      mutationsFile: { record: mutationsFile, sha256: sha256(mutationsText) },
      consumerFixtures: fixtures.map((f) => ({ key: f.key, coverage: f.coverage, record: f.file, sha256: sha256(f.text) })),
      isolatedStore: { publishedRecords: store, candidates: [{ record: proposalFile, as: `contracts/${storeFile}` },
        ...fixtures.map((f) => ({ record: f.file, as: `contracts/${f.storeName}` }))] },
      registeredStoreConsumers: Object.values(coverage()).flat().filter((c) => c.coverage === 'registered-store'),
      reconciledRecords: reconciled.map((r) => ({ ...r, sha256: store.find((s) => s.file === r.record)?.sha256 ?? null })),
      legacyNames: Object.fromEntries(legacyNames.map((n) => [n, {
        producers: (resolvedAll[n]?.producers ?? []).map((p) => p.key), consumers: (resolvedAll[n]?.consumers ?? []).map((c) => c.key) }])),
      legacyNote: 'different contract names: the legacy record does not gate the server names, and this ticket does not edit it; see the proposal header map',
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
    console.error('usage: node scripts/backup-contract-receipts.mjs --kit <gantry checkout> --instance <MSGR board dir>')
    process.exit(2)
  }
  const receipts = await collectBackupReceipts({ kit: await realpath(kit), instance: await realpath(instance) })
  await writeFile(join(root, receiptsFile), JSON.stringify(receipts, null, 2) + '\n')
  for (const s of receipts.scenarios) console.log(`${s.pass ? 'ok' : 'FAIL'} - ${s.scenario}: exit ${s.exit} (want ${s.expectedExit})`)
  process.exit(receipts.allPass ? 0 : 1)
}

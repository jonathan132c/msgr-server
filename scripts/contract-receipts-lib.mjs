// Contract-gate receipts engine for producer proposals that expose one or more names (MSGR-1.13-SERVER).
// A thin per-ticket config (scripts/contract-receipts-1-13.mjs) calls runReceiptsCli(config). It runs the
// run-ticket-lane's own contract_gate.py against an ISOLATED copy of the instance contract store, never the
// live store. The copy holds this round's exact candidate producer proposal and the candidate-consumer
// expectation fixtures. The engine then replays the config's deliberate field/wire mutations. Each receipt
// binds the exit code and verdict to SHA-256 hashes of the exact producer, consumer and store records
// checked. It resolves every producer/name/consumer pair through the lane's own readers
// (test/contracts/resolve_pair.py -> Lane.consumers_of / producers_of). It also records the no-consumer
// run (a no-op, never evidence) and a --publish rehearsal on a second isolated copy, read back. The real
// publication is the workflow's own Contracts step. The isolated copies live in a temporary directory
// inside this checkout and are removed afterwards. No host path is retained.
// scripts/contract-receipts.mjs (MSGR-1.10-SERVER) predates this engine and is left byte-identical:
// test/contracts/receipts.json cannot be regenerated once MSGR-1.10-SERVER has a published record.
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { copyFile, cp, mkdir, mkdtemp, readFile, readdir, realpath, rm, stat, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('../', import.meta.url)).replace(/\/$/, '')
export const sha256 = (text) => createHash('sha256').update(text).digest('hex')

/** Replaces `from` with `to`; refuses a mutation whose target is absent or not unique. */
export function mutate(text, from, to) {
  const at = text.indexOf(from)
  if (at < 0 || text.indexOf(from, at + 1) >= 0) throw new Error(`mutation target not unique: ${JSON.stringify(from)}`)
  return text.slice(0, at) + to + text.slice(at + from.length)
}

async function storeRecords(instance) {
  const names = (await readdir(join(instance, 'contracts'))).filter((n) => n.endsWith('.yaml')).sort()
  return Promise.all(names.map(async (file) => {
    const text = await readFile(join(instance, 'contracts', file), 'utf8')
    return { file: `contracts/${file}`, key: /^key: (\S+)$/m.exec(text)?.[1] ?? null, sha256: sha256(text) }
  }))
}
/** A private copy of the instance (config, normalized stories/dependencies, the whole contract store) plus candidates. */
async function isolate(instance, dir, candidates) {
  for (const sub of ['impl', 'normalized']) await mkdir(join(dir, sub), { recursive: true })
  for (const file of ['config.json', 'impl/config.json', 'normalized/stories.yaml', 'normalized/dependencies.yaml']) {
    await copyFile(join(instance, file), join(dir, file))
  }
  await cp(join(instance, 'contracts'), join(dir, 'contracts'), { recursive: true })
  for (const [file, text] of candidates) await writeFile(join(dir, 'contracts', file), text)
}
function run(command, args) {
  const r = spawnSync(command, args, { encoding: 'utf8', timeout: 120000 })
  return { exit: r.status, stdout: r.stdout ?? '', stderr: r.stderr ?? '' }
}
const sorted = (list) => [...(list ?? [])].sort()
const sameSet = (a, b) => JSON.stringify(sorted(a)) === JSON.stringify(sorted(b))

/**
 * config: { ticket, generatedBy, contractNames[], proposalFile, storeName, receiptsFile, mutationsFile,
 *   consumerFixtures: [{ key, coverage, file, storeName }], legacyRecords: [{ key, record, note }] }.
 * legacyRecords are store records this proposal maps against but never edits; their hashes are recorded.
 */
export async function collectReceipts(config, { kit, instance }) {
  const { ticket, contractNames, proposalFile, storeName, mutationsFile } = config
  const engine = join(kit, '.claude/skills/run-ticket-lane/engine')
  const gate = join(engine, 'contract_gate.py')
  const resolver = join(root, 'test/contracts/resolve_pair.py')
  const proposal = await readFile(join(root, proposalFile), 'utf8')
  const { mutations } = JSON.parse(await readFile(join(root, mutationsFile), 'utf8'))
  const fixtures = await Promise.all(config.consumerFixtures.map(async (f) => ({ ...f, text: await readFile(join(root, f.file), 'utf8') })))
  const store = await storeRecords(instance)
  for (const f of fixtures) {
    if (store.some((r) => r.key === f.key)) throw new Error(`${f.key} now has a registered store record: label it registered-store, not a fixture`)
  }
  if (store.some((r) => r.key === ticket)) throw new Error(`${ticket} already has a published record: receipts must name it as the stored producer`)
  // realpath: the lane resolves its instance dir, so an alias must not leak a host path.
  const tmp = await realpath(await mkdtemp(join(root, '.contract-receipts-')))
  // tmp lives inside the checkout, which may live inside the gantry checkout: replace innermost first.
  const realRoot = await realpath(root)
  const scrub = (text) => text.split(tmp).join('<isolated>').split(realRoot).join('<worktree>').split(root).join('<worktree>')
    .split(kit.replace(/\/$/, '')).join('<gantry>')
  try {
    const iso = join(tmp, 'instance'), bare = join(tmp, 'instance-no-consumer'), pub = join(tmp, 'instance-publish')
    await isolate(instance, iso, [[storeName, proposal], ...fixtures.map((f) => [f.storeName, f.text])])
    await isolate(instance, bare, [])
    await isolate(instance, pub, [])
    const resolvedRun = run('python3', [resolver, engine, iso, ticket, ...contractNames])
    if (resolvedRun.exit !== 0) throw new Error(`resolve_pair.py failed: ${scrub(resolvedRun.stderr)}`)
    const resolved = JSON.parse(resolvedRun.stdout)
    /** Per contract name: every consumer the lane resolved, labelled with its coverage, record identity and content hash. */
    const coverage = () => Object.fromEntries(contractNames.map((name) => [name, resolved[name].consumers.map((c) => {
      const fixture = fixtures.find((f) => f.key === c.key)
      const stored = store.find((r) => r.key === c.key)
      return fixture ? { key: c.key, coverage: fixture.coverage, record: fixture.file, sha256: sha256(fixture.text) }
        : { key: c.key, coverage: 'registered-store', record: stored?.file ?? null, sha256: stored?.sha256 ?? null }
    })]))
    const gateRun = (instanceDir, worktree, extra = []) => {
      const r = run('python3', [gate, instanceDir, ticket, '--worktree', worktree, ...extra])
      let verdict = null
      try { verdict = JSON.parse(r.stdout) } catch { verdict = null }
      return { exit: r.exit, verdict: verdict && JSON.parse(scrub(JSON.stringify(verdict))), stderr: scrub(r.stderr).slice(0, 2000) }
    }
    const noConsumerLine = (name) => `${name}: no consumers in the store — nothing can break`
    const sawEveryName = (verdict) => contractNames.every((name) => verdict?.contracts?.some((c) => c.name === name && c.type === 'mock') === true)
    const candidate = { key: ticket, source: 'candidate-proposal', record: proposalFile, sha256: sha256(proposal) }
    const scenarios = []

    const compatible = gateRun(iso, root)
    scenarios.push({ scenario: 'compatible candidate pair', expectedExit: 0, countsAsEvidence: true, producer: candidate,
      consumers: coverage(), ...compatible,
      pass: compatible.exit === 0 && compatible.verdict?.breaking === false && compatible.verdict?.error === false
        && sawEveryName(compatible.verdict) && contractNames.every((name) => resolved[name].consumers.length > 0
          && !compatible.verdict?.details?.includes(noConsumerLine(name))) })

    for (const m of mutations) {
      const text = mutate(proposal, m.from, m.to)
      const wt = join(tmp, `mutant-${scenarios.length}`)
      await mkdir(join(wt, 'contracts'), { recursive: true })
      await writeFile(join(wt, 'contracts', storeName), text)
      const r = gateRun(iso, wt)
      const couldNotRun = r.verdict?.details?.some((d) => d.startsWith(`${m.name}: could not run`)) === true
      scenarios.push({ scenario: m.scenario, name: m.name, expectedExit: m.expectedExit, countsAsEvidence: true,
        producer: { key: ticket, source: 'mutant-of-candidate-proposal', mutation: { from: m.from, to: m.to }, sha256: sha256(text) },
        consumers: coverage(), expectedBreakingConsumers: sorted(m.consumers), ...r,
        pass: r.exit === m.expectedExit && (m.expectedExit === 1
          ? r.verdict?.breaking === true && sameSet(r.verdict?.breaking_consumers, m.consumers)
          : couldNotRun && r.verdict?.error === true && r.verdict?.breaking === false) })
    }

    const noop = gateRun(bare, root)
    scenarios.push({ scenario: 'no consumer in the store (rejected as a no-op, never compatibility evidence)', expectedExit: 0,
      countsAsEvidence: false, producer: candidate, consumers: {}, ...noop,
      pass: noop.exit === 0 && contractNames.every((name) => noop.verdict?.details?.includes(noConsumerLine(name)) === true) })

    // Publish rehearsal: the same --publish the workflow runs, against a private copy of the real store.
    const published = gateRun(pub, root, ['--publish'])
    const storedText = await readFile(join(pub, 'contracts', storeName), 'utf8').catch(() => null)
    const readBack = JSON.parse(run('python3', [resolver, engine, pub, '__none__', ...contractNames]).stdout)
    const specOf = (from, name) => from[name]?.producers.find((p) => p.key === ticket)
    const specsEqual = contractNames.every((name) => specOf(readBack, name) !== undefined
      && JSON.stringify(specOf(readBack, name)) === JSON.stringify(specOf(resolved, name)))
    const fixtureLeaked = (await readdir(join(pub, 'contracts'))).some((n) => fixtures.some((f) => f.storeName === n))
    scenarios.push({ scenario: 'publish rehearsal on an isolated copy of the real store, read back', expectedExit: 0,
      countsAsEvidence: false, producer: candidate, consumers: {}, ...published,
      readBack: { record: `contracts/${storeName}`, sha256: storedText === null ? null : sha256(storedText),
        specEqualsProposal: specsEqual, copiedFiles: published.verdict?.copied_files ?? null, candidateFixturePublished: fixtureLeaked },
      pass: published.exit === 0 && published.verdict?.published === true && storedText !== null && specsEqual && !fixtureLeaked })

    const engineFiles = await Promise.all(['contract_gate.py', 'contract_checkers.py', 'lane_contracts.py'].map(async (file) =>
      ({ file, sha256: sha256(await readFile(join(engine, file), 'utf8')) })))
    const allCoverage = Object.values(coverage()).flat()
    return {
      ticket, generatedBy: config.generatedBy,
      command: `python3 <gantry>/.claude/skills/run-ticket-lane/engine/contract_gate.py <isolated>/instance ${ticket} --worktree <worktree|mutant>`,
      engine: engineFiles, assignedNames: [...contractNames], consumedNames: [], referencedFiles: [],
      producerProposal: { record: proposalFile, sha256: sha256(proposal) },
      consumerFixtures: fixtures.map((f) => ({ key: f.key, coverage: f.coverage, record: f.file, sha256: sha256(f.text) })),
      isolatedStore: { publishedRecords: store, candidates: [{ record: proposalFile, as: `contracts/${storeName}` },
        ...fixtures.map((f) => ({ record: f.file, as: `contracts/${f.storeName}` }))] },
      registeredStoreConsumers: allCoverage.filter((c) => c.coverage === 'registered-store'),
      legacyRecords: (config.legacyRecords ?? []).map((l) => ({ ...l, sha256: store.find((r) => r.file === l.record)?.sha256 ?? null })),
      resolved, scenarios, allPass: scenarios.every((s) => s.pass),
    }
  } finally {
    await rm(tmp, { recursive: true, force: true })
  }
}

/** CLI: node <config script> --kit <gantry checkout> --instance <MSGR board dir>; writes config.receiptsFile. */
export async function runReceiptsCli(config, argv = process.argv) {
  const arg = (flag) => { const i = argv.indexOf(flag); return i > 0 ? argv[i + 1] : undefined }
  const kit = arg('--kit') && resolve(arg('--kit')), instance = arg('--instance') && resolve(arg('--instance'))
  if (!kit || !instance || !(await stat(join(instance, 'contracts')).catch(() => null))) {
    console.error(`usage: node ${config.generatedBy} --kit <gantry checkout> --instance <MSGR board dir>`)
    process.exit(2)
  }
  const receipts = await collectReceipts(config, { kit: await realpath(kit), instance: await realpath(instance) })
  // Preserve complete evidence with less indentation so readiness can review the full diff.
  await writeFile(join(root, config.receiptsFile), JSON.stringify(receipts, null, 1) + '\n')
  for (const s of receipts.scenarios) console.log(`${s.pass ? 'ok' : 'FAIL'} - ${s.scenario}: exit ${s.exit} (want ${s.expectedExit})`)
  process.exit(receipts.allPass ? 0 : 1)
}

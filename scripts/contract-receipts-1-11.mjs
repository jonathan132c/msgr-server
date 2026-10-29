// Contract-gate receipts (MSGR-1.11-SERVER), the msgr-protocol-compatibility-v1 sibling of
// scripts/contract-receipts.mjs (which stays pinned to MSGR-1.10 by src/keys/prekey-contract.test.ts):
//   node scripts/contract-receipts-1-11.mjs --kit <gantry checkout> --instance <MSGR board dir>
// Runs the run-ticket-lane's own contract_gate.py against an ISOLATED copy of the instance contract
// store (never the live store) that holds this round's exact candidate producer proposal
// (contracts/msgr-1-11-server.yaml) and the MSGR-12.12-DESKTOP and MSGR-16.13-DESKTOP candidate-consumer
// expectation fixtures, then replays the deliberate field/wire mutations in test/contracts/mutations-1-11.json
// (producer edits, and a consumer-side edit for the real updateUrl nullable boundary). Each receipt binds
// the exit code and verdict to SHA-256 hashes of the exact producer/consumer/store records checked, and
// resolves the producer/name/consumer pairs through the lane's own readers (Lane.consumers_of /
// producers_of). It also records the no-consumer run (a no-op, never evidence) and a --publish rehearsal
// on a second isolated copy, read back. The real publication is the workflow's own Contracts step.
// Writes test/contracts/receipts-1-11.json, which src/compat/compat-contract.test.ts pins to the current
// proposal, fixture and vector bytes. The isolated copies live in a temporary directory inside this
// checkout and are removed afterwards. No host path is retained.
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { copyFile, cp, mkdir, mkdtemp, readFile, readdir, realpath, rm, stat, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

export const ticket = 'MSGR-1.11-SERVER'
export const contractName = 'msgr-protocol-compatibility-v1'
export const proposalFile = 'contracts/msgr-1-11-server.yaml'
const proposalStoreName = 'msgr-1-11-server.yaml'
export const receiptsFile = 'test/contracts/receipts-1-11.json'
export const mutationsFile = 'test/contracts/mutations-1-11.json'
/** Vectors the proposal cites for status, bodies and request headers; the mock checker never reads them, production tests do. */
export const citedFiles = Object.freeze(['src/compat/compat-vectors.json'])
/** Candidate consumers checked against the proposal: none is registered in the store, so each is an expectation fixture. */
export const consumerFixtures = Object.freeze([
  { key: 'MSGR-12.12-DESKTOP', coverage: 'expectation-fixture', file: 'test/contracts/msgr-12-12-desktop.expectation.yaml', storeName: 'msgr-12-12-desktop.yaml' },
  { key: 'MSGR-16.13-DESKTOP', coverage: 'expectation-fixture', file: 'test/contracts/msgr-16-13-desktop.expectation.yaml', storeName: 'msgr-16-13-desktop.yaml' },
])

const root = fileURLToPath(new URL('../', import.meta.url)).replace(/\/$/, '')
const sha256 = (text) => createHash('sha256').update(text).digest('hex')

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

export async function collectReceipts({ kit, instance }) {
  const engine = join(kit, '.claude/skills/run-ticket-lane/engine')
  const gate = join(engine, 'contract_gate.py')
  const resolver = join(root, 'test/contracts/resolve_pair.py')
  const proposal = await readFile(join(root, proposalFile), 'utf8')
  const { mutations } = JSON.parse(await readFile(join(root, mutationsFile), 'utf8'))
  const fixtures = await Promise.all(consumerFixtures.map(async (f) => ({ ...f, text: await readFile(join(root, f.file), 'utf8') })))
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
    const candidates = [[proposalStoreName, proposal], ...fixtures.map((f) => [f.storeName, f.text])]
    await isolate(instance, iso, candidates)
    await isolate(instance, bare, [])
    await isolate(instance, pub, [])
    const resolvedRun = run('python3', [resolver, engine, iso, ticket, contractName])
    if (resolvedRun.exit !== 0) throw new Error(`resolve_pair.py failed: ${scrub(resolvedRun.stderr)}`)
    const resolved = JSON.parse(resolvedRun.stdout)
    const coverage = (texts = {}) => resolved[contractName].consumers.map((c) => {
      const fixture = fixtures.find((f) => f.key === c.key)
      const stored = store.find((r) => r.key === c.key)
      return fixture ? { key: c.key, coverage: fixture.coverage, record: fixture.file, sha256: sha256(texts[c.key] ?? fixture.text) }
        : { key: c.key, coverage: 'registered-store', record: stored?.file ?? null, sha256: stored?.sha256 ?? null }
    })
    const gateRun = (instanceDir, worktree, extra = []) => {
      const r = run('python3', [gate, instanceDir, ticket, '--worktree', worktree, ...extra])
      let verdict = null
      try { verdict = JSON.parse(r.stdout) } catch { verdict = null }
      return { exit: r.exit, verdict: verdict && JSON.parse(scrub(JSON.stringify(verdict))), stderr: scrub(r.stderr).slice(0, 2000) }
    }
    const noConsumerLine = `${contractName}: no consumers in the store — nothing can break`
    const candidate = { key: ticket, source: 'candidate-proposal', record: proposalFile, sha256: sha256(proposal) }
    const scenarios = []

    const compatible = gateRun(iso, root)
    scenarios.push({ scenario: 'compatible candidate pair', expectedExit: 0, countsAsEvidence: true, producer: candidate,
      consumers: coverage(), ...compatible,
      pass: compatible.exit === 0 && compatible.verdict?.breaking === false && !compatible.verdict?.details?.includes(noConsumerLine)
        && compatible.verdict?.contracts?.some((c) => c.name === contractName && c.type === 'mock') === true })

    for (const m of mutations) {
      const index = scenarios.length
      let r, producer, consumers
      if (m.target === undefined) {
        const text = mutate(proposal, m.from, m.to)
        const wt = join(tmp, `mutant-${index}`)
        await mkdir(join(wt, 'contracts'), { recursive: true })
        await writeFile(join(wt, proposalFile), text)
        r = gateRun(iso, wt)
        producer = { key: ticket, source: 'mutant-of-candidate-proposal', mutation: { from: m.from, to: m.to }, sha256: sha256(text) }
        consumers = coverage()
      } else {
        // A consumer-side boundary: the producer is the unchanged candidate, one fixture is edited.
        const fixture = fixtures.find((f) => f.key === m.target)
        if (fixture === undefined) throw new Error(`mutation target ${m.target} is not a consumer fixture`)
        const text = mutate(fixture.text, m.from, m.to)
        const isoMutant = join(tmp, `instance-mutant-${index}`)
        await isolate(instance, isoMutant, [...candidates.filter(([name]) => name !== fixture.storeName), [fixture.storeName, text]])
        r = gateRun(isoMutant, root)
        producer = candidate
        consumers = coverage({ [fixture.key]: text }).map((c) => (c.key === fixture.key ? { ...c, mutation: { from: m.from, to: m.to } } : c))
      }
      const named = JSON.stringify([...(r.verdict?.breaking_consumers ?? [])].sort()) === JSON.stringify([...m.breaking].sort())
      const couldNotRun = r.verdict?.details?.some((d) => d.startsWith(`${contractName}: could not run`)) === true
      scenarios.push({ scenario: m.scenario, expectedExit: m.expectedExit, countsAsEvidence: true, producer, consumers, ...r,
        pass: r.exit === m.expectedExit && (m.expectedExit === 1
          ? named && r.verdict?.breaking === true
          : couldNotRun && r.verdict?.error === true && r.verdict?.breaking === false) })
    }

    const noop = gateRun(bare, root)
    scenarios.push({ scenario: 'no consumer in the store (rejected as a no-op, never compatibility evidence)', expectedExit: 0,
      countsAsEvidence: false, producer: candidate, consumers: [], ...noop,
      pass: noop.exit === 0 && noop.verdict?.details?.includes(noConsumerLine) === true })

    // Publish rehearsal: the same --publish the workflow runs, against a private copy of the real store.
    const published = gateRun(pub, root, ['--publish'])
    const storedText = await readFile(join(pub, 'contracts', proposalStoreName), 'utf8').catch(() => null)
    const readBack = JSON.parse(run('python3', [resolver, engine, pub, '__none__', contractName]).stdout)[contractName]
    const proposedSpec = resolved[contractName].producers.find((p) => p.key === ticket)?.spec
    const storedSpec = readBack.producers.find((p) => p.key === ticket)?.spec
    const fixtureLeaked = (await readdir(join(pub, 'contracts'))).some((n) => consumerFixtures.some((f) => f.storeName === n))
    scenarios.push({ scenario: 'publish rehearsal on an isolated copy of the real store, read back', expectedExit: 0,
      countsAsEvidence: false, producer: candidate, consumers: [], ...published,
      readBack: { record: `contracts/${proposalStoreName}`, sha256: storedText === null ? null : sha256(storedText),
        specEqualsProposal: JSON.stringify(storedSpec) === JSON.stringify(proposedSpec), copiedFiles: published.verdict?.copied_files ?? null,
        candidateFixturePublished: fixtureLeaked },
      pass: published.exit === 0 && published.verdict?.published === true && storedText !== null && storedSpec !== undefined
        && JSON.stringify(storedSpec) === JSON.stringify(proposedSpec) && !fixtureLeaked })

    const engineFiles = await Promise.all(['contract_gate.py', 'contract_checkers.py', 'lane_contracts.py'].map(async (file) =>
      ({ file, sha256: sha256(await readFile(join(engine, file), 'utf8')) })))
    return {
      ticket, contractName, generatedBy: 'scripts/contract-receipts-1-11.mjs',
      command: `python3 <gantry>/.claude/skills/run-ticket-lane/engine/contract_gate.py <isolated>/instance ${ticket} --worktree <worktree|mutant>`,
      engine: engineFiles, assignedNames: [contractName], consumedNames: [], referencedFiles: [],
      citedFiles: await Promise.all(citedFiles.map(async (file) => ({ file, sha256: sha256(await readFile(join(root, file), 'utf8')),
        checkedBy: 'production tests (src/compat/policy.test.ts, src/compat/http-gate.test.ts, src/compat/websocket-compat.test.ts); the mock checker never reads it' }))),
      producerProposal: { record: proposalFile, sha256: sha256(proposal) },
      consumerFixtures: fixtures.map((f) => ({ key: f.key, coverage: f.coverage, record: f.file, sha256: sha256(f.text) })),
      isolatedStore: { publishedRecords: store, candidates: [{ record: proposalFile, as: `contracts/${proposalStoreName}` },
        ...fixtures.map((f) => ({ record: f.file, as: `contracts/${f.storeName}` }))] },
      registeredStoreConsumers: coverage().filter((c) => c.coverage === 'registered-store'),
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
    console.error('usage: node scripts/contract-receipts-1-11.mjs --kit <gantry checkout> --instance <MSGR board dir>')
    process.exit(2)
  }
  const receipts = await collectReceipts({ kit: await realpath(kit), instance: await realpath(instance) })
  await writeFile(join(root, receiptsFile), JSON.stringify(receipts, null, 2) + '\n')
  for (const s of receipts.scenarios) console.log(`${s.pass ? 'ok' : 'FAIL'} - ${s.scenario}: exit ${s.exit} (want ${s.expectedExit})`)
  process.exit(receipts.allPass ? 0 : 1)
}

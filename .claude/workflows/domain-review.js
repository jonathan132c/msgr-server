export const meta = {
  name: "domain-review",
  description: "Review the current diff across msgr-server's domains, adversarially verify each finding, then run the quality gate.",
  phases: [{ title: "Review" }, { title: "Verify" }, { title: "Gate" }],
};

// BEGIN PLAN-REVIEW MODEL FALLBACK
// Runtime 2.1.295 returns null on terminal API errors (including exhausted credits).
// It also uses null for a skipped/blocked spawn: the API exposes no reason to the script.
// Retry once with identical permissions/schema; guards run again and both-null stays failure.
// Only explicitly Fable-pinned planning/review calls participate. Never retry a thrown
// cancellation, policy/permission denial, schema error, or a successful negative verdict.
// Kept byte-identical across workflows and generated domain-review by the routing selftest.
const modelAgent = agent;
agent = async function modelFallback(prompt, opts = {}) {
  if (!["claude-fable-5", "claude-fable-5-1", "fable"].includes(opts.model)) return modelAgent(prompt, opts);
  try {
    const result = await modelAgent(prompt, opts);
    if (result !== null) return result;
  } catch (error) {
    const message = String(error && error.message || error);
    if (/abort|cancel|permission|policy|safety|classifier|budget|structuredoutput|schema/i.test(message) ||
        !/credit balance is too low|insufficient credits|credits? (?:exhausted|depleted)|overloaded|does not support this model|(?:model.*(?:unavailable|not available|not found|not supported|does not exist|may not exist|access)|(?:503|529)(?:$|[^0-9]))/i.test(message)) throw error;
  }
  log("Fable produced no usable result; retrying once on Opus: " + (opts.label || opts.phase || "review"));
  return modelAgent(prompt, { ...opts, model: "claude-opus-5-5" });
};
// END PLAN-REVIEW MODEL FALLBACK

// Domains generated from the project's subsystems — each reviews only its own paths.
const DOMAINS = [
  {
    "key": "relay-server",
    "paths": [
      "src/server/",
      "src/registration/",
      "src/accounts/",
      "src/keys/",
      "src/messages/",
      "src/groups/",
      "src/delivery/",
      "src/compat/",
      "src/push/",
      "src/calling/",
      "src/profiles/",
      "src/attachments/",
      "src/backups/",
      "src/devices/",
      "src/provisioning/",
      "src/discovery/",
      "src/metrics/",
      "src/db/",
      "src/config.ts",
      "src/version.ts",
      "src/testing/",
      "migrations/"
    ],
    "desc": "Fastify relay service: registration, accounts/usernames/blocks, prekeys, ciphertext mailbox, groups, WebSocket delivery, push wake, TURN, profiles, attachments, backups, devices/provisioning, discovery, compat gate, auth/rate limits, config and DB layer"
  },
  {
    "key": "relay-security",
    "paths": [
      "src/auth/",
      "src/crypto/",
      "src/backups/signature.ts",
      "src/server/app.ts",
      "src/config.ts",
      ".env.example",
      "docs/discovery.md"
    ],
    "desc": "E2EE relay security posture: no plaintext/decrypt path, secrets only from env, device auth, rate limiting, crypto hashing, log redaction"
  },
  {
    "key": "wire-contracts",
    "paths": [
      "contracts/",
      "test/contracts/",
      "scripts/contract-receipts-lib.mjs",
      "scripts/contract-receipts.mjs",
      "scripts/contract-receipts-1-11.mjs",
      "scripts/contract-receipts-1-13.mjs",
      "scripts/group-contract-receipts.mjs",
      "scripts/attachment-contract-receipts.mjs",
      "scripts/backup-contract-receipts.mjs",
      "scripts/envelope-contract-receipts.mjs",
      "src/testing/contract-pins.ts"
    ],
    "desc": "Server-owned wire contracts and contract_gate.py receipts pinned by *-contract.test.ts against client expectation fixtures"
  },
  {
    "key": "deploy-stack",
    "paths": [
      "Dockerfile",
      ".dockerignore",
      "deploy/",
      "scripts/deploy/",
      "scripts/ci/compose-no-literal-secrets.sh",
      ".github/workflows/deploy.yml",
      "src/deploy/"
    ],
    "desc": "Production image and compose stack (postgres, server, Caddy TLS edge, coturn), nightly deploy and CI-side deploy checks"
  },
  {
    "key": "toolchain-gate",
    "paths": [
      "package.json",
      "package-lock.json",
      "tsconfig.json",
      "vitest.config.ts",
      ".nvmrc",
      "scripts/gate/with-pg.sh",
      "scripts/ci/coverage-check.mjs",
      "scripts/ci/coverage-signal.mjs",
      "coverage-baseline.json",
      "test/flake_hunt.sh",
      ".github/workflows/claude-quality-gate.yml",
      ".claude/gate-plan.json"
    ],
    "desc": "Build/test toolchain and gate config: tsconfig strictness, vitest pool pinning, dependencies, coverage scripts, the scratch-Postgres gate wrapper and CI gate workflow"
  },
  {
    "key": "signal-spec",
    "paths": [
      "docs/signal-blueprint.md",
      "docs/manual-tests.md",
      "docs/push-alerts.md"
    ],
    "desc": "Signal protocol build reference and manual verification docs that tickets cite for prekeys, sessions, mailbox, sealed sender and groups"
  }
];

// Quality-gate command string — emitted as a JSON string literal so it is safe
// regardless of what characters the gate commands contain.
const GATE_CMDS = "npm ci --ignore-scripts && npm run typecheck && bash scripts/gate/with-pg.sh && npm run build";

const FINDINGS_SCHEMA = {
  type: "object",
  properties: {
    findings: {
      type: "array",
      items: {
        type: "object",
        properties: {
          title:    { type: "string" },
          file:     { type: "string" },
          severity: { type: "string" },
          detail:   { type: "string" },
        },
        required: ["title", "file", "severity"],
      },
    },
  },
  required: ["findings"],
};

const VERDICT_SCHEMA = {
  type: "object",
  properties: { real: { type: "boolean" }, reason: { type: "string" } },
  required: ["real", "reason"],
};

if (!DOMAINS.length) {
  log("No domains configured for domain-review.js — nothing to review.");
  return { confirmed: [], gate: null, clean: true };
}

log("Reviewing the current diff across " + DOMAINS.length + " domain(s).");

phase("Review");
phase("Verify");

const results = await pipeline(
  DOMAINS,
  (d) => agent(
    "Review the current git diff (run git diff and git diff --staged; if both are empty, diff against the merge-base with the default branch) for changes under these paths: " + d.paths.join(", ") + ". Domain: " + d.desc + ". Report only real correctness, contract, or invariant defects in these paths — skip style. If the diff does not touch your paths, return an empty findings array.",
    { label: "review:" + d.key, phase: "Review", model: "claude-opus-5-5", schema: FINDINGS_SCHEMA }
  ),
  (review, d) => parallel((review && review.findings ? review.findings : []).map((f) => () =>
    agent(
      "Adversarially verify this review finding against the actual diff. Default to real=false unless you can confirm it from the diff. Finding: " + JSON.stringify(f),
      { label: "verify:" + d.key, phase: "Verify", model: "claude-opus-5-5", schema: VERDICT_SCHEMA }
    ).then((v) => ({ ...f, domain: d.key, verdict: v }))
  ))
);

const confirmed = results.flat().filter(Boolean).filter((f) => f.verdict && f.verdict.real);

phase("Gate");
const gate = await agent(
  "Run the project quality gate and report pass/fail with any failing output. Commands: " + GATE_CMDS + ". Do not fix anything — just report precisely.",
  { label: "quality-gate", phase: "Gate", model: "haiku", schema: { type: "object", properties: { passed: { type: "boolean" }, details: { type: "string" } }, required: ["passed"] } }
);

return { confirmed, gate, clean: confirmed.length === 0 && gate.passed };

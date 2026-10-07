export const meta = {
  name: "domain-review",
  description: "Review the current diff across msgr-server's domains, adversarially verify each finding, then run the quality gate.",
  phases: [{ title: "Review" }, { title: "Verify" }, { title: "Gate" }],
};

// Domains generated from the project's subsystems — each reviews only its own paths.
const DOMAINS = [
  {
    "key": "relay-server",
    "paths": [
      "src/",
      ".env.example",
      ".gitignore"
    ],
    "desc": "The fastify relay service runtime: HTTP/WS entrypoint, routes, env-driven configuration and build identity. Owns the security posture: ciphertext-only storage/forwarding (no decrypt path ever), JSON schema on every route's body/params/query, secrets only from env, plain HTTP/WS behind a TLS-terminating proxy. HOTSPOTS: src/server/main.ts (entrypoint and de-facto shared kernel; every future route registers here - review route additions for a declared schema) and src/version.ts (buildSha from MSGR_BUILD_SHA). .env.example is in scope because it must list keys, never values. Future registration, device auth, prekey, mailbox and push modules land under src/ and belong here until split out."
  },
  {
    "key": "toolchain-gate",
    "paths": [
      "vitest.config.ts",
      "tsconfig.json",
      "package.json",
      "package-lock.json",
      ".nvmrc"
    ],
    "desc": "Build, typecheck and test configuration that defines the repo's single gate (npm ci --ignore-scripts && npm run typecheck && npm test). HOTSPOT: vitest.config.ts (highest churn x size; pins maxWorkers 4 and 20s test/hook timeouts so shared-host CPU starvation across concurrent delivery lanes does not produce false timeouts - do not unpin). tsconfig.json enforces strict TypeScript (strict, noUncheckedIndexedAccess, exactOptionalPropertyTypes, verbatimModuleSyntax, NodeNext) and must not be weakened. package.json/.nvmrc pin Node 22 and the scripts the gate calls; package-lock.json pins dependencies for npm ci."
  },
  {
    "key": "protocol-reference",
    "paths": [
      "docs/"
    ],
    "desc": "The Signal blueprint build reference that tickets cite for protocol behavior (XEdDSA, X3DH/PQXDH, Double Ratchet, Sesame session housekeeping, ML-KEM Braid, server components and build order). Changes here alter what implementers treat as the spec; flag anything that contradicts the README security posture or the published Signal specs, and note the doc's own confidence levels (core crypto high; groups/sealed sender/calls medium, verify before building)."
  }
];

// Quality-gate command string — emitted as a JSON string literal so it is safe
// regardless of what characters the gate commands contain.
const GATE_CMDS = "npm ci --ignore-scripts && npm run typecheck && npm test && npm run build";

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
    { label: "review:" + d.key, phase: "Review", model: "sonnet", schema: FINDINGS_SCHEMA }
  ),
  (review, d) => parallel((review && review.findings ? review.findings : []).map((f) => () =>
    agent(
      "Adversarially verify this review finding against the actual diff. Default to real=false unless you can confirm it from the diff. Finding: " + JSON.stringify(f),
      { label: "verify:" + d.key, phase: "Verify", model: "sonnet", schema: VERDICT_SCHEMA }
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

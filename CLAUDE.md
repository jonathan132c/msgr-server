# msgr-server

Relay backend for msgr, a Signal-style end-to-end-encrypted messenger: a Node 22 / TypeScript / fastify service that handles phone registration, device auth, prekey distribution, a ciphertext mailbox with WebSocket delivery and push wake, relaying ciphertext without ever holding a key that could open it (currently at the service skeleton: fail-closed config, /healthz, redacting structured logs, strict validation and the error envelope).

## Project Layout
```
subprojects/repos/msgr-server/
  src/                  all TypeScript source (tsconfig rootDir); tests colocated as *.test.ts
  src/server/main.ts    entrypoint (top-level await): loadConfigOrReport (stderr + exit 1 on a bad config), then buildApp + listen on PORT (default 8080, host 0.0.0.0)
  src/server/entry.ts   container entrypoint (MSGR-1.9, dist/server/entry.js in the image): config check -> migrations in-process -> import main.ts; a bad config or failed migration exits non-zero without starting the server
  src/server/app.ts     buildApp(config, opts): redacting pino logger with reqId, strict ajv, {error:{code,message,requestId}} envelope, GET /healthz
  src/registration/     MSGR-1.3 registration sessions: e164 normaliser, RegistrationSessionStore (pg, FOR UPDATE), log/twilio senders, /v1 routes, expiry sweep
  src/accounts/         MSGR-1.4 AccountStore (register/re-register in one tx with the session claim, registration lock, verifyDevice with dummy-hash timing, touchLastSeen) + PUT/DELETE /v1/accounts/registration-lock; MSGR-2.10 deleteAccount (one tx erasing every per-account row, extended by later per-account tables) + primary-only DELETE /v1/accounts/me closing the account's sockets with 4401 after the 204; MSGR-2.1 usernames: UsernameStore (5-minute reservations, random free discriminator 01-99 under a per-nickname advisory lock, confirm/delete/lookup by SHA-256 hash), the committed reserved-nickname list, and the /v1/accounts/username routes with their per-caller USERNAME_LOOKUP_PER_MIN limiter; MSGR-2.4 username links: UsernameLinkStore (one random 128-bit link id per account -> client-encrypted username ciphertext, replaced on re-mint, revoked by DELETE and by username change/delete), POST/DELETE /v1/accounts/username/link (authed) and the UNAUTHENTICATED root-app GET /v1/accounts/username/link/:linkId with its per-IP USERNAME_LINK_RESOLVE_PER_MIN limiter; MSGR-2.5 blocks: BlockStore ((blocker, blocked) pairs, MAX_BLOCKS 1024 per account, any well-formed aci) and PUT/DELETE /v1/accounts/blocks/:aci + GET /v1/accounts/blocks ({blocks}) with no access-log line naming the target; deleteAccount removes block rows in both directions
  src/keys/             MSGR-1.5 KeyStore (PUT /v1/keys upload with identity/length/pool-cap checks, GET /v1/keys/count, GET /v1/keys/:aci/:deviceId popping one-time keys via DELETE…RETURNING + FOR UPDATE SKIP LOCKED) + its per-caller BUNDLE_FETCH_PER_MIN limiter; MSGR-1.10 parseKeyUpload wire formats measured from native libsignal (Curve25519 serialized 0x05+32, Kyber-1024 RAW 1568 without its 0x08 type byte, 64-byte signatures over the serialized key), retained public vectors native-prekey-vectors.json from src/testing/prekey-vectors.ts, contract contracts/msgr-1-10-server.yaml with contract_gate.py receipts (scripts/contract-receipts.mjs -> test/contracts/receipts.json, pinned by src/keys/prekey-contract.test.ts)
  src/messages/         MSGR-1.6 ciphertext mailbox: MessageStore (PUT /v1/messages/:aci batch in one tx, 409 missing/extra and 410 stale device checks, 10k-per-device cap; MSGR-2.5 a batch from a sender the recipient blocked answers 200 like a stored one but stores, notifies and logs nothing; MSGR-1.7 listPending/deleteByGuid behind GET /v1/messages and DELETE /v1/messages/:guid; MSGR-8.1 an item's optional callOffer flag, call envelopes only and never stored, makes the wake a call-offer one), envelope-type codes, post-commit MailboxNotifier (every-device listeners get a WakeKind: ordinary | call-offer), expiry sweep
  src/groups/           MSGR-6.1 groups: GroupStore (random id, roster {aci, role admin|member|pending} capped at 1,000, revision counter with 409 on mismatch, four admins|members permissions, opaque stateCiphertext <= 64 KiB, invite links stored as SHA-256 with pending joins under inviteLinkApproval) and POST/GET/PATCH /v1/groups[/:id], PUT /v1/groups/:id/messages (1:1 409/410 device rules over every active member's devices, the sending device optional, envelopes tagged groupId, blockers dropped silently), POST /v1/groups/:id/invite-link, POST /v1/groups/join/:linkId; lock order (mailbox_lock_slots rows FOR UPDATE ascending, one per member, no shared lock table entry each, MSGR-11.11 -> group row -> devices; membership writers group row -> accounts) documented in group-store.ts; deleteAccount leaves every group and bumps its revision; MSGR-1.14 server-owned contracts msgr-server-create-group-request-v1 / -patch-group-request-v1 / -group-record-response-v1 in contracts/msgr-1-14-server.yaml (built from the CREATE_/PATCH_/GROUP_RECORD_FIELDS and role/level constants exported by routes.ts, equivalence map vs the legacy MSGR-6.2-ANDROID names in its header) with contract_gate.py receipts (scripts/group-contract-receipts.mjs -> test/contracts/group-receipts.json against the MSGR-6.4-ANDROID / MSGR-6.5-IOS expectation fixtures, pinned by src/groups/group-contract.test.ts)
  src/delivery/         MSGR-1.7 WebSocket delivery (/v1/websocket and /websocket): manual upgrade auth + per-IP limit, ConnectionRegistry (one socket per device, 4409 on replace, closeAccount -> 4401 on account deletion), drain/ack loop capped at 100 in flight, 30 s heartbeat
  src/push/             MSGR-1.8 push wake: PushTokenStore (one APNs/FCM token per device), PUT/DELETE /v1/accounts/push, PushSender port (APNs HTTP/2 + ES256 provider JWT, FCM v1 + RS256 OAuth, log and loud-failing unconfigured senders), PushWaker (mailbox subscribeAll -> skip live sockets -> 10 s per-device debounce -> content-free wake; drops 410/UNREGISTERED tokens), PushMetrics; MSGR-8.1 an apns-voip PushKit token stored beside the regular one (DELETE removes both), and a call-offer wake goes to it as an empty-aps VoIP push (priority 10, <topic>.voip, sharing the background sender's HTTP/2 connection and provider JWT), falling back to the regular token (FCM's wake is already high-priority data-only) on none or a dead one
  src/calling/          MSGR-8.1 TURN: TurnCredentialIssuer (coturn use-auth-secret: username <expiry>:<aci>, password base64(HMAC-SHA1(TURN_SECRET, username)), 1-hour TTL) + verifyTurnCredential reference check, and GET /v1/calling/turn ({username, password, uris, ttl}; 503 without TURN_*)
  src/profiles/         MSGR-2.2-SERVER encrypted profiles: ProfileStore (upsert under the accounts row lock returning the replaced avatar_key, read joined with identity_keys), PUT /v1/profile (decoded <= 4 KiB ciphertexts, caller-owned avatarKey), GET /v1/profile/:aci (10-minute signed avatar GET URL; MSGR-2.13 required updatedAt, the change signal; MSGR-11.48 serves it as profiles.version, an opaque random token fresh on every write and compared for equality only, never the write time), POST /v1/profile/avatar/upload-url; ObjectStore port (S3ObjectStore hand-rolled SigV4 presigning with content-length signed and capped at 1 MiB, InMemoryObjectStore for tests, UnconfiguredObjectStore -> 503; MSGR-5.1 caps uploads per key prefix via objectMaxBytes: avatars/ 1 MiB, attachments/ 100 MiB; MSGR-9.1 backups/ 5 GiB, backup-media/ 100 MiB + AEAD overhead) and the post-commit object delete
  src/attachments/      MSGR-5.1 attachment store: AttachmentStore (id,size,created_at,uploader_aci only; object key derived as attachments/<id>), POST /v1/attachments/upload-url (1 h, <=100 MiB signed content-length, 100/h + 1 GiB/day per account), GET /v1/attachments/:attachmentId/download-url (10 min, any authenticated device), 45-day expiry sweep (object first, then row; a tick is skipped while a sweep is still in flight); account deletion sets uploader_aci NULL; MSGR-1.15 server-owned contracts msgr-server-attachment-upload-url-request-v1 / -upload-url-response-v1 / -blob-put-v1 / -download-url-response-v1 in contracts/msgr-1-15-server.yaml (built from the UPLOAD_URL_REQUEST_/UPLOAD_URL_RESPONSE_/UPLOAD_HEADERS_/DOWNLOAD_URL_RESPONSE_ constants exported by routes.ts and the stores' signed content-length header, equivalence map vs the legacy MSGR-5.4-ANDROID / MSGR-5.5-IOS names in its header, including the blob-put Content-Length vs content-length spelling difference) with contract_gate.py receipts (scripts/attachment-contract-receipts.mjs -> test/contracts/attachment-receipts.json against the MSGR-5.14-ANDROID / MSGR-5.15-IOS expectation fixtures, pinned by src/attachments/attachment-contract.test.ts)
  src/backups/          MSGR-9.1 secure backups (root app, outside device auth): BackupStore (backup_id, auth PUBLIC key, random generation the object keys derive from, tier, byte counts, timestamps; 180-day expiry on the DB clock; deleteBackup queues backup_deletions re-deletes), signature.ts (the ONLY @signalapp/libsignal-client touchpoint, AGPL: XEdDSA verify over METHOD\npath\nts\nsha256(body), 5-minute window, one fixed 401; 404 for a fresh request naming no live backup), PUT /v1/backups/auth, POST /v1/backups/upload-url (100 MiB free / 5 GiB paid, else 413), POST /v1/backups/media/upload-url (paid only), GET /v1/backups/media/:mediaId/download-url, GET /v1/backups/info, PUT /v1/backups/tier (SubscriptionProvider, stub in P2), DELETE /v1/backups, hourly sweep; deleteAccount leaves backups alone; MSGR-1.12 server-owned contracts msgr-server-backups-auth-v1 / -upload-url-v1 / -upload-url-response-v1 / -media-upload-url-v1 / -media-download-url-response-v1 / -info-response-v1 / -tier-v1 / -delete-v1 in contracts/msgr-1-12-server.yaml (built from the BACKUP_*_FIELDS / _REQUIRED / BACKUP_TIER_VALUES constants exported by routes.ts and signature.ts's header names, equivalence/difference map vs the legacy MSGR-9.2-ANDROID backups-* names in its header) with contract_gate.py receipts (scripts/backup-contract-receipts.mjs -> test/contracts/backup-receipts.json against the MSGR-9.4/9.5/9.6/9.7-IOS expectation fixtures, each mutation attributed to exactly its name's consumers, pinned by src/backups/backup-contract.test.ts; every published and runtime-only fact probed through the real routes by src/backups/backup-contract-probes.test.ts)
  src/devices/          MSGR-7.1 linked devices: DeviceStore (one-time link codes stored as SHA-256 with a 10-minute TTL, link under a per-account advisory lock with the 5-device cap, list, unlink with explicit mail delete), POST /v1/devices/link-code + GET /v1/devices + DELETE /v1/devices/:deviceId (primary-only; a linked device may unlink itself), unauthenticated PUT /v1/devices/link (per-IP limit, 409 cap / 410 used or expired), 45-day idle sweep that never touches device 1
  src/provisioning/     MSGR-7.1 provisioning relay: memory-only ProvisioningRegistry (unauthenticated WS /v1/provisioning/address and /provisioning/address, routed by the delivery upgrade listener; first frame {address}, one envelope then close, 10-minute timeout) + device-authenticated PUT /v1/provisioning/:address (16 KiB body, envelope shape only, never stored or logged)
  src/metrics/          MetricsRegistry (Prometheus text counters) + DeliveryMetrics (pushed/acked/re-delivered) served by CIDR-gated GET /metrics
  src/auth/             device-auth preHandler (Basic <aci>.<deviceId>:<password>, one fixed 401) and in-process token-bucket rate limiter (per IP onRequest, per account after auth)
  src/server/http.ts    shared reply helpers/schemas (error envelope, 429 body, clientIp, API_PREFIX)
  src/crypto/           number-hash (HMAC), username-hash (plain SHA-256 of the canonical nickname.NN), code-hash (Argon2id via @node-rs/argon2), destination-seal (AES-GCM sealed session destination)
  src/deploy/           MSGR-1.9 tests that parse the deploy artifacts (compose.yml, Caddyfile, Dockerfile, CI workflow)
  src/testing/          test-only helpers (LogCapture, testConfig, scratch-DB pools, raw WebSocket client); no *.test.ts suffix so vitest never collects them
  migrations/           forward-only NNNN_name.sql (0004 = registration_sessions, 0005 = accounts.registration_lock_at, 0006 = messages.client_timestamp + expires_at index, 0007 = accounts.username_hash + username_reservations, 0008 = push_tokens, 0009 = username_links, 0010 = link_codes + idle linked-device index, 0011 = blocks, 0012 = profiles: ciphertext-only name/about + avatar_key, 0013 = attachments: id, size, created_at, uploader_aci only, 0014 = groups + group_members + group_invite_links + messages.group_id, 0015 = mailbox_lock_slots: 65,536 seeded rows every mailbox writer locks FOR UPDATE, 0016 = push_tokens keyed (aci, device_id, platform): one regular token + one apns-voip token per device, 0017 = backups + backup_media + backup_deletions: no column that could decrypt an archive, 0018 = profiles.version: the opaque per-write token GET serves as updatedAt)
  src/config.ts         typed config contract parsed once from env; rejects unknown MSGR_* keys; configDigest over non-secret keys
  src/version.ts        buildSha from MSGR_BUILD_SHA, "dev" fallback
  src/discovery/        contact discovery (MSGR-2.3): POST /v1/discovery/numbers hashed lookup, GET /v1/discovery/pepper; limits in src/auth/{sliding-window,daily-budget}.ts
  src/version.test.ts   vitest coverage of buildSha env handling
  Dockerfile            MSGR-1.9 multi-stage image: node:22 build -> distroless nodejs22-debian12, USER nonroot, CMD dist/server/entry.js (.dockerignore keeps the context to package*.json, tsconfig.json, src/, migrations/)
  deploy/               MSGR-1.9 production stack: compose.yml (postgres:16 + healthcheck, server with no host port, caddy TLS edge), Caddyfile (headers, 1 MiB body limit, /v1/messages/* and /v1/groups/* 17 MiB exceptions), .env.example (every deploy key), initdb/10-app-role.sh (MSGR-11.3: idempotent least-privilege APP_DB_USER that owns POSTGRES_DB; the server never connects as POSTGRES_USER), turnserver.conf + the coturn service (MSGR-8.1: use-auth-secret, TURN_SECRET appended from env at start, private peers denied), README.md (first boot, upgrade, rotation, backups, TURN ports)
  scripts/ci/compose-no-literal-secrets.sh  CI check that every compose environment value is a ${VAR} interpolation (no env_file)
  docs/manual-tests.md  human-only verification steps by id (MSGR-1.9-SERVER — live deploy / running stack, MSGR-11.3-SERVER — least-privilege DB role, MSGR-8.1-SERVER — coturn accepts issued credentials)
  docs/signal-blueprint.md  Signal protocol/feature build reference (X3DH/PQXDH, Double Ratchet, Sesame, server components, build order)
  docs/discovery.md     contact discovery's honest privacy ceiling, rate limits and the pepper/seal-secret split
  dist/                 tsc output (gitignored); npm start runs dist/server/main.js
  vitest.config.ts      pinned worker pool (max 4) and 20s test/hook timeouts
  tsconfig.json         strict compiler settings (noUncheckedIndexedAccess, exactOptionalPropertyTypes, ...)
  package.json          scripts: build, typecheck, lint, test, start
  .env.example          env keys the server reads (keys only, never real values)
  .nvmrc                Node 22 pin
  .audit/               architecture-recovery scan artifacts (inventory, draft module model)
```

## Code Conventions
- ESM throughout ("type": "module"); relative imports use the .js extension (e.g. import('./version.js')) per NodeNext resolution.
- Access env vars with bracket notation (process.env['PORT']) as required by noPropertyAccessFromIndexSignature-style strictness and noUncheckedIndexedAccess.
- Tests are colocated next to the code they cover as src/**/*.test.ts and use vitest (describe/it/expect, vi.stubEnv + vi.unstubAllEnvs, vi.resetModules for fresh module-level env reads).
- Single quotes, no semicolons, 2-space indentation in TypeScript sources.
- Module-level exported constants carry a one-line JSDoc stating their source and fallback.
- Entrypoint uses top-level await for app.listen; host 0.0.0.0, PORT default 8080.
- Comments explain why (e.g. the vitest pool pinning rationale) rather than what.

## Key Invariants — Never Break These
- No plaintext message ever reaches the server: clients encrypt end to end; the server stores and forwards ciphertext and metadata only and must have no code path that could decrypt (README Security posture).
- Secrets only from env: database URLs, push credentials and signing keys come from the deployment environment; nothing secret is committed; .env/.env.local stay gitignored; .env.example lists keys, never real values.
- Every fastify route declares a JSON schema for its body, params and query; unvalidated input is rejected before any handler runs.
- TLS terminates at the edge: the server speaks plain HTTP/WS behind a TLS-terminating proxy and is never exposed to the internet directly.
- The gate is exactly `npm ci --ignore-scripts && npm run typecheck && npm test`; a change is not done until it exits 0 locally (CI runs the same).
- tsconfig strictness (strict, noUncheckedIndexedAccess, exactOptionalPropertyTypes, noImplicitOverride, verbatimModuleSyntax, isolatedModules) must not be relaxed.
- vitest.config.ts keeps the worker pool pinned (maxWorkers 4) and 20000ms test/hook timeouts; unpinning reintroduces false timeouts when several delivery lanes gate concurrently on a shared host.
- buildSha comes from MSGR_BUILD_SHA and falls back to "dev" when unset or empty (pinned by src/version.test.ts).
- Do not copy or link Signal's AGPL code or use Signal trademarks; implement from the published specs (docs/signal-blueprint.md licensing cautions).
- Divergence to watch: `npm run lint` is only an alias for tsc --noEmit (no ESLint/formatter configured).

<!-- BEGIN gantry (generated inventory — kept in sync by /scaffold-bootstrap & /scaffold-update; do not hand-edit between these markers) -->

## Quality Gate
```bash
npm ci --ignore-scripts
npm run typecheck
npm test
npm run build
```
Run `/quality-gate` to run the full gate automatically.

## Custom Skills
- `/quality-gate` — Use when checking a change is done - runs msgr-server's exact gate (npm ci --ignore-scripts, typecheck, test, build) and reports pass/fail.
- `/run-relay-server` — Use when starting the msgr relay server locally to see a change working end to end - builds, starts it on PORT, and probes GET /healthz.

## Custom Agents
- the `relay-server-engineer` agent — Use when adding or changing relay server code under src/ - a new fastify route, registration/device-auth/prekey/mailbox/push module, WebSocket delivery, env-driven config, or the build-sha module - or when someone asks to implement a MSGR SERVER ticket's server-side behavior.
- the `relay-security-reviewer` agent — Use when reviewing a diff under src/ or .env.example for the relay's security posture - "is this route safe", "does this leak plaintext or secrets", "review the mailbox/prekey/auth change" - before it ships.
- the `toolchain-config-reviewer` agent — Use when a change touches vitest.config.ts, tsconfig.json, package.json, package-lock.json or .nvmrc - "bump a dependency", "why are tests timing out", "loosen this compiler flag", "add a lint step" - and needs a check that the gate is not weakened.
- the `signal-spec-reviewer` agent — Use when docs/signal-blueprint.md changes, or when someone asks whether server behavior (prekeys, sessions, mailbox, sealed sender, groups) matches the Signal protocol reference that tickets cite.

## Custom Workflows
- `/domain-review` — review the current diff across this project's domains, adversarially verify each finding, then run the quality gate.

## Flake Hunt
```bash
bash test/flake_hunt.sh '<gate command>' [N] [K]
```
Report-only: runs the gate N times (default 8) with K busy-loop CPU hogs alive (default: the core count), names every test row that was red in one run and green in another, and exits 0 either way.

Never assert on an asynchronous effect after a fixed sleep or right after the call that triggers it; wait on the effect's own signal (a promise the fake resolves, a pid exiting, a file appearing), bounded and named.

<!-- END gantry -->

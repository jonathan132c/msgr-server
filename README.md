# msgr-server

Relay backend for **msgr**, a Signal-style end-to-end-encrypted private
messenger. The server handles phone registration, device auth, prekey
distribution, a ciphertext mailbox with WebSocket delivery, and push wake.
It relays ciphertext between devices and never holds a key that could open it.

## Stack

Node 22 (`.nvmrc`), TypeScript 5 strict, ESM, [fastify](https://fastify.dev)
for HTTP (JSON-schema body validation on every route), `ws` for WebSockets,
`pg` for Postgres, vitest for tests.

## Layout

    src/server/main.ts   entrypoint; loads config fail-closed, then listens on PORT (default 8080)
    src/server/entry.ts  container entrypoint: config check, migrations, then main.ts (fails the container on either)
    src/server/app.ts    buildApp(config, opts): redacting JSON logger, strict schemas, error envelope, GET /healthz,
                         the registration routes when opts.registration is given, and POST /v1/registration plus
                         the device-authenticated scope when opts.accounts is given (main.ts always gives both)
    src/server/http.ts   shared reply helpers and schemas: error envelope, 429 body, clientIp
    src/registration/    phone-number registration: E.164 normaliser, session store, senders, routes, sweep
    src/accounts/        AccountStore (create/re-register, registration lock, device verify, deleteAccount) and the
                         account routes (registration lock, DELETE /v1/accounts/me);
                         UsernameStore, the reserved-nickname list and the /v1/accounts/username routes
                         BlockStore and the /v1/accounts/blocks routes (MSGR-2.5)
    src/keys/            KeyStore (prekey upload, counts, bundle fetch with one-time pops) and the /v1/keys routes
    src/messages/        MessageStore (batch submit with device-list checks, per-device cap), PUT /v1/messages/:aci,
                         GET /v1/messages, DELETE /v1/messages/:guid, the post-commit MailboxNotifier and the sweep
    src/delivery/        WebSocket delivery (MSGR-1.7): upgrade auth, one socket per device, drain/ack loop, heartbeat
    src/push/            push wake (MSGR-1.8): token store, PUT/DELETE /v1/accounts/push, APNs/FCM/log senders, PushWaker
    src/profiles/        encrypted profiles (MSGR-2.2-SERVER): ProfileStore, PUT /v1/profile, GET /v1/profile/:aci,
                         POST /v1/profile/avatar/upload-url, and the ObjectStore port (SigV4-presigning S3 store,
                         in-memory store for tests, a 503-answering store when OBJECT_STORE_* is unset)
    contracts/           blackboard contract proposals: msgr-1-10-server.yaml (PUT /v1/keys) and msgr-1-13-server.yaml
                         (server-owned profile/avatar/discovery names); their contract_gate.py receipts are regenerated
                         by `npm run contract:receipts` / `npm run contract:receipts:1-13 -- --kit <gantry> --instance <MSGR board>`
                         into test/contracts/ and pinned by src/keys/prekey-contract.test.ts and
                         src/{profiles/profile,discovery/discovery}-contract.test.ts
    src/backups/         secure backups (MSGR-9.1-SERVER): BackupStore, the recovery-key-signed /v1/backups routes,
                         the request-signature check (libsignal XEdDSA), the subscription-provider port and the sweep
    src/clientconfig/    client config (MSGR-31.1-SERVER): GET /v1/config serving MSGR_MEDIA_HD_DEFAULT as media.hdDefault
    src/metrics/         process-local counters and their Prometheus text rendering for GET /metrics
    src/discovery/       contact discovery (MSGR-2.3): DiscoveryStore (read-only lookup), GET /v1/discovery/pepper,
                         POST /v1/discovery/numbers; see docs/discovery.md for the privacy ceiling
    src/auth/            device-auth preHandler (HTTP Basic), the per-account / per-IP token-bucket rate limiter,
                         and the sliding-window and daily-budget limiters discovery uses
    src/crypto/          number_hash (HMAC), username_hash (SHA-256), Argon2id code hashing, the sealed session destination
    src/testing/         test-only helpers (LogCapture, test config, scratch-DB pools); not collected as suites
    src/config.ts        the typed config contract, parsed once from env; configDigest
    src/version.ts       buildSha from MSGR_BUILD_SHA ("dev" fallback)
    src/**/*.test.ts     vitest tests, colocated with the code they cover
    dist/                tsc output (gitignored)
    Dockerfile           production image (node:22 build, distroless nodejs22 runtime, non-root)
    deploy/              production compose stack (postgres, server, Caddy TLS edge); see deploy/README.md
    docs/manual-tests.md human-only verification steps (live deploy, running stack)
    .env.example         the env keys the server reads; copy to .env locally

## The gate

    npm ci --ignore-scripts && npm run typecheck && bash scripts/gate/with-pg.sh && npm run build

That is the whole gate: CI runs the same legs (with a `services: postgres`
container standing in for the script) and is the merge authority — a PR merges only
on green hosted checks. The delivery lane's local gate runs install, typecheck, build
and only the test files the change added or edited (`.claude/gate-plan.json`'s
`focus`), leaving the whole suite to CI. `scripts/gate/with-pg.sh` starts a throwaway `postgres:16-alpine`,
exports `MSGR_TEST_DATABASE_URL`, runs `npm run test:coverage` (the full suite
plus the `coverage-baseline.json` floors CI enforces; given arguments it runs
`npm test -- <args>` instead) and removes the container, so the database suites
execute instead of skipping. `npm run build` emits `dist/`, `npm start` runs `dist/server/main.js`.

## Configuration

`src/config.ts` parses the env once at boot: `PORT` (default 8080),
`DATABASE_URL` (secret), `PUBLIC_BASE_URL`, `VERIFICATION_SENDER` (`log` or
`twilio`), `ARGON2_MEMORY_KIB`, `RATE_LIMIT_PER_MIN`, `BUNDLE_FETCH_PER_MIN`
(default 60), `USERNAME_LOOKUP_PER_MIN` (default 30),
`USERNAME_LINK_RESOLVE_PER_MIN` (default 30), `DISCOVERY_LOOKUPS_PER_MIN`
(default 2), `DISCOVERY_HASHES_PER_DAY` (default 20,000), `NUMBER_HASH_PEPPER`
(secret from logs, errors and the digest, but served to authenticated devices
by `GET /v1/discovery/pepper`), `MSGR_DESTINATION_SEAL_SECRET` (secret; keys
the sealed registration destination and must differ from the pepper),
optional `MSGR_BUILD_SHA`, and
optional `MSGR_METRICS_ALLOW_CIDRS` (comma-separated `address/prefix` list that
may read `GET /metrics`; unset means nobody may, and a malformed entry fails boot). With `VERIFICATION_SENDER=twilio`,
`TWILIO_ACCOUNT_SID`, `TWILIO_AUTH_TOKEN` (secret) and `TWILIO_FROM` are
required too; with `log` they are ignored. Push wake (MSGR-1.8) is optional per
provider: `APNS_KEY_ID`, `APNS_TEAM_ID`, `APNS_KEY_P8` (secret, the `.p8` PEM;
one-line `\n` escapes accepted), `APNS_TOPIC` and `APNS_ENV` (`sandbox` or
`production`) are all required as soon as any one is set, and
`FCM_SERVICE_ACCOUNT_JSON` (secret) must be a service-account JSON carrying
`project_id`, `client_email` and an RSA `private_key`; a half-configured
provider or an unparsable key fails boot naming the key. A provider left
unconfigured gets a sender that fails (counted and logged) every wake for a
token stored on that platform. Avatar storage (MSGR-2.2-SERVER) is optional
the same way: `OBJECT_STORE_ENDPOINT` (http(s) origin, path-style addressing),
`OBJECT_STORE_REGION`, `OBJECT_STORE_BUCKET`, `OBJECT_STORE_ACCESS_KEY_ID` and
`OBJECT_STORE_SECRET_ACCESS_KEY` (secret) are all required as soon as any one
is set; unset, avatar uploads answer 503 and everything else works. The
messaging protocol compatibility policy (MSGR-1.11-SERVER) is
`MSGR_COMPAT_MIN_PROTOCOL` and `MSGR_COMPAT_MAX_PROTOCOL` (both default 1; a
non-positive or non-integer bound, a max above 9999 or min > max fails boot)
and optional `MSGR_COMPAT_UPDATE_URL` (an `https://` URL without credentials,
written in canonical form, e.g. with a `/` path, else boot fails; unset means refused clients get `updateUrl: null`); all three
feed `configDigest`. Optional `MSGR_MEDIA_HD_DEFAULT` (MSGR-31.1-SERVER) is the
camera HD toggle's default served by `GET /v1/config`: `true` or `false`, `false`
when unset or blank, any other value fails boot; it feeds `configDigest`. A missing or malformed required key, or any `MSGR_*` key not
in that list, makes the process print the key to stderr and exit 1 before it
binds a port; no required key is ever defaulted (only the tuning keys `PORT`,
`BUNDLE_FETCH_PER_MIN`, `USERNAME_LOOKUP_PER_MIN`, `USERNAME_LINK_RESOLVE_PER_MIN`, `DISCOVERY_LOOKUPS_PER_MIN` and
`DISCOVERY_HASHES_PER_DAY` fall back when unset; a malformed value still fails boot). Secret keys (`DATABASE_URL`,
`NUMBER_HASH_PEPPER`, `MSGR_DESTINATION_SEAL_SECRET`, `TWILIO_AUTH_TOKEN`, `APNS_KEY_P8`, `FCM_SERVICE_ACCOUNT_JSON`, `OBJECT_STORE_SECRET_ACCESS_KEY`) are never echoed in an error and never feed
`configDigest`.

## Database

- `npm run migrate` builds, then applies `migrations/NNNN_name.sql` in id
  order against `DATABASE_URL`, each file in its own transaction together with
  its `schema_migrations` row (id, name, SHA-256 checksum). It prints
  `N applied, M already applied`; a rerun with nothing pending applies zero.
- Migrations are forward-only. The runner refuses, naming the file or id and
  applying nothing: a gap in the ids, a duplicate id, a file not named
  `NNNN_name.sql`, and an already-applied file that was edited, renamed or
  removed. Fix forward with a new migration instead.
- Phone numbers are never stored: `accounts.number_hash` holds
  HMAC-SHA256(E.164, `NUMBER_HASH_PEPPER`) (`src/crypto/number-hash.ts`).
  `src/db/schema.test.ts` fails if any column name contains `number` other
  than `number_hash` (bytea) and the boolean `discoverable_by_number`.
- `registration_sessions` (0004) holds the number only as `number_hash`, the
  code only as its Argon2id hash, and the destination the codes go to as
  `destination_sealed` (AES-256-GCM under an HKDF key derived from
  `MSGR_DESTINATION_SEAL_SECRET` — not the pepper, which devices may fetch —
  bound to the session id, cleared on verify or burn).
  Rows are kept until an hour past expiry so the hourly limits still count
  them; the sweep (`src/registration/sweep.ts`, every 5 min) then deletes them.
- `accounts.registration_lock_at` (0005) records when the registration lock
  was set; a CHECK keeps it set exactly when `registration_lock_hash` is. The
  7-day lock expiry is computed from it on the database clock.
- `messages` (0003) is the ciphertext mailbox; 0006 adds `client_timestamp`
  (the sender's ms-epoch `timestamp`, 0 for older rows) and an `expires_at`
  index. Envelopes expire 30 days after the server timestamp; the sweep
  (`src/messages/sweep.ts`, every 10 min) deletes expired rows.
- `accounts.username_hash` (0007) is SHA-256 of the canonical username
  (`nickname.NN`, the value of the 0001 `accounts.username` column), unique;
  CHECKs keep it set exactly when `username` is, and 32 bytes long.
  `username_reservations` (0007) holds one 5-minute reservation per account
  (UNIQUE `aci`; UNIQUE `nickname, discriminator`), its token stored only as
  SHA-256 (`token_hash`). Expired rows are deleted by the next reserve of the
  same nickname or account; no sweep runs for them.
- `push_tokens` (0008) holds one APNs or FCM token per device (primary key
  `aci, device_id`; `platform` CHECKed to `apns`/`fcm`), replaced on change.
  Its device foreign key cascades, so re-registration and account deletion
  drop the tokens with the devices.
- `profiles` (0012) holds one encrypted profile per account: `name_ciphertext`
  and `about_ciphertext` (bytea, 1-4096 bytes each, CHECKed) and the avatar's
  object key `avatar_key`, plus `updated_at`, moved strictly forward by every
  write and kept internal, and `version` (0018, MSGR-11.48-SERVER), a random
  token replaced by every write and served as GET's `updatedAt`, so a reader
  never learns when the owner last wrote. There is no plaintext name or about column;
  `src/db/schema.test.ts` fails a migration that declares one. The row
  cascades with the account. `avatar_deletions` (0012) holds avatar keys no
  row tracks any more (replaced, removed or account-deleted) with a
  `delete_after` deadline; it has no foreign key, so it outlives the account.
- `username_links` (0009) holds one username link per account (primary key
  `aci`): a random 16-byte `link_id` (UNIQUE, CHECKed to 16 bytes) and the
  client-encrypted `username_ciphertext` (CHECKed to 1-128 bytes). The server
  never stores the plaintext username here nor the key that opens the
  ciphertext. Re-minting replaces the row; it cascades with the account and is
  cleared when the username is changed or deleted.
- `link_codes` (0010) holds each device-link code only as `code_hash`
  (SHA-256), with who minted it, its expiry and `used_at`; 0010 also indexes
  linked devices by `last_seen_at` for the idle sweep.
- `blocks` (0011) holds `(blocker_aci, blocked_aci)` pairs (primary key both,
  CHECKed not equal). The blocker side cascades with the account; `blocked_aci`
  has no foreign key (any well-formed aci can be blocked) and is indexed for
  `deleteAccount`'s explicit delete of the rows naming a deleted account.
- `backups` (0017) holds one secure backup per 16-byte `backup_id`: the auth
  PUBLIC key (`auth_public_key`, CHECKed to 33 bytes starting 0x05), a random
  `generation` the object keys derive from (`backups/<generation>/archive`,
  `backup-media/<generation>/<mediaId>`), `tier` (`free`/`paid`),
  `archive_bytes` (bigint, <= 5 GiB), `created_at`, `archive_updated_at` and
  `last_used_at`. `backup_media` (0017) holds `(backup_id, media_id, size,
  created_at)` per paid-tier media object and cascades with the backup;
  `backup_deletions` (0017) queues object keys for a re-delete once every
  upload URL for them is dead. No column could decrypt an archive: the
  archiveKey, the media keys, the auth private key and the recovery key never
  leave the client, and `src/db/schema.test.ts` pins the column lists. A backup
  is linked to no account, so account deletion leaves it.
- `POST /v1/registration` consumes the session (`consumed_at`) in the same
  transaction that creates or re-registers the account, so a refused (423)
  registration leaves the session usable for the retry with the PIN.
- The database suites run against the scratch Postgres named by
  `MSGR_TEST_DATABASE_URL` (each in its own schema, dropped and recreated).
  When it is unset they are skipped and named on stderr as `SKIPPED: ...`,
  never reported as passing. The gate (`scripts/gate/with-pg.sh`) and CI both
  provide a scratch Postgres, so a `SKIPPED:` line in a gate run is a red run.

## HTTP conventions

- `GET /healthz` returns `{buildSha, configDigest, uptimeSeconds}`;
  `configDigest` is a SHA-256 over the non-secret config keys (never
  `DATABASE_URL`).
- Protocol compatibility (MSGR-1.11-SERVER, contract
  `msgr-protocol-compatibility-v1` in `contracts/msgr-1-11-server.yaml`,
  vectors in `src/compat/compat-vectors.json`). Every device-authenticated
  route and the delivery socket upgrade read two optional request headers:
  `x-msgr-protocol` (canonical decimal `0`-`9999`, the client's protocol
  version) and `x-msgr-client` (client/OS/version metadata: at most 64
  characters of space-separated `[A-Za-z0-9._/+-]` tokens; validated, never
  logged, never decisive). Auth is decided first: a missing or wrong credential
  gets the one fixed 401 whatever the headers say. Then one decision
  (`src/compat/policy.ts`), before any handler or socket upgrade: a header
  that is repeated or malformed is 400 `VALIDATION_FAILED` naming the header;
  a version outside `[MSGR_COMPAT_MIN_PROTOCOL, MSGR_COMPAT_MAX_PROTOCOL]` is
  426 `{"error": {"code": "PROTOCOL_INCOMPATIBLE", "message", "requestId"},
  "compat": {"acceptedMin", "acceptedMax", "updateUrl"}}`, with nothing
  stored, pulled, acked or drained. `updateUrl` is always present: the
  configured `MSGR_COMPAT_UPDATE_URL` or `null`, never anything from the
  request; the desktop updater still verifies it against its own pin. A
  request without `x-msgr-protocol` (every shipped iOS/Android client) is
  legacy protocol 1 and keeps today's behavior under the default `[1, 1]`;
  once the floor is raised past 1 it is refused too, so dropping the header is
  no downgrade. The unauthenticated root routes and the provisioning socket
  carry no mail and are not gated.
- Client routes live under `/v1`. Registration (MSGR-1.3), no auth:
  - `POST /v1/registration/session` `{number}` → `{sessionId, nextCodeAt}`;
    the number is normalised to E.164 (separators stripped, `00` → `+`) before
    hashing, so every spelling maps to one `number_hash`. 400 `INVALID_NUMBER`
    otherwise. Sessions expire after 15 minutes. Max 3 sessions per number and
    10 per client IP per rolling hour.
  - `POST /v1/registration/session/{id}/code` `{transport: "sms"}` →
    `{nextCodeAt}`: mints a CSPRNG 6-digit code, stores its Argon2id hash and
    hands the raw code to the `VERIFICATION_SENDER` (`log` writes it at warn
    as `verificationCode` — dev only; `twilio` sends an SMS). 60 s between
    codes, max 5 per session. 404 unknown/expired, 410 burned, 409 verified,
    502 sender failure (the slot is still spent: state commits before sending).
  - `PUT /v1/registration/session/{id}/verify` `{code}` → `{verified: true}`;
    403 `INCORRECT_CODE`; the fifth wrong code burns the session and every
    later verify (even the right code) is 410.
  - `POST /v1/registration` `{sessionId, identityKey, registrationId,
    device: {name, password}, registrationLock?: {pin}}` → `{aci, deviceId: 1}`
    (MSGR-1.4): spends a verified session and creates the account for its
    number, or re-registers it — keeping the `aci` but deleting every device,
    their prekeys and every envelope queued for the account. The device
    password is stored only as its Argon2id hash. 409 `SESSION_CONSUMED` for
    a spent session, 403 `SESSION_NOT_VERIFIED`, 404 unknown/expired, 410
    burned. When the number has a registration lock set less than 7 days ago,
    a missing or wrong PIN is 423 `REGISTRATION_LOCKED` with a top-level
    `timeRemaining` (milliseconds until the lock expires); a wrong PIN spends
    one of the session's 5 attempts, so a session cannot brute-force a PIN.
    A lock older than 7 days no longer blocks and is cleared on that
    re-registration; a lock opened with its PIN stays. The route is
    rate-limited per client IP (onRequest, before body validation; 429
    `RATE_LIMITED`, sharing the device-authenticated scope's per-IP bucket),
    and an unknown, spent, burned or unverified session is refused before
    any Argon2id work.
  - `nextCodeAt` is epoch milliseconds. Every 429 is the error envelope plus a
    top-level integer `retryAfter` (seconds), mirrored in a `Retry-After`
    header: `{"error": {...}, "retryAfter": 60}`.
  - The client IP is the entry the one trusted proxy hop appended to
    `X-Forwarded-For` (TLS terminates at that edge proxy).
- Device-authenticated routes (MSGR-1.4) take HTTP Basic
  `base64("<aci>.<deviceId>:<password>")`, checked with Argon2id (an unknown
  account or device is checked against a dummy hash, so it costs the same
  time). Every failure is the same 401 `{error: {code: "UNAUTHORIZED",
  message: "invalid credentials", requestId}}`. Success touches
  `devices.last_seen_at` at most once a minute. They are registered inside one
  encapsulated scope in `buildApp`, whose hooks run per-IP rate limit
  (onRequest, before any Argon2id work) → device auth → per-account rate
  limit; a route added to that scope inherits all three. Both limits are
  in-process token buckets of `RATE_LIMIT_PER_MIN` tokens refilling at
  `RATE_LIMIT_PER_MIN` per minute (per process: they reset on restart).
  - `PUT /v1/accounts/registration-lock` `{pin}` → 204 sets (or replaces)
    the lock, Argon2id-hashed, and starts its 7-day clock;
    `DELETE /v1/accounts/registration-lock` → 204 clears it.
  - `DELETE /v1/accounts/me` → 204 erases the account (MSGR-2.10), primary
    device (device 1) only; any other device is 403 `FORBIDDEN` and nothing
    changes. One transaction (`AccountStore.deleteAccount`) removes the account
    row, every device, identity key, prekey of every kind, envelope queued for
    the account, push token, the username and its hash, any username
    reservation, every block the account holds and every block naming it
    (MSGR-2.5), and the profile; after that commit the profile's avatar object
    is deleted from the object store (a failed object delete is logged with its
    key and still answers 204); envelopes the account sent to others are left to their
    recipients. The number_hash is free at once: registering the number again
    creates a fresh account with a new aci. After the 204 is written, every
    WebSocket of the account's devices is closed with code 4401. The log line
    names only the event and the aci, never the number. Later tickets that add
    per-account rows extend `deleteAccount`.
  - `PUT /v1/keys` `{identityKey, signedPreKey: {keyId, publicKey, signature},
    pqLastResortPreKey: {keyId, publicKey, signature}, oneTimePreKeys:
    [{keyId, publicKey}], pqOneTimePreKeys: [{keyId, publicKey, signature}]}`
    → 204 (MSGR-1.5). All five fields are required and none may be null
    (contract `msgr-prekey-upload-v1`, `contracts/msgr-1-10-server.yaml`). Byte
    formats were measured from native libsignal by MSGR-1.10, and all values are
    base64. A Curve25519 key (identity, signed, one-time) is libsignal's serialized
    form: type byte `0x05` + 32 bytes = 33. A Kyber-1024 key (PQ) is the RAW
    1568 bytes, i.e. `KEMPublicKey.serialize()` (1569 bytes) without its leading
    `0x08` type byte. Every signature is 64 bytes, made by the identity key over
    the serialized key (`0x08 || raw` for Kyber). A wrong length, a wrong
    Curve25519 type byte, a Kyber key that still carries `0x08`, or a
    wrong-length signature is 400 naming the field and index (e.g.
    `oneTimePreKeys[3].publicKey`). Retained public test vectors are in
    `src/keys/native-prekey-vectors.json`. Signatures are stored, never verified
    (clients verify). An identity key that differs from the registered one is
    409 `IDENTITY_KEY_MISMATCH`; a batch that would leave more than 100 one-time
    keys of either kind for the device is 409 `PREKEY_POOL_FULL`. Either refusal
    stores nothing. The signed and last-resort PQ prekeys are replaced (one of
    each per device); one-time keys are appended (a re-sent keyId replaces its row).
  - `GET /v1/keys/count` → `{oneTime, pqOneTime}`: the calling device's
    remaining one-time keys per pool.
  - `GET /v1/keys/{aci}/{deviceId or *}` → `{identityKey, devices: [{deviceId,
    registrationId, signedPreKey, preKey?, pqPreKey}]}`: per requested device
    that has uploaded keys, its signed prekey, a one-time `preKey` while any is
    left (omitted after), and a PQ one-time key while any is left, else the
    last-resort PQ key. Served one-time keys are deleted in the same
    transaction (`DELETE … RETURNING` over a `FOR UPDATE SKIP LOCKED` pick), so
    two senders never receive the same key. 404 `NOT_FOUND` for an unknown
    account, an unknown device or a device without keys. On top of the scope's
    limits, fetches are limited per calling account to `BUNDLE_FETCH_PER_MIN`
    (429 with `retryAfter`), to blunt one-time-key exhaustion.
  - `PUT /v1/messages/{aci}` `{timestamp, messages: [{destinationDeviceId,
    destinationRegistrationId, type, content}]}` → 200 `{}` (MSGR-1.6). 1-50
    envelopes, one per recipient device (a repeated device is 400); `type` is
    one of `prekey`, `ciphertext`, `receipt`, `typing`, `sync`, `call`;
    `content` is base64 of at most 256 KiB once decoded (else 400 naming
    `messages[i].content`) and is never decoded further or logged. The sender
    is always the authenticated device: any source field in the body is 400.
    The batch must address exactly the recipient's devices — when writing to
    one's own aci, every device except the sender — else 409 `{error,
    missingDevices, extraDevices}`; with the set right, any
    `destinationRegistrationId` that is out of date is 410 `{error,
    staleDevices}` (409 wins when both apply). Unknown aci is 404 `NOT_FOUND`.
    A refused batch stores nothing. Accepted envelopes go in one `INSERT` in
    one transaction with `expires_at` = now + 30 days; each recipient device
    keeps at most 10,000 pending envelopes, the oldest dropped with a `warn`
    log carrying only the device id and count. Each addressed device's
    in-process mailbox notification fires after the commit, never before.
    The route's body limit is ~17.6 MB so a full batch of maximum envelopes
    reaches validation instead of a 413.
    When the recipient has blocked the sender (MSGR-2.5), a batch that passes
    every check above is answered 200 `{}` exactly as if stored, but nothing is
    stored, notified (no WebSocket drain, no push wake) or logged; a wrong
    device set still gets the same 409/410, so the block is not detectable
    from the response's status, body or headers. Timing is masked too
    (MSGR-11.5): a blocked batch runs the same envelope INSERT and
    per-device 10,000-envelope trim inside a savepoint and rolls it back, so
    the database work that grows with batch size and backlog matches a
    stored batch. Only the in-process post-commit notify loop and cap-drop
    log lines are skipped, since running them would wake the recipient.
  - `GET /v1/messages` → `{messages: [{guid, type, sourceAci, sourceDeviceId,
    timestamp, content}], more}` (MSGR-1.7): the calling device's pending
    envelopes, oldest server timestamp first (guid breaks ties), at most 100;
    `more` is true when older-than-the-rest envelopes remain. `timestamp` is the
    sender's, `content` the stored base64. Expired rows are never served.
  - `DELETE /v1/messages/{guid}` → 200 `{}` acks (deletes) one envelope in the
    caller's own mailbox; an unknown, already acked or another device's guid is
    404 `NOT_FOUND`.
  - Usernames (MSGR-2.1). `PUT /v1/accounts/username/reserve` `{nickname}` →
    200 `{username, reservationToken}`: the nickname is case-folded, then must
    match `[a-z_][a-z0-9_]{2,31}` (else 422 `INVALID_NICKNAME`) and not be on
    the committed reserved list in `src/accounts/reserved-nicknames.ts` (else
    422 `NICKNAME_RESERVED`); a random discriminator 01-99 held by no confirmed
    username and no live reservation is held for 5 minutes (`username` is
    `nickname.NN`), replacing the caller's previous reservation; 409
    `DISCRIMINATORS_EXHAUSTED` when none is free. Same-nickname reserves
    serialize on an advisory lock, so two callers never get the same one.
    `PUT /v1/accounts/username/confirm` `{reservationToken}` → 204 sets the
    caller's username (replacing any previous, which frees its discriminator)
    and `username_hash`; an expired, unknown or other account's token is the
    same 410 `RESERVATION_EXPIRED` and changes nothing.
    `DELETE /v1/accounts/username` → 204 clears the username, its hash and any
    pending reservation. `GET /v1/accounts/username/{usernameHash}` → `{aci}`,
    where `usernameHash` is lowercase hex of SHA-256 over the canonical
    `nickname.NN` (anything else is 400), so a looked-up name never reaches
    the server; 404 `NOT_FOUND` for any hash no account holds. On top of the
    scope's limits, lookups are limited per calling account to
    `USERNAME_LOOKUP_PER_MIN` (default 30; 429 with `retryAfter`).
  - Username links (MSGR-2.4), the share-link / QR payload.
    `POST /v1/accounts/username/link` `{usernameCiphertext}` → 200 `{linkId}`:
    `usernameCiphertext` is the caller's username encrypted client-side under
    an entropy segment the client keeps in the link's URL fragment (unpadded
    base64url, 1-128 bytes; anything else is 400); the server mints a random
    128-bit `linkId` (32 lowercase hex) and stores the ciphertext against it,
    replacing the caller's previous link, whose id then 404s. 409
    `USERNAME_NOT_SET` when the caller has no confirmed username.
    `DELETE /v1/accounts/username/link` → 204 revokes the link. Confirming a
    new username or deleting the username also revokes it.
    `GET /v1/accounts/username/link/{linkId}` → `{usernameCiphertext}` is
    UNAUTHENTICATED (a link holder has no device credential) and limited per
    client IP to `USERNAME_LINK_RESOLVE_PER_MIN` (default 30; 429 with
    `retryAfter`), counted before validation; a never-minted, replaced or
    revoked id is the same 404 `NOT_FOUND`. `usernameCiphertext` is redacted
    from logs; the request URL (and so the `linkId`) is logged as for every
    route.
  - Blocks (MSGR-2.5). `PUT /v1/accounts/blocks/{aci}` → 204 blocks an aci
    for the calling account; `DELETE /v1/accounts/blocks/{aci}` → 204 unblocks
    it; both are idempotent and accept any well-formed aci, account or not (no
    existence oracle). Blocking oneself is 400 `VALIDATION_FAILED`; a new block
    past 1024 is 409 `BLOCK_LIMIT_REACHED`. `GET /v1/accounts/blocks` →
    `{blocks: [aci, ...]}` (lowercase, oldest first) for device sync. Neither
    PUT nor DELETE writes an access-log line, since their URL names the blocked
    aci. Message requests stay client-side; the relay keeps only this list.
  - Groups (MSGR-6.1; every request and reply shape is listed atop
    `registerGroupRoutes` in `src/groups/routes.ts`). Every group route keeps
    the same split: 404 `NOT_FOUND` for a group that never existed or was
    disbanded, 403 `FORBIDDEN` for a caller the group refuses; clients rely on
    404 meaning "disbanded or never existed".
    `DELETE /v1/groups/{id}` → 204 disbands the group (MSGR-33.1): admins only,
    it deletes the group, its roster and its invite link in one transaction
    that first locks the group row, so a concurrent `PATCH` lands before it or
    gets 404. A member, pending or non-member caller is 403 `FORBIDDEN` and
    nothing changes; an unknown id is 404 `NOT_FOUND`. Afterwards `GET`/`PATCH
    /v1/groups/{id}`, `PUT /v1/groups/{id}/messages`, `POST
    /v1/groups/{id}/invite-link` and a join through the old invite link all
    answer 404. Group-tagged envelopes already queued stay in their mailboxes.
  - Contact discovery (MSGR-2.3; hashed lookup, not private contact
    discovery — read `docs/discovery.md`). `PUT /v1/accounts/discoverability`
    `{byNumber: boolean}` → 204 sets `accounts.discoverable_by_number`
    (default true). `GET /v1/discovery/pepper` → `{pepper}` (base64 of
    `NUMBER_HASH_PEPPER`, `cache-control: no-store`). `POST
    /v1/discovery/numbers` `{hashes}` (1-1,000 base64 HMAC-SHA256 number
    hashes; more is 400) → `{matches: [{numberHash, aci}]}` for discoverable
    accounts only. Per calling account: `DISCOVERY_LOOKUPS_PER_MIN` requests
    per sliding minute (default 2) and `DISCOVERY_HASHES_PER_DAY` hashes per
    UTC day (default 20,000), each 429 with `retryAfter`. Nothing about a
    query is stored; the handler logs counts only.
  - Client config (MSGR-31.1-SERVER). `GET /v1/config` →
    `{"media": {"hdDefault": <boolean>}}` (exactly those fields;
    `cache-control: no-store`), where `hdDefault` is `MSGR_MEDIA_HD_DEFAULT`
    (false when unset): the camera HD toggle's default, changeable without an
    app release. It reads only boot-time config: no database query, no account
    data, nothing logged beyond the request log.
- `WS /v1/websocket` (also `/websocket`, the edge-proxy path) delivers the same
  envelopes live (MSGR-1.7). The upgrade carries the same Basic credential and
  is throttled per IP; any auth failure is the same detail-free 401 written
  before upgrading. One socket per device: a newer one closes the older with
  code 4409; deleting the account (`DELETE /v1/accounts/me`) closes all of its
  sockets with code 4401. On connect the server drains pending envelopes oldest first as
  JSON frames `{guid, type, sourceAci, sourceDeviceId, timestamp, content}` and
  pushes new ones on each mailbox notification. The client replies
  `{"ack": "<guid>"}`; only that (or `DELETE`) deletes an envelope, so an
  unacked one is sent again on the next connect. At most 100 unacked frames are
  in flight per socket; sending pauses until acks free slots. Malformed client
  frames are ignored. The server pings every 30 s and terminates a socket after
  2 missed pongs.
- Linked devices (MSGR-7.1). An account holds at most 5 devices: the primary
  (device 1) and up to four linked ones (2-5).
  - `WS /v1/provisioning/address` (also `/provisioning/address`) needs no
    credential: the new device opens it and the first frame is
    `{"address": "<22 base64url chars>"}`, a random 128-bit address held in
    process memory only. It shares the delivery socket's per-IP upgrade limit,
    ignores anything the client sends, and is closed with 4408 after 10
    minutes unused.
  - `PUT /v1/provisioning/{address}` `{ephemeralPublicKey, nonce, ciphertext}`
    (device-authenticated; base64 of 33 bytes, of 12 bytes, and of the
    ciphertext with its 16-byte tag; the whole body at most 16 KiB, 413 above)
    → 204 relays that envelope as the socket's next frame and closes it with
    1000: an address is good for one relay. 404
    `PROVISIONING_ADDRESS_NOT_FOUND` when no socket waits there. The server
    checks the shape only, cannot open the ciphertext, and neither stores nor
    logs any of it.
  - `POST /v1/devices/link-code` → `{linkCode}` (primary only): a one-time
    code, 43 base64url characters, spendable for 10 minutes and stored only as
    its SHA-256.
  - `PUT /v1/devices/link` `{linkCode, registrationId, device: {name,
    password}}` → `{aci, deviceId}` is UNAUTHENTICATED (the new device has no
    credential yet; the link code is its authority) and limited per client IP.
    It creates the lowest free device id in 2-5 with its own Argon2id password
    hash and registration id. 409 `DEVICE_LIMIT` when the account already has
    5 devices (the code stays unspent), 410 `LINK_CODE_USED` for a code that
    already linked a device (however long ago), 410 `LINK_CODE_EXPIRED`, 404
    `LINK_CODE_NOT_FOUND` for a code never minted, voided by re-registration,
    or expired unspent and since swept.
  - `GET /v1/devices` → `{devices: [{deviceId, name, created, lastSeen}]}`
    (primary only; epoch milliseconds). `DELETE /v1/devices/{deviceId}` → 204
    unlinks a linked device, deleting its prekeys, push token and pending mail
    and closing its live socket with code 4403 (a socket whose upgrade was
    already authenticating when the unlink landed is closed with 4403 too).
    Only the primary may unlink
    another device; a linked device may unlink itself; anything else is 403
    `NOT_PRIMARY_DEVICE`, and device 1 is never unlinked (403
    `CANNOT_UNLINK_PRIMARY`; delete or re-register the account instead).
  - Hourly, the server unlinks every linked device whose `last_seen_at` is
    older than 45 days, deleting the same rows; device 1 is never swept.
- `PUT /v1/accounts/push` `{platform: "apns"|"fcm", token}` → 204 stores the
  calling device's push token (one per device; a new PUT replaces it). An APNs
  token must be 64-200 hex characters, an FCM token `[A-Za-z0-9_:.-]`, at most
  4096. `DELETE /v1/accounts/push` → 204 removes it. When an envelope is stored
  for a device with no live WebSocket, the server sends a content-free wake.
  A registered socket gets a two-second ACK grace; if deliverable mail remains,
  an ordinary wake still goes out. A socket entry alone never proves receipt.
  Suppressed ordinary mail is rechecked at the ten-second debounce boundary,
  so a burst arriving after an earlier drain is not left waiting for another send.
  A generic pending-mail check never emits a PushKit call offer. The payloads are:
  APNs `{"aps": {"content-available": 1}}` as a background push (priority 5,
  no alert), FCM data-only `{"wake": "1"}` at high priority — never a guid,
  sender or content. At most one wake per device per 10 s. A token the provider
  calls dead (APNs 410 `Unregistered`, FCM `UNREGISTERED`) is deleted and a warn
  line names the device (`aci`, `deviceId`), never the token.
- Encrypted profiles (MSGR-2.2-SERVER), in the authenticated scope. The
  profile key that opens them is shared client to client and never sent here.
  - `PUT /v1/profile` `{nameCiphertext, aboutCiphertext, avatarKey?}` → 204
    creates or replaces the caller's profile. Both ciphertexts are standard
    base64 of 1-4096 DECODED bytes; a longer one is 400 `VALIDATION_FAILED`
    naming the field. A new `avatarKey` must be a key `upload-url` issued
    to the caller within the last 10 minutes and not yet used by a profile
    write (else 400 `VALIDATION_FAILED`); re-sending the current key is
    allowed, omitting it removes the avatar. When the write replaces or
    removes an avatar key, the old object is deleted after the commit.
    A replaced, removed or account-deleted avatar key is deleted again once
    its upload URL has expired (10 minutes later, by the next `upload-url`
    call): the presigned PUT is reusable until it expires, so the object
    could otherwise be re-created with nothing left tracking it.
  - `GET /v1/profile/{aci}` → 200 `{nameCiphertext, aboutCiphertext,
    identityKey, updatedAt, avatarUrl?}`: the stored ciphertexts byte for byte,
    the account's public identity key, and, when it has an avatar, a presigned
    GET URL valid 10 minutes that serves the uploaded avatar ciphertext byte
    for byte. `updatedAt` (MSGR-2.13-SERVER) is the profile's change signal:
    an opaque token (MSGR-11.48-SERVER: the random `profiles.version`, never
    the write time, which any authenticated caller could otherwise read) that
    every `PUT /v1/profile` replaces, an avatar-only change included, so a
    client compares it for equality with the value it last saw to decide
    whether to re-download the avatar. Never parse it as a date or order it.
    Never compare `avatarUrl` for that: it is re-signed on every GET.
    404 `NOT_FOUND` when the account has no profile.
  - `POST /v1/profile/avatar/upload-url` `{contentLength}` (1..1048576) → 200
    `{avatarKey, uploadUrl, uploadHeaders: {"content-length"}}`: a fresh
    server-minted key `avatars/<aci>/<random>` and a presigned PUT valid 5
    minutes. `content-length` is inside the SigV4 signature, so the store
    refuses any body of another size; the client uploads the avatar already
    encrypted, sending `uploadHeaders` unchanged. 503 `UNAVAILABLE` when no
    object store is configured. Every issued key is recorded until a profile
    write claims it: an account may hold at most 3 unclaimed keys (else 429
    `RATE_LIMITED`, `retryAfter` 600), each call first deletes the objects of
    up to 32 keys left unclaimed past 10 minutes, and deleting the account
    deletes the objects of its unclaimed keys along with its avatar. Each
    call also re-deletes up to 32 keys whose deferred re-delete is due.
- Secure backups (MSGR-9.1-SERVER), on the root app, outside device auth: a
  backup belongs to a recovery key, not an account, so a wiped phone restores
  before it registers. The client derives a 16-byte `backupId`, an auth key
  pair and an archiveKey from its recovery key (HKDF-SHA256, empty salt, info
  `msgr-backup-id` / `msgr-backup-auth` / `msgr-backup-archive`; the contract
  and its test vector are pinned in `src/backups/contract.test.ts`); only the
  `backupId` and the auth PUBLIC key ever reach the server.
  - Every route but `PUT /v1/backups/auth` is signed. Headers:
    `X-Backup-Id` (standard base64 of the 16-byte backupId),
    `X-Backup-Timestamp` (ms since the epoch) and `X-Backup-Signature`
    (standard base64 of the 64-byte libsignal XEdDSA signature) over the UTF-8
    string `<METHOD>\n<path and query>\n<timestamp>\n<lowercase hex SHA-256 of
    the body>`, where the path is the `/v1/...` request target exactly as sent
    (the edge proxy passes it through unchanged) and a body-less request hashes
    zero bytes. A missing or malformed header, a timestamp more than 5 minutes
    off, a wrong key, or a body, path or method other than the signed one is
    the one fixed 401 `UNAUTHORIZED`. A well-formed, fresh request naming a
    backupId with no live backup is 404 `NOT_FOUND`, so a deleted or expired
    backup reads as gone. There is no nonce cache: a captured request replays
    within the 5-minute window, which TLS makes impractical and every signed
    route tolerates.
  - `PUT /v1/backups/auth` `{publicKey}` with `X-Backup-Id` → 204 registers the
    33-byte key (base64, 0x05 first; else 400). Idempotent for the same key;
    409 `BACKUP_EXISTS` for another key while the backup is live: the server
    cannot reset a backup, only a request signed by its key deletes it.
  - `POST /v1/backups/upload-url` `{contentLength}` → 200 `{uploadUrl,
    uploadHeaders: {"content-length"}}`: a presigned PUT for the sealed archive,
    valid 1 hour, overwriting the previous one. 413 `PAYLOAD_TOO_LARGE` above
    100 MiB on the free tier and above 5 GiB on the paid tier.
  - `POST /v1/backups/media/upload-url` `{mediaId, contentLength}` → 200
    `{uploadUrl, uploadHeaders}` for one re-sealed attachment (`mediaId`
    `[A-Za-z0-9_-]{1,64}`; the same id always maps to the same object). 403
    `PAID_TIER_REQUIRED` on the free tier; 413 above 100 MiB plus the chunked
    AEAD's nonce and tags (104859228 bytes).
  - `GET /v1/backups/media/{mediaId}/download-url` → 200 `{downloadUrl}`
    (10 minutes, `cache-control: no-store`) or 404.
  - `GET /v1/backups/info` → 200 `{tier, createdAt, lastUsedAt, archiveBytes?,
    archiveUpdatedAt?, archiveDownloadUrl?, mediaCount, mediaBytes}`
    (`cache-control: no-store`). `archiveBytes` is the size the latest archive
    URL was signed for.
  - `PUT /v1/backups/tier` `{tier: "free"|"paid", receipt?}` → 200 `{tier}` as
    the subscription provider grants it, else 403 `NOT_ENTITLED`. P2 wires a
    stub provider that grants any tier; billing is a later spike.
  - `DELETE /v1/backups` → 204: the backup and its media rows go in one
    transaction and every object is deleted right after; it is immediate and
    unrecoverable. Each key is also queued for a re-delete once its 1-hour
    upload URL is dead, so a late PUT cannot leave an object behind.
  - A backup with no verified request for 180 days is 404 at once (database
    clock); the hourly sweep deletes its rows and objects. Upload/download URLs
    answer 503 `UNAVAILABLE` when no object store is configured. Backup routes
    share the per-IP rate limit (`RATE_LIMIT_PER_MIN`).
- `GET /metrics` (unprefixed, no device auth) serves Prometheus text counters
  `msgr_envelopes_pushed_total`, `msgr_envelopes_acked_total` and
  `msgr_envelopes_redelivered_total`, plus `msgr_push_attempts_total` and
  `msgr_push_failures_total` (MSGR-1.8), to callers inside
  `MSGR_METRICS_ALLOW_CIDRS` (judged on the proxy-appended client address);
  everyone else gets 403. Re-deliveries are counted from process memory, so the
  count restarts with the process.
- Every route schema sets `additionalProperties: false`; ajv runs with
  `removeAdditional`, `coerceTypes` and `useDefaults` off, so an unknown or
  wrongly typed field is a 400.
- Every error, including 404 and validation failures, is
  `{error: {code, message, requestId}}`; 5xx messages are a fixed string.
- Logs are pino JSON lines carrying the server-minted `reqId`; `number`,
  `password`, `pin`, `code`, `authorization`, `nickname`, `reservationToken` and
  `token` (a push token), `nameCiphertext`, `aboutCiphertext`, `uploadUrl` and
`avatarUrl`, `downloadUrl` and `archiveDownloadUrl` (presigned URLs are bearer credentials until they expire) and a
  backup tier `receipt` are logged as `[Redacted]`.
  The one deliberate exception is the dev-only `log` verification sender's
  `verificationCode` field; never select it where real users can register.

## Security posture

These invariants hold for every change; a PR that weakens one is wrong by
definition, whatever it fixes.

- **No plaintext message ever reaches the server.** Clients encrypt end to end;
  the server stores and forwards ciphertext and metadata only, and has no
  code path that could decrypt.
- **Secrets only from env.** Database URLs, push credentials and signing keys
  come from the deployment environment. Nothing secret is committed, and
  `.env` is gitignored; `.env.example` lists keys, never values.
- **Every request body is schema-validated.** Each fastify route declares a
  JSON schema for its body, params and query; unvalidated input is rejected
  before any handler runs.
- **TLS terminates at the edge.** The server speaks plain HTTP/WS behind a
  TLS-terminating proxy and is never exposed to the internet directly.
  The production stack (`deploy/`, see `deploy/README.md`) puts a Caddy edge
  in front and publishes no host port for the server.

## License

msgr links libsignal, which is AGPL-3.0-only, so msgr is distributed under AGPL-3.0 (see [LICENSE](LICENSE)). msgr has its own branding; the Signal name and marks are not used.

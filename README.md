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
    src/server/app.ts    buildApp(config, opts): redacting JSON logger, strict schemas, error envelope, GET /healthz,
                         and the registration routes when opts.registration is given (main.ts always gives it)
    src/registration/    phone-number registration sessions: E.164 normaliser, session store, senders, routes, sweep
    src/crypto/          number_hash (HMAC), Argon2id code hashing, the sealed session destination
    src/testing/         test-only helpers (LogCapture, test config, scratch-DB pools); not collected as suites
    src/config.ts        the typed config contract, parsed once from env; configDigest
    src/version.ts       buildSha from MSGR_BUILD_SHA ("dev" fallback)
    src/**/*.test.ts     vitest tests, colocated with the code they cover
    dist/                tsc output (gitignored)
    .env.example         the env keys the server reads; copy to .env locally

## The gate

    npm ci --ignore-scripts && npm run typecheck && bash scripts/gate/with-pg.sh && npm run build

That is the whole gate: CI runs the same legs (with a `services: postgres`
container standing in for the script), and a change is not done until it exits 0
locally. `scripts/gate/with-pg.sh` starts a throwaway `postgres:16-alpine`,
exports `MSGR_TEST_DATABASE_URL`, runs `npm test` and removes the container, so
the database suites execute instead of skipping. `npm run build` emits `dist/`, `npm start` runs `dist/server/main.js`.

## Configuration

`src/config.ts` parses the env once at boot: `PORT` (default 8080),
`DATABASE_URL` (secret), `PUBLIC_BASE_URL`, `VERIFICATION_SENDER` (`log` or
`twilio`), `ARGON2_MEMORY_KIB`, `RATE_LIMIT_PER_MIN`, `NUMBER_HASH_PEPPER`
(secret), and optional `MSGR_BUILD_SHA`. With `VERIFICATION_SENDER=twilio`,
`TWILIO_ACCOUNT_SID`, `TWILIO_AUTH_TOKEN` (secret) and `TWILIO_FROM` are
required too; with `log` they are ignored. A missing or malformed required key, or any `MSGR_*` key not
in that list, makes the process print the key to stderr and exit 1 before it
binds a port; no required key is ever defaulted. Secret keys (`DATABASE_URL`,
`NUMBER_HASH_PEPPER`, `TWILIO_AUTH_TOKEN`) are never echoed in an error and never feed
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
  `NUMBER_HASH_PEPPER`, bound to the session id, cleared on verify or burn).
  Rows are kept until an hour past expiry so the hourly limits still count
  them; the sweep (`src/registration/sweep.ts`, every 5 min) then deletes them.
- The database suites run against the scratch Postgres named by
  `MSGR_TEST_DATABASE_URL` (each in its own schema, dropped and recreated).
  When it is unset they are skipped and named on stderr as `SKIPPED: ...`,
  never reported as passing. The gate (`scripts/gate/with-pg.sh`) and CI both
  provide a scratch Postgres, so a `SKIPPED:` line in a gate run is a red run.

## HTTP conventions

- `GET /healthz` returns `{buildSha, configDigest, uptimeSeconds}`;
  `configDigest` is a SHA-256 over the non-secret config keys (never
  `DATABASE_URL`).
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
  - `nextCodeAt` is epoch milliseconds. Every 429 is the error envelope plus a
    top-level integer `retryAfter` (seconds), mirrored in a `Retry-After`
    header: `{"error": {...}, "retryAfter": 60}`.
  - The client IP is the entry the one trusted proxy hop appended to
    `X-Forwarded-For` (TLS terminates at that edge proxy).
- Every route schema sets `additionalProperties: false`; ajv runs with
  `removeAdditional`, `coerceTypes` and `useDefaults` off, so an unknown or
  wrongly typed field is a 400.
- Every error, including 404 and validation failures, is
  `{error: {code, message, requestId}}`; 5xx messages are a fixed string.
- Logs are pino JSON lines carrying the server-minted `reqId`; `number`,
  `password`, `pin`, `code` and `authorization` are logged as `[Redacted]`.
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

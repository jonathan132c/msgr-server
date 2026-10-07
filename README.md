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
    src/server/app.ts    buildApp(config): redacting JSON logger, strict schemas, error envelope, GET /healthz
    src/config.ts        the typed config contract, parsed once from env; configDigest
    src/version.ts       buildSha from MSGR_BUILD_SHA ("dev" fallback)
    src/**/*.test.ts     vitest tests, colocated with the code they cover
    dist/                tsc output (gitignored)
    .env.example         the env keys the server reads; copy to .env locally

## The gate

    npm ci --ignore-scripts && npm run typecheck && npm test

That is the whole gate: CI runs it, and a change is not done until it exits 0
locally. `npm run build` emits `dist/`, `npm start` runs `dist/server/main.js`.

## Configuration

`src/config.ts` parses the env once at boot: `PORT` (default 8080),
`DATABASE_URL` (secret), `PUBLIC_BASE_URL`, `VERIFICATION_SENDER` (`log` or
`twilio`), `ARGON2_MEMORY_KIB`, `RATE_LIMIT_PER_MIN`, and optional
`MSGR_BUILD_SHA`. A missing or malformed required key, or any `MSGR_*` key not
in that list, makes the process print the key to stderr and exit 1 before it
binds a port; no required key is ever defaulted.

## HTTP conventions

- `GET /healthz` returns `{buildSha, configDigest, uptimeSeconds}`;
  `configDigest` is a SHA-256 over the non-secret config keys (never
  `DATABASE_URL`).
- Every route schema sets `additionalProperties: false`; ajv runs with
  `removeAdditional`, `coerceTypes` and `useDefaults` off, so an unknown or
  wrongly typed field is a 400.
- Every error, including 404 and validation failures, is
  `{error: {code, message, requestId}}`; 5xx messages are a fixed string.
- Logs are pino JSON lines carrying the server-minted `reqId`; `number`,
  `password`, `pin`, `code` and `authorization` are logged as `[Redacted]`.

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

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

    src/server/main.ts   fastify entrypoint; listens on PORT (default 8080), GET /healthz
    src/version.ts       buildSha from MSGR_BUILD_SHA ("dev" fallback)
    src/**/*.test.ts     vitest tests, colocated with the code they cover
    dist/                tsc output (gitignored)
    .env.example         the env keys the server reads; copy to .env locally

## The gate

    npm ci --ignore-scripts && npm run typecheck && npm test

That is the whole gate: CI runs it, and a change is not done until it exits 0
locally. `npm run build` emits `dist/`, `npm start` runs `dist/server/main.js`.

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

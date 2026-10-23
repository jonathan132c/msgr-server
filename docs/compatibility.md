# MSGR Lab compatibility record

This table is the single place that records which client build was verified against which server build. Add a row for every verified combination.

| Date (UTC) | msgr-server | msgr-android | msgr-ios | Result | Evidence |
|---|---|---|---|---|---|
| 2026-10-23 | `3381150` (upstream main, unchanged) | `bd6c4bb` = upstream `020bd98` + lab build type | not built (no Mac) | **Pass.** Both directions delivered and decrypted, also after a server restart and an app relaunch, and again after an account reset and re-registration. | `lab-evidence/e2e-*.json` |

## Rules

- **Lab server code.** The lab server runs upstream code with a compose override only: project name, a single LAN port, Caddy internal TLS, coturn parked, healthchecks. Any change to server code goes on msgr-server `lab/<topic>` and gets a row here.
- **Lab client changes.** Today there is only the `lab` build type: id suffix `.lab`, a lab CA for one host, and the app name. None of it touches the wire protocol.
- **Server API.** The server validates every request schema strictly and the envelope type is a closed list, so a client field or envelope type the server does not know returns 400. A lab feature that needs one requires a lab server branch, and it must never be pointed at Jon's production.
- **Inner content kinds.** A new inner content kind needs no server change, because the server only relays ciphertext. Older clients show the "Unsupported message" row for it (`docs/code-ownership-and-physics-extension.md`). An optional field on an existing kind is ignored by older clients.
- **Migrations.** Server migrations are forward-only and checksummed. A lab-only migration must not reuse upstream numbering; it would fork the schema permanently. Back up (`./lab.sh backup`) before any consequential migration after the first.
- **Version checks.** There is no client/server version handshake. `/healthz` exposes `buildSha` only, and the API is `/v1`.

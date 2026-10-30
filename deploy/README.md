# Deploying msgr-server

One command brings up the relay behind TLS on a fresh host
(`docker compose -f deploy/compose.yml up -d`, from the repo root):

- **postgres** — `postgres:16` on the named volume `pgdata`, with a
  `pg_isready` healthcheck. On first boot of an empty volume it runs
  `deploy/initdb/10-app-role.sh`, which creates the least-privilege role the
  server connects as.
- **server** — the image built from the repo-root `Dockerfile` (built on
  `node:22`, run on `gcr.io/distroless/nodejs22-debian12` as the non-root
  `nonroot` user, read-only root filesystem, `NODE_OPTIONS=--enable-source-maps`).
  It starts only once postgres is healthy and publishes **no** host port: 8080
  is reachable only inside the compose network.
- **caddy** — the TLS edge (`deploy/Caddyfile`): the only published HTTP
  ports (80, 443). Automatic certificates for `MSGR_DOMAIN`, http→https redirect, HSTS and
  the security headers on every response, request bodies capped at 1 MiB, and
  WebSocket upgrades (`/websocket`, `/v1/websocket`) proxied to the server.
- **coturn** — the TURN relay for calls (MSGR-8.1-SERVER), `coturn/coturn:4.6`
  configured by `deploy/turnserver.conf`. It accepts only the short-lived
  credentials the server issues on `GET /v1/calling/turn` (HMAC of expiry and
  username under the shared `TURN_SECRET`, one-hour TTL), serves plain TURN and
  TURN over TLS with Caddy's certificate, and refuses to relay to private,
  loopback or other reserved addresses (CGNAT, the documentation and
  benchmarking ranges, class E, IPv4-mapped and NAT64 IPv6). Each user may
  hold at most 6 relay allocations and the relay at most 41 in total
  (`user-quota`/`total-quota`), so one account cannot take every relay port.
  The container drops every capability but `SETUID`, `SETGID` and
  `NET_BIND_SERVICE`, runs with `no-new-privileges` on a read-only root
  filesystem, and keeps its logs size-capped (see "coturn logs and
  retention"). Its ports are listed under "TURN (coturn) ports".

## TURN (coturn) ports

coturn publishes exactly these ports (`src/deploy/coturn.test.ts` holds this
list and `deploy/compose.yml` in step):

- `3478/tcp` — TURN over TCP.
- `3478/udp` — TURN over UDP (the usual first choice of a client).
- `5349/tcp` — TURN over TLS (`turns:`), for networks that only pass TLS.
- `49160-49200/udp` — the relay ports (`min-port`/`max-port` in
  `deploy/turnserver.conf`), about 20 concurrent relayed calls.

## coturn logs and retention

coturn logs to its container's stdout. At its default verbosity it records,
when each relay session opens and closes, the session's TURN username
(`<expiry>:<aci>`, so the account) together with the client's IP address and
the time: a record of which account connected from where.

Docker keeps that log on the host in its `json-file` driver, capped by the
coturn service's `logging:` options in `deploy/compose.yml`: `max-size: '10m'`
and `max-file: '3'`. At most three 10 MB files are kept, the oldest is
rotated out first, and all of them are deleted when the container is
recreated (`up -d` after a config change, `down`). `docker compose -f
deploy/compose.yml logs coturn` still reads them. The driver is set for
coturn only, so it overrides any host-wide default (journald, a log shipper)
for this service.

Do not extend that retention: do not ship coturn's container logs to a
central log store, and leave `/var/lib/docker/containers` out of host
backups or snapshots.

## Prerequisites

- A host with Docker Engine and the compose plugin (`docker compose version`).
- A DNS name (`MSGR_DOMAIN`) with an A/AAAA record pointing at the host.
- Ports 80 and 443 open to the internet (80 is needed for the ACME challenge
  and the redirect), plus the TURN ports listed under "TURN (coturn) ports".
  Nothing else needs to be open.

## First boot

1. `cp deploy/.env.example deploy/.env && chmod 600 deploy/.env` and fill
   every key. `deploy/.env` is gitignored; it is the **only** place secrets
   live (compose.yml carries none — CI's
   `scripts/ci/compose-no-literal-secrets.sh` proves it). The `chmod` matters:
   the file holds every secret, and `cp` keeps the example's usually
   world-readable 0644 mode.
   - `DATABASE_URL` uses the app role, never the superuser:
     `postgres://<APP_DB_USER>:<APP_DB_PASSWORD>@postgres:5432/<POSTGRES_DB>`.
     `deploy/initdb/10-app-role.sh` creates `APP_DB_USER` on first boot as a
     `NOSUPERUSER NOCREATEDB NOCREATEROLE` login role and makes it the owner of
     `POSTGRES_DB`, so migrations run without superuser rights. Generate
     `APP_DB_PASSWORD` with `openssl rand -hex 32` (hex needs no URL-encoding).
   - `POSTGRES_USER`/`POSTGRES_PASSWORD` are the bootstrap superuser: admin,
     init and backups only. The server never receives them.
   - `PUBLIC_BASE_URL` is `https://<MSGR_DOMAIN>`.
   - Generate `NUMBER_HASH_PEPPER` once (e.g. `openssl rand -base64 48`) and
     store it in your secret store — see "Rotating the pepper" first.
   - Generate `MSGR_DESTINATION_SEAL_SECRET` the same way; it must differ from
     the pepper (the server refuses to boot when they are equal).
   - Generate `TURN_SECRET` with `openssl rand -hex 32`. The server and coturn
     both read it as `${TURN_SECRET}` from `deploy/.env`; it is never written
     into `deploy/turnserver.conf` or `deploy/compose.yml`.
   - `TURN_URIS` lists the relay for clients, plain and TLS, e.g.
     `turn:<MSGR_DOMAIN>:3478?transport=udp,turn:<MSGR_DOMAIN>:3478?transport=tcp,turns:<MSGR_DOMAIN>:5349?transport=tcp`
     (the server refuses to boot without at least one `turn:` and one `turns:`).
   - `TURN_EXTERNAL_IP` is the host's public IPv4 address: coturn runs behind
     Docker's NAT and must advertise the public address in its relay candidates.
2. `docker compose -f deploy/compose.yml up -d --build`
3. Watch the server: `docker compose -f deploy/compose.yml logs -f server`.
   The entry script prints `applied NNNN_*.sql` per migration, then the server
   starts. A bad config (it names the key) or a failed migration (it names the
   file) exits the container non-zero **without** starting the server; fix
   `deploy/.env` or the database and `up -d` again.
4. `curl https://<MSGR_DOMAIN>/healthz` returns 200 over a valid certificate.
   The full check is the `MSGR-1.9-SERVER — live deploy` and
   `MSGR-1.9-SERVER — running stack` steps in `docs/manual-tests.md`.

### Why the image does not run `npm run migrate`

The runtime image is distroless: no shell, no npm, and no TypeScript compiler
(`npm run migrate` rebuilds with `tsc`). Its entry script
(`dist/server/entry.js`, source `src/server/entry.ts`) runs the same migration
logic as `src/db/migrate-cli.ts` in-process, then imports the server only when
every migration applied. Migrations take a Postgres advisory lock, so several
replicas booting at once serialize instead of racing.

### Why `/v1/messages/*` allows more than 1 MiB

The edge caps request bodies at 1 MiB. The one exception is
`PUT /v1/messages/{aci}`: a full batch of maximum-size encrypted envelopes is
~16.8 MiB (`MESSAGES_BODY_LIMIT` in `src/messages/routes.ts`, ticket MSGR-1.6),
so that path gets 17 MiB at the edge and the server enforces the exact bound.

## Upgrading

`git pull && docker compose -f deploy/compose.yml up -d --build`. New
migrations apply on boot before the new server starts; migrations are
forward-only, so take a backup first (below).

### One time: adding the TURN relay (MSGR-8.1)

`docker compose up` refuses to start until `TURN_SECRET`, `TURN_URIS` and
`TURN_EXTERNAL_IP` are set in `deploy/.env` (see "First boot"). Open the TURN
ports in the host firewall, then `up -d --build`, and run the
`MSGR-8.1-SERVER — coturn accepts issued credentials` step in
`docs/manual-tests.md`.

### coturn and certificate renewal

coturn reads Caddy's certificate for `MSGR_DOMAIN` (from the `caddy_data`
volume) once, at start, as root but with every capability dropped except
`SETUID`, `SETGID` and `NET_BIND_SERVICE`, before it drops to `nobody`. After Caddy renews the
certificate (about every 60 days), restart it:
`docker compose -f deploy/compose.yml restart coturn`. If Caddy obtained the
certificate from a fallback issuer rather than Let's Encrypt, its directory
under `caddy_data` differs and coturn's TLS listener will not start; check
`docker compose -f deploy/compose.yml logs coturn`.

### One time: moving an existing deploy off the superuser (MSGR-11.3)

Postgres runs `/docker-entrypoint-initdb.d` only on an empty volume, so a
deploy whose volume predates `deploy/initdb/10-app-role.sh` (its
`DATABASE_URL` still names `POSTGRES_USER`) needs the role created by hand.
`docker compose up` refuses to start until the new keys are set.

1. Take a backup (below).
2. Add `APP_DB_USER` and `APP_DB_PASSWORD` to `deploy/.env` (see
   `deploy/.env.example`).
3. `docker compose -f deploy/compose.yml up -d postgres` (recreates only
   postgres, with the new keys in its environment).
4. `docker compose -f deploy/compose.yml exec postgres bash /docker-entrypoint-initdb.d/10-app-role.sh`
   creates the role, makes it the database owner, and hands it every existing
   table (sequences and indexes follow). It is idempotent.
5. Switch `DATABASE_URL` to
   `postgres://<APP_DB_USER>:<APP_DB_PASSWORD>@postgres:5432/<POSTGRES_DB>`.
6. `docker compose -f deploy/compose.yml up -d --build`, then run the
   `MSGR-11.3-SERVER — least-privilege DB role` step in `docs/manual-tests.md`.

## Rotating the pepper

`NUMBER_HASH_PEPPER` keys the HMAC that is the **only** form in which phone
numbers are stored (`accounts.number_hash`). Changing it orphans every stored
hash: no existing account can be found by its number again, and every user has
to re-register. Treat it as a deliberate re-registration event, not routine
rotation:

1. Only rotate if the pepper is known or suspected to be compromised.
2. Announce the re-registration, take a backup, set the new value in
   `deploy/.env`, and `docker compose -f deploy/compose.yml up -d` (the server
   container is recreated with the new env).
3. Destroy every copy of the old value.

Other secrets (`APP_DB_PASSWORD`/`DATABASE_URL`, `POSTGRES_PASSWORD`,
`TWILIO_AUTH_TOKEN`, `APNS_KEY_P8`, `FCM_SERVICE_ACCOUNT_JSON`) rotate
normally: issue the new credential, update `deploy/.env`, `up -d`, revoke the
old one.

`TURN_SECRET` rotates by setting the new value in `deploy/.env` and
`docker compose -f deploy/compose.yml up -d server coturn` (both containers are
recreated with it). Credentials issued under the old value stop working at
once; clients fetch a new one, and nothing issued before the rotation outlives
one TTL (an hour) anyway. Postgres only reads its passwords when the volume is first
initialised, so for the database:

- `APP_DB_PASSWORD`: as `POSTGRES_USER`, run `ALTER ROLE <APP_DB_USER> PASSWORD '...'`
  (or set the new value in `deploy/.env`, `up -d postgres`, and re-run
  `10-app-role.sh` as in "Upgrading", which resets it), then update
  `DATABASE_URL` to match and `up -d`.
- `POSTGRES_PASSWORD`: `ALTER ROLE <POSTGRES_USER> PASSWORD '...'` inside
  Postgres, then update `POSTGRES_PASSWORD`. The server does not use it.

## Backups of the Postgres volume

All state lives in the `pgdata` volume (Caddy's certificates in `caddy_data`
are re-obtainable). Take logical backups while the stack runs:

```bash
# dump (custom format) to the host; umask 077 makes the file owner-only (0600),
# because it holds number hashes and ciphertext metadata
(umask 077 && docker compose -f deploy/compose.yml exec -T postgres \
  sh -c 'pg_dump -U "$POSTGRES_USER" -d "$POSTGRES_DB" -Fc' > msgr-$(date +%F).dump)

# restore into an empty database
docker compose -f deploy/compose.yml exec -T postgres \
  sh -c 'pg_restore -U "$POSTGRES_USER" -d "$POSTGRES_DB" --clean --if-exists' < msgr-YYYY-MM-DD.dump
```

Schedule the dump (cron/systemd timer), copy it off the host, encrypt it at
rest (it holds number hashes and ciphertext metadata), and test a restore
regularly. For a file-level snapshot instead, stop the stack first
(`docker compose -f deploy/compose.yml stop postgres`) so the volume is
consistent, then snapshot the volume or its backing disk.

## Nightly AWS deployment

The `Deploy` workflow runs at **09:37 UTC daily** (02:37 PDT / 01:37 PST),
with a manual `workflow_dispatch` option. GitHub schedules can be delayed;
this is a daily schedule, not an exact-time guarantee. The workflow's `gate`
job runs the quality-gate build steps (the same commands as
`claude-quality-gate.yml`, which may be disabled under the delivery engine's
local-CI mode) against `main`'s head, and the `deploy` job ships exactly the
SHA that job tested. A failed gate refuses deployment.

The existing GitHub variables are `DEPLOY_HOST`, `DEPLOY_USER`,
`DEPLOY_HOST_KEY` (pinned SSH host key) and `MSGR_DOMAIN`; the SSH identity is
`DEPLOY_SSH_KEY`. Missing configuration fails loudly. Only tracked files are
archived to `/opt/msgr-server/.deploy/releases/<sha>`. Each release links to
the host's existing `/opt/msgr-server/deploy/.env`, kept mode 0600. The
Compose project name remains `msgr`, preserving its named database volumes.

`scripts/deploy/nightly.sh <40-character-sha> <domain>` takes an exclusive
host lock. When the success marker and HTTPS `/healthz` both name that SHA,
it checks TURN TLS and exits without building or restarting. Otherwise it validates Compose,
builds while the old service runs, takes a private custom-format Postgres
dump, starts the new service, and waits for the exact SHA over trusted TLS.
It then starts TURN and verifies the public TLS listener's hostname and
certificate before atomically recording `.deploy/deployed-sha`. A failed
step leaves the success marker unchanged, so the next run retries.

Backups live outside release trees in `.deploy/backups/`. Keep them private
and copy them to your backup storage. This script intentionally does not
prune backups or roll migrations backward. For recovery, stop writers and
restore the matching dump using the procedure above before starting a
compatible older release; do not run an older image against an incompatible
new schema. Review disk usage and prune obsolete releases/backups according
to the operator's retention policy.

For the existing Lightsail host, TURN also needs the published TCP/UDP ports
above opened in its Lightsail firewall. The host's `OBJECT_STORE_*` settings
must name a private S3-compatible bucket and a bucket-scoped credential.
These settings serve encrypted attachments, avatars and backups; leaving
them blank makes those routes return 503. Push additionally needs the real
APNs and FCM credentials described in `.env.example`.

### Two clients on this relay

The entrypoint discovers the coturn container's single IPv4 address with
`hostname -i`, binds relay allocations to it, and maps the public address to
that exact private address. It allows that one relay address through the
private-peer deny rules, enabling two endpoints to use the same relay.
Ambiguous or non-IPv4 discovery fails startup. Other private addresses,
including the database and application containers, remain denied.

This exception is needed because coturn translates its public relay address
back to its private address before checking peer permissions. Live testing
originally failed with `403 (Forbidden IP)` for this same-relay case. After
the fix, UDP, TCP and TLS each relayed all ten test packets with zero loss;
a request to reach the database container still returned 403. Coturn's
[allow/deny precedence](https://github.com/coturn/coturn/wiki/turnserver)
permits an exact-address exception while retaining the surrounding deny range.

The nightly deploy keeps the canonical `deploy/.env` owner and permissions intact.
If the deploy user cannot read it, Compose uses existing noninteractive `sudo`
authorization and must reach the same Docker daemon as the deploy user. The real
`compose config --quiet` preflight must pass before build, backup, or restart.
No sudo grant or file-permission change is made by the deployment.

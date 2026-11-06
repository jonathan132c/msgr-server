# Manual tests

Steps that only a person with real infrastructure can prove: a public DNS name,
a real certificate, a running container. Each step has an exact id; record the
observations against it when the step is run.

## MSGR-1.9-SERVER — live deploy

Proves the TLS edge on a real host (the shape is pinned by
`src/deploy/caddyfile.test.ts` and `src/deploy/compose.test.ts`).

Setup:
1. A host with Docker (and the compose plugin), a DNS name (`MSGR_DOMAIN`)
   whose A/AAAA record points at it, and ports 80 and 443 open to the internet.
2. `cp deploy/.env.example deploy/.env && chmod 600 deploy/.env` and fill every key (see `deploy/README.md`).
3. From the repo root: `docker compose -f deploy/compose.yml up -d`.

Steps and expected observations:
1. `curl -sS -o /dev/null -w '%{http_code} %{ssl_verify_result}\n' https://${MSGR_DOMAIN}/healthz`
   - Expect `200 0`: the status is 200 and the certificate verifies against the
     system trust store (no `-k`), i.e. Caddy obtained a valid certificate.
2. `curl -sS -o /dev/null -w '%{http_code} %{redirect_url}\n' http://${MSGR_DOMAIN}/healthz`
   - Expect a `308` (or `301`) whose redirect URL is `https://${MSGR_DOMAIN}/healthz`:
     http:// redirects to https://.
3. `curl -sSI https://${MSGR_DOMAIN}/healthz`
   - Expect `strict-transport-security`, `x-content-type-options: nosniff`,
     `referrer-policy: no-referrer` and `content-security-policy: default-src 'none'`.

## MSGR-1.9-SERVER — running stack

Proves the server container's isolation (the shape is pinned by
`src/deploy/compose.test.ts` and `src/deploy/dockerfile.test.ts`). Run against
the stack from "MSGR-1.9-SERVER — live deploy".

Steps and expected observations:
1. `docker compose -f deploy/compose.yml exec server /nodejs/bin/node -e "console.log(process.getuid())"`
   (distroless has no shell, so exec node itself)
   - Expect a non-zero uid (`65532`, the distroless `nonroot` user): the process is non-root.
2. `docker compose -f deploy/compose.yml port server 8080`
   - Expect no host mapping (an error / empty output): 8080 is not published.
3. From a machine outside the host: `curl -sS -m 5 http://${MSGR_DOMAIN}:8080/healthz`
   - Expect a connection failure or timeout: port 8080 is not reachable from
     outside the compose network.
4. From inside the network: `docker compose -f deploy/compose.yml exec caddy wget -qO- http://server:8080/healthz`
   - Expect the healthz JSON: the server is reachable only inside the compose network.

## MSGR-11.3-SERVER — least-privilege DB role

Proves the server connects as the `APP_DB_USER` role that
`deploy/initdb/10-app-role.sh` creates, not as the `POSTGRES_USER` superuser
(the shape is pinned by `src/deploy/compose.test.ts` and
`src/deploy/initdb.test.ts`). Run against the stack from "MSGR-1.9-SERVER —
live deploy", on a fresh volume or after the one-time upgrade step in
`deploy/README.md`.

Steps and expected observations (steps 1-2 run in an admin session opened with
`docker compose -f deploy/compose.yml exec postgres sh -c 'psql -U "$POSTGRES_USER" -d "$POSTGRES_DB"'`):
1. `\du`
   - Expect the `APP_DB_USER` role listed WITHOUT `Superuser`, `Create role`
     or `Create DB`.
2. `select pg_get_userbyid(datdba) from pg_database where datname = current_database();`
   then `select distinct tableowner from pg_tables where schemaname = 'public';`
   - Expect `APP_DB_USER` from both: it owns the database and every table.
3. `docker compose -f deploy/compose.yml exec postgres sh -c 'psql "postgres://$APP_DB_USER:$APP_DB_PASSWORD@127.0.0.1:5432/$POSTGRES_DB" -tAc "select current_user, rolsuper from pg_roles where rolname = current_user"'`
   - Expect `<APP_DB_USER>|f`: the credentials in `DATABASE_URL` log in as a non-superuser.
4. `docker compose -f deploy/compose.yml logs server | grep migrate:` and
   `curl -sS https://${MSGR_DOMAIN}/healthz`
   - Expect the `migrate: N applied, M already applied` line (no error) and a
     200: migrations ran and the server is healthy under the app role.
5. After a backup and restore (`deploy/README.md`, "Backups"), repeat step 2.
   - Expect the same owners: `pg_restore --clean` keeps the recorded ownership.

## MSGR-8.1-SERVER — coturn accepts issued credentials

Proves that the coturn relay in `deploy/compose.yml` accepts the TURN
credentials `GET /v1/calling/turn` issues, and only until they expire. The
scheme is pinned by `src/calling/turn.test.ts` and the deploy shape by
`src/deploy/coturn.test.ts`. Run against the stack from "MSGR-1.9-SERVER —
live deploy".

Setup:
1. The live stack, with `TURN_SECRET`, `TURN_URIS` and `TURN_EXTERNAL_IP` set
   in `deploy/.env` (see `deploy/README.md`), and the TURN ports from
   `deploy/README.md` ("TURN (coturn) ports") open to the internet.
2. One registered device credential: `<aci>.1` and its password `<pw>`.
3. A second host with Docker, to run coturn's test client as
   `docker run --rm coturn/coturn:4.6 turnutils_uclient ...`.

Steps and expected observations:
1. `curl -sS -u '<aci>.1:<pw>' https://${MSGR_DOMAIN}/v1/calling/turn`
   - Expect 200 with `{"username":"<expiry>:<aci>","password":"...","uris":[...],"ttl":3600}`:
     the username's expiry is about one hour from now (`date +%s` plus 3600), and
     `uris` holds at least one `turn:` and one `turns:` URI.
2. From the second host, allocate with that username and password, plain and over TLS:
   `docker run --rm coturn/coturn:4.6 turnutils_uclient -t -u '<username>' -w '<password>' -p 3478 ${MSGR_DOMAIN}`
   and `docker run --rm coturn/coturn:4.6 turnutils_uclient -t -S -u '<username>' -w '<password>' -p 5349 ${MSGR_DOMAIN}`
   - Expect both runs to report the allocation succeeded (no `401`
     `Unauthorized`): coturn recomputed the HMAC from its own copy of the secret.
3. After the username's expiry epoch has passed (more than an hour after step 1;
   check with `date +%s`), repeat step 2 with the same username and password.
   - Expect both runs to fail the allocation with `401` `Unauthorized`.

Expected observation: accepted until the TTL, rejected after it.

## MSGR-11.19-SERVER — hardened coturn

Proves that the hardened coturn service in `deploy/compose.yml` still starts
and relays, and that its quotas and extra denied ranges hold. The deploy shape
is pinned by `src/deploy/coturn.test.ts`; only a live run proves the image
accepts it.

Setup: the same as "MSGR-8.1-SERVER — coturn accepts issued credentials"
(live stack, TURN ports open, one device credential, a second host with
Docker), after `docker compose -f deploy/compose.yml up -d`.

Steps and expected observations:
1. `docker inspect $(docker compose -f deploy/compose.yml ps -q coturn) --format '{{json .HostConfig}}'`
   - Expect `CapDrop` `["ALL"]`, `CapAdd` exactly `SETUID`, `SETGID` and
     `NET_BIND_SERVICE`, `ReadonlyRootfs` `true`, `SecurityOpt` containing
     `no-new-privileges:true`, and `LogConfig` `{"Type":"json-file","Config":{"max-file":"3","max-size":"10m"}}`.
2. `docker compose -f deploy/compose.yml logs coturn`
   - Expect the TLS listener on 5349 to be up, and no `Cannot create pid
     file`, SQLite or permission-denied errors.
3. Repeat steps 1 and 2 of the MSGR-8.1-SERVER step (fetch a credential,
   allocate plain and over TLS).
   - Expect both allocations to succeed, as before.
4. From the second host, ask for more allocations than `user-quota` (6) under
   one credential:
   `docker run --rm coturn/coturn:4.6 turnutils_uclient -t -m 8 -u '<username>' -w '<password>' -p 3478 ${MSGR_DOMAIN}`
   - Expect the allocations past the sixth to fail with `486`
     `Allocation Quota Reached`.
5. Ask the relay to reach a CGNAT address:
   `docker run --rm coturn/coturn:4.6 turnutils_uclient -t -e 100.64.0.1 -u '<username>' -w '<password>' -p 3478 ${MSGR_DOMAIN}`
   - Expect the permission to be refused with `403` `Forbidden IP`.

Expected observation: coturn runs and relays with only its three capabilities,
caps one user's allocations, refuses the reserved ranges, and keeps a bounded
log.

## MSGR-1.17-SERVER — typing on Desktop never re-alerts the phone

Proves on real devices that only a prekey/ciphertext envelope raises an alert:
an own-device sync from Desktop (sent after every typing pause) is a silent
wake even while older mail is undrained. The rule is pinned by
`src/push/alert-cause.test.ts`; only a live run proves the phone stays quiet.

Setup:
1. The deployed relay running this build (`/healthz` `buildSha` at or after the
   MSGR-1.17-SERVER commit).
2. User A's iPhone with an app build that registers `alertNotifications: true`,
   linked to msgr Desktop. Push notifications are allowed on the phone.
3. User B, on any second device, in a 1:1 conversation with A.

Steps and expected observations:
1. Background the phone (go to the home screen and lock it). From B, send A one
   message.
   - Expect exactly one `New message` alert with sound on the phone. Do not open
     it: this message stays undrained (pending) on the relay.
2. On Desktop, open the 1:1 conversation with B and type for one minute without
   sending, pausing for a few seconds now and then (each pause makes Desktop send
   a draft sync to the phone).
   - Expect no new banner, no banner refresh and no sound on the phone for the
     whole minute.
3. On Desktop, send the message.
   - Expect the sent message to alert exactly once on B's device, and A's phone
     (which receives it as an own-device sync) to show no repeat of the step-1
     alert and no sound.
4. From B, send A another message.
   - Expect exactly one `New message` alert with sound.

Expected observation: no banner and no sound while typing continues on Desktop;
the message sent at the end alerts once, and every message from B alerts once.

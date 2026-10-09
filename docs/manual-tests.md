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

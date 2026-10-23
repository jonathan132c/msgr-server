# MSGR Lab runbook

MSGR Lab is a development copy of Jon's MSGR messenger. It has two parts:

- an isolated dev server, the compose project `msgr-lab` on the QNAP;
- the Android **lab** build (`app.msgr.android.lab`, shown as "MSGR Lab"), running on two emulators on SRMAIN03.

Atlas tracks it in `20 Projects/MSGR Lab.md`. All commands below run in **Git Bash on SRMAIN03**, from `M:\AtlasEngineering\MSGR\lab`. `lab.sh` prints every underlying command before it runs it.

## Layout

| Path | What it is |
|---|---|
| `M:\AtlasEngineering\MSGR\msgr-server`, `msgr-android`, `msgr-ios` | Git clones. `main` tracks `upstream` (Jon's GitHub) untouched. Our work happens on `lab/main` and `lab/<topic>`. |
| `M:\AtlasEngineering\MSGR\lab` | This repository: compose override, lab Caddyfile, env generator, `lab.sh`, `tools/` and `docs/`. It holds no secrets. |
| `M:\AtlasEngineering\MSGR\lab-evidence` | Build/test logs and E2E JSON. Not in git. |
| `lab/tls/` (gitignored) | The public lab root certificate and its SPKI pin, fetched by `./lab.sh tls`. |
| `lab/.tools/` (gitignored) | A `python3.exe` venv copy for the Android gate's `:coverageCheck`, created by `./lab.sh setup`. |

### NAS (QNAP TS-973AX, LAN 192.168.86.99)

Everything on the NAS lives under `/share/Container/msgr-lab` (mode 700):

| Path | Contents |
|---|---|
| `src/` | `git archive` of msgr-server `lab/main`. `.lab-source-sha` names the commit. |
| `lab/` | `compose.lab.yml` and `Caddyfile.lab`, copied from this repository. |
| `secrets/lab.env` | Mode 600, generated on the NAS by `server/make-lab-env.sh`. It is never printed and never committed. |
| `backups/` | `pg_dump` files, mode 600. |

The compose project is `msgr-lab`:

| Kind | Names |
|---|---|
| Containers | `msgr-lab-postgres-1`, `msgr-lab-server-1`, `msgr-lab-caddy-1`. coturn is parked behind the `calls` profile and not running. |
| Network | `msgr-lab_default` (172.29.64.0/22) |
| Volumes | `msgr-lab_pgdata`, `msgr-lab_caddy_data`, `msgr-lab_caddy_config` |
| Image | `msgr-lab/server:<sha>` |
| Published port | One only: `192.168.86.99:8743 -> caddy:443` |

The lab has no router, DNS or firewall change, and no public exposure.

## Endpoint and TLS

- **Base URL.** `https://msgr-lab.192-168-86-99.sslip.io:8743`. sslip.io is public wildcard DNS that answers with the IP written in the name (Jon's production uses the same service), so no DNS change was needed. The emulators resolve it through the host.
- **Certificate.** Caddy's internal CA (`tls internal`) issues it. The leaf lasts 12 h and the intermediate 7 days; Caddy rotates both. The root lasts 10 years and sits in `msgr-lab_caddy_data`.
- **What the app trusts.** The lab build trusts that root for this one host only (`<domain-config>` trust anchor) and pins the root's SPKI (`MSGR_HOST_PIN`). Every other host keeps the system-CA baseline, and cleartext is refused everywhere. Release and debug build configuration and resources are unchanged from upstream (APK byte identity is not claimed).
- **If `msgr-lab_caddy_data` is ever recreated**, the root changes. Run `./lab.sh tls`, then `build`, then `install`.

## Section-8 actions

| Action | Command |
|---|---|
| Start MSGR Lab | `./lab.sh start` |
| Stop MSGR Lab | `./lab.sh stop` (the data volumes stay) |
| Inspect deployment health | `./lab.sh health` (container health plus HTTPS `/healthz` checked against the lab CA). `./lab.sh status` and `./lab.sh logs [n]` also help. |
| Sync lab override to NAS | `./lab.sh sync` copies `server/compose.lab.yml` + `Caddyfile.lab` to the NAS and records the lab repo SHA (`deploy` runs it too) |
| Deploy server changes | `./lab.sh deploy`: backup, then `git archive` of msgr-server `lab/main`, then rebuild. Migrations run automatically on boot and fail the container if they fail. |
| Back up | `./lab.sh backup` |
| Build Android | `./lab.sh gate` runs the upstream quality gate `./gradlew build check`. `./lab.sh build` builds the lab APK. |
| Launch both emulators | `./lab.sh emulators`: `msgr-lab-daniel` ("Daniel Test", emulator-5554) and `msgr-lab-jon` ("Jon Test", emulator-5556) |
| Install latest debug build | `./lab.sh install`, then `./lab.sh launch` |
| Register test accounts | `./lab.sh register` (see below) |
| Run messaging tests | `./lab.sh test --restart-server --relaunch` |
| Reset disposable test accounts | `./lab.sh reset-apps` then `./lab.sh register`. Add `./lab.sh reset-server --yes` (it backs up first) to wipe the lab database as well. |
| Capture diagnostics | `./lab.sh diag` writes to `lab-evidence/diag-<utc>/`. It contains logs, so keep it out of git. |
| Device gate (instrumented) | `ANDROID_SERIAL=emulator-5556 ./gradlew :app:connectedDebugAndroidTest`, run in `msgr-android` |

First time on a machine: `./lab.sh setup` installs the python3 shim and the pre-push guards.

## Register

`./lab.sh register` drives each app's normal flow:

1. Phone number: **+1 604 555 0101** (Daniel Test) or **+1 604 555 0102** (Jon Test). 555-01xx numbers are reserved for fiction.
2. The 6-digit code. The server's `VERIFICATION_SENDER=log` writes it to the server log, and `tools/register.py` pipes it into the emulator without printing it (it does pass through the `adb shell input text` argv on SRMAIN03). It takes the newest code in the last 3 minutes, so register one emulator at a time. For manual use, `./lab.sh code` shows the newest code. Never paste it anywhere.
3. "Not now" on restore, then the profile name and a username (`danieltest.NN`, `jontest.NN`).
4. Daniel starts a chat with Jon's username, and Jon accepts the message request.

> [!note] Live delivery after registration
> The app opens its WebSocket on an app foreground (`LiveDelivery.foregroundObserver`). On a fresh registration there has been no foreground since the credential appeared, so the socket does not open until the app is backgrounded and reopened. The register script does that once. This is upstream behaviour, not a lab change.

Other notes:

- Phone-number lookup in "New message" deliberately says "use Find contacts". The lab uses usernames.
- Conversation and registration screens set FLAG_SECURE, so `adb screencap` is black there. The tools read the accessibility tree (`uiautomator dump`) instead. The app was not changed for this.
- With `hw.keyboard=yes`, the soft keyboard would cover bottom-sheet buttons. The register script sets `show_ime_with_hard_keyboard 0` on each emulator.

## Version control

- **Remotes.** `upstream` is `github.com/jonathan132c/msgr-*`. Jon allows pushes to `lab/*` branches only (gate `msgr_upstream_push_non_main_2026_10_22`).
- **Pre-push hook.** `hooks/pre-push` is installed in each clone by `setup`. It refuses `main`, any non-`lab/*` ref, tags, deletes and force (non-fast-forward) pushes.
- **Enforcement is client-side only.** The hook can be bypassed with `--no-verify`, and the upstream push URL is live. This hook plus the Atlas git-action-guard are the only enforcement; never bypass either.
- **Hook test.** It was tested with synthetic pre-push input. The Atlas git-action-guard itself refuses even `git push --dry-run` to `main` from an agent.
- **Jon's CI.** The workflows trigger on push to `main`, on `pull_request`, on schedule or on manual dispatch. Pushing a `lab/*` branch runs none of them. Never open a PR into `main`, and never edit `.github/workflows` on a lab branch.
- **Importing Jon's work.** `git fetch upstream`, then on `lab/main` run `git merge upstream/main`. Resolve conflicts there and re-run gate, build and test before pushing. Never merge unverified upstream changes into a lab build that others use.
- **Windows line endings.** Clones must use `core.autocrlf=false`. With CRLF checkouts, 12 `:core` vector tests fail because they byte-compare documents.

## Compatibility

See `docs/compatibility.md`. Rule: a lab client feature must not require a server change that Jon's production does not have, unless the feature is gated to the lab and recorded there.

# AWS verification — 2026-10-13

Relay: `https://chat.3-135-66-6.sslip.io` on the existing `msgr-prod`
Lightsail instance in `us-east-2`. Initial verified deployment:
`4eadb6e99bd0b75345a94728995a2fb520703a61`.

## Evidence and limits

| Area | Evidence |
| --- | --- |
| Encrypted cross-platform messaging | Swift `LiveCrossPlatformTests` and Kotlin `LiveCrossPlatformTest` both passed against AWS. Both register, upload real libsignal prekeys, send ciphertext, decrypt the other client's text, process encrypted delivery receipts, acknowledge the durable mailbox, and reject duplicate insertion. These run the production protocol implementations on macOS/JVM. |
| Server regression suite | 1,081 tests in 68 files passed against a disposable PostgreSQL. Coverage: 93.60% statements, 85.82% branches, 95.94% functions, 95.93% lines; committed baseline passed. |
| Android | Full build/check passed with the live-test additions. The API-35 emulator suite is required in final PR CI. |
| iOS | Full package, app-hosted and simulator UI gate passed with the live-test additions. Physical iPhone 17 Pro UI also passed: username lookup, sent text, received Android reply; Android confirmed its encrypted delivery receipt. |
| Live feature checks | `scripts/deploy/live-smoke.mjs` passed all ten checks listed below against real PostgreSQL, WebSockets, and private Lightsail object storage. |
| Deployment | Exact SHA reported over publicly trusted HTTPS; public TURN TLS certificate/hostname verified and authenticated UDP/TCP/TLS packets relayed; database backup produced; unchanged SHA rerun printed `Unchanged and healthy` without restart. |

Live smoke checks: unauthenticated mailbox denial; username reservation,
confirmation, hash lookup, encrypted links and revocation; registration lock
and discoverability settings; byte-exact attachment and encrypted profile/
avatar storage round trips with unsigned access denied; group state,
permissions and revision conflicts; device linking and credential revocation;
blocking and silent message drop; WSS delivery and durable acknowledgement;
expiring TURN credential issuance; signed free-tier backup upload, restore,
wrong-key refusal and deletion.

**This is not a claim that every product feature has been verified on physical
phones.** Push delivery needs APNs and FCM credentials absent from the server.
The Android phone is not available yet. SMS delivery was not exercised: the
live tests use administrator-verified sessions for reserved example numbers,
without sending SMS. Paid backup billing uses the existing stub subscription
provider. TURN UDP, TCP and TLS each relayed ten packets with zero loss after fixing
same-relay peer permissions; the database container remained denied. This
transport check does not prove an audio/video call; the
clients' unfinished calls/stories screens are outside this task's agreed scope.
Simulator UI tests use the repository's fixtures. The physical iPhone test uses
the real app account and production services; its Android peer runs the production
Kotlin protocol stack on the JVM, not an Android phone.

## Repeat the live checks

Use disposable accounts only. Create an owner-only directory (`chmod 700`).
Place `ios-session.json` and `android-session.json` there, each containing
`{"baseURL":"https://your-relay","sessionId":"a-fresh-verified-session"}`.
Acquire each session through the registration API and verify it through the
normal flow or an authorized, narrowly scoped test-account database update.
Never disable verification globally. Sessions are single-use; use fresh ones
for a rerun and respect the registration rate limits.

Run the two client commands concurrently from their respective checkouts:

```sh
MSGR_LIVE_DIR=/private/proof swift test --filter LiveCrossPlatformTests
MSGR_LIVE_DIR=/private/proof ./gradlew :core:test --tests '*LiveCrossPlatformTest' --rerun-tasks
```

Both write `*-ready.json` with disposable device credentials and
`*-result.json` on success. Keep these files private and out of Git, logs and
CI artifacts. The Gradle rerun flag is required because environment changes
alone do not invalidate its cached test task. Then, from the server checkout:

```sh
MSGR_LIVE_DIR=/private/proof node scripts/deploy/live-smoke.mjs
MSGR_LIVE_DIR=/private/proof python3 scripts/deploy/live-turn.py
```

The script prints only check names and writes `server-result.json` plus a
private short-lived `turn.json`. It never prints a credential or presigned URL.
The TURN packet check requires Docker and uses coturn's test client with a
500 ms interval for WAN permission setup. An optional `MSGR_TURN_PRIVATE_PEER`
address proves private-peer denial. Repeated failed allocations can exhaust the
per-account quota until they expire; do not weaken quotas to rerun a test.
The API smoke uses opaque random bytes for storage/relay checks; the separate
client exchange is the proof of actual end-to-end encryption and decryption.

The opt-in iOS `LiveMessagingUITests` uses the installed app's real account.
Set `MSGR_LIVE_PEER` in its test runner to an active disposable Android peer
username, reserved and confirmed through the API.
For that peer, put `"mode":"phone"` in `android-session.json` before starting
the Kotlin test. Unlock/register the iPhone first and accept Apple's testing
authentication prompt. The generated test scheme uses screenshots: video
recording correctly activates the app's capture shield and prevents taps.
The test sends `iphone-device-live` through the real UI
and waits for the Android stack's decrypted reply, `android-to-iphone-live`.

## Review scope

Review the submitted diff for exact-revision CI gating, pinned SSH identity,
secret handling, deployment locking, backup-before-restart ordering,
success-marker handling after failures, Compose volume continuity, actual
object-store wiring, client HTTP framing, and test claims versus their real
execution environment. Failure and unchanged-code paths have executable
regressions in `src/deploy/nightly.test.ts`; the iOS bodyless-request regression
was observed failing before the transport fix.

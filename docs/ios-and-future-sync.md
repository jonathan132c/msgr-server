# MSGR Lab: iOS lab build (§11) and future server sync (§12)

This document is documentation only. **Source:** `msgr-ios` @ `de1ebb9f`, `msgr-android` @ `020bd986` and `msgr-server` @ `3381150a`, all on `upstream/main` (see [provenance.md](provenance.md)). The `.env` and `.env.example` files were not read.

## §11 A separate iOS dev/lab version

### What the repo has today

| Item | Where | Current value / behaviour |
|---|---|---|
| Project generation | `msgr-ios/project.yml` (xcodegen; `make xcodeproj` generates `Msgr.xcodeproj`, which is gitignored), workspace `xcode/Msgr.xcworkspace` | One app target, `Msgr`, on iOS 17+ for iPhone only. |
| Bundle ids | `project.yml:4` sets `bundleIdPrefix: com.jonathanecole`; `:59` sets the app to `com.jonathanecole.msgr`; `:138` `.calls`, `:159` `.apptests` and `:176` `.uitests` | These are all Jon's identifiers, registered in his App Store Connect. `testflight.yml:6` says `app.msgr.ios` is taken by another team. |
| Entitlements | `project.yml:49-54` | `aps-environment: development`, plus associated domains `applinks:$(MSGR_APPLINKS_HOST)`. The App ID needs the Push and Associated Domains capabilities. |
| Server base URL | `project.yml:17-26` sets the build setting `MSGR_BASE_URL`, which defaults to **Jon's production host**, and `MSGR_APPLINKS_HOST`. `:107` copies it into the Info.plist. `Sources/MsgrAPI/BaseURL.swift` (`MsgrBaseURL.validate`) refuses anything that is not https. `Sources/MsgrAppShell/AppEnvironment.swift:67` calls `requireFromMainBundle()`, so a missing or invalid value is fatal at launch. | **An override mechanism exists:** it is a build setting, overridable per configuration or on the `xcodebuild` command line (`project.yml:19-20`). Only `settings.base` is defined. There is no Debug, Release or Lab configuration split. |
| TLS pinning | none for the server | iOS has **no server certificate or SPKI pinning**. `Sources/MsgrProtocol/LinkPreviewTLS.swift` covers link-preview fetches only. Contrast Android: `MSGR_HOST_PIN` adds a `<pin-set>` (`msgr-android/app/build.gradle.kts:24-31`, `res/xml/network_security_config.xml`). |
| ATS | `project.yml:108-110`; `make plist-check` (`scripts/check_info_plist.sh`, part of `make gate`) | Apple's strict default applies. There is deliberately no `NSAppTransportSecurity`, and the gate fails if `NSAllowsArbitraryLoads` or exception domains ever appear. |
| TestFlight | `.github/workflows/testflight.yml`, `.github/workflows/testflight-check.yml`, `.github/testflight/` (`ExportOptions.plist` with `__TEAM_ID__` substituted, `fastlane/Fastfile` lane `external`, `version.py`), `docs/testflight-releases.md` | Runs nightly at 09:00 UTC and on `workflow_dispatch`. Archive and upload run on a **self-hosted macOS runner** (`[self-hosted, macOS, nightly]`). Signing is automatic and uses an App Store Connect API key (secrets `ASC_KEY_ID`, `ASC_ISSUER_ID`, `ASC_KEY_P8`; var `APPLE_TEAM_ID`). Builds go to an **external** group (`TESTFLIGHT_GROUP_ID`) with `submit_beta_review: true`. Versions are `<epoch>.<run>.<attempt>`. |
| Simulator | `Makefile:4-26` | `make uitest` uses `SIMULATOR ?= iPhone 15`, `IOS_VERSION`, and `DESTINATION=platform=iOS Simulator,…`. |

### What a lab iOS build needs

1. **An Apple Developer Program membership of our own** (Daniel's, or SkyRendering's). Do **not** use Jon's team, his App Store Connect API key, his App Store Connect record or his GitHub secrets. Without a paid membership there is no TestFlight, and free provisioning gives only 7-day device installs, with no Push and no Associated Domains.
2. **A separate bundle id under our prefix**, for example `<our-prefix>.msgr.lab`, with matching `.calls`, `.apptests` and `.uitests` ids. Two changes are needed:
   - override `bundleIdPrefix` and the four `PRODUCT_BUNDLE_IDENTIFIER`s;
   - create the App ID with the Push Notifications and Associated Domains capabilities.

   The cleanest way is a lab-only overlay, such as a separate xcodegen spec or a lab configuration, kept on a lab branch. Do not edit upstream defaults.
3. **The base URL comes from the existing build-setting override.** Pass `MSGR_BASE_URL=https://<lab-host>` and `MSGR_APPLINKS_HOST=<lab-host>` on `xcodebuild` or in the lab configuration. The value must be https, or the app fails at launch.
   - Universal links (`/g/<linkId>`) also need the lab server to serve an `apple-app-site-association` file that names the lab bundle id and team.
   - Push needs the lab server's APNs credentials for the lab bundle id. That configuration lives in msgr-server's push setup (`src/push/`); its details are not covered here.
4. **Trusting the lab server's certificate.** Because ATS is strict and the app has no pinning, there are two options:
   - **Preferred:** give the lab host a **publicly trusted certificate**, for example Let's Encrypt on a lab DNS name. That needs no app change and nothing installed on the phones.
   - **Lab private CA:** install the CA on each test device as a configuration profile, then enable it under Settings › General › About › Certificate Trust Settings. That is device trust, not app config.

   A lab-signed CA must **never** be embedded in the app bundle, added to `Info.plist` or ATS exceptions, or placed in any Release, TestFlight or App Store configuration. It also must not reach Jon's repo or workflows. `make plist-check` would rightly fail an ATS exception.
5. **Distribution to Daniel and Jon:**
   - TestFlight under our team: internal testers need App Store Connect users, and external testers need beta review.
   - Alternatively, ad-hoc or development provisioning with registered device UDIDs.
   - A lab workflow, if any, must be our own copy with our own secrets and runner. The upstream `testflight.yml` targets Jon's app record and must not be pointed at.
6. **Mac requirement.** Building, signing, the Simulator and `make gate` / `make uitest` all need macOS with Xcode. Upstream CI uses a self-hosted Mac. **No Mac is known in this environment**, so the iOS lab build is blocked on access to a Mac or a hosted macOS CI runner. Hosted macOS minutes bill at 10x (`testflight.yml:1-2`).

### Compatibility with the lab server version

- Both clients speak `/v1` (`MsgrAPI`; `msgr-android/core/.../live`). The WebSocket is `/v1/websocket` on Android and `/websocket` on iOS, and the server accepts both (`msgr-server/src/delivery/websocket.ts`, `WEBSOCKET_PATHS`).
- Android's route strings (accounts, keys, messages, profile, groups, devices, attachments incl. `/:id/download-url`, backups incl. media, calling/turn, discovery, provisioning, registration) all exist in the server at `3381150a`.
- The iOS route set was not enumerated route by route. Prove it by running the iOS build against the lab server.
- Version skew: the server's `upstream/main` is from 2026-10-14, and both clients are from 2026-10-22. Pin the lab trio to explicit SHAs and record them. Do not assume `main` on each side is a matched set.
- The content document is end-to-end and is not seen by the server. Android and iOS share `docs/content-schema.md` (`v` = 1), so mixed-platform lab chats work only while both builds implement the same kinds. Any kind one side lacks renders as "Unsupported message" there (see the code-ownership doc, §2).

## §12 Future server sync: not now

The decision for now:

- **The lab database is separate.** The lab msgr-server runs its own Postgres. Lab accounts are registered against it, and there is no shared identity with Jon's production.
- **No production data is ever copied in.** That covers dumps, envelopes, accounts, keys, attachments and backups. Production envelopes are end-to-end ciphertext keyed to production devices, so they would be both unusable and inappropriate to hold.
- **No replication, failover or federation** between the lab and production servers. Nothing syncs in either direction.

Compatibility facts that would shape any future sync or merge-back architecture:

| Requirement | What exists today |
|---|---|
| Protocol versioning | Only path versioning (`/v1`, `API_PREFIX` in msgr-server). There is no version handshake, no `minClientVersion`, and no "426 upgrade" path on either side. Android and iOS send no client-version header. The server exposes only `buildSha`, `configDigest` and `uptimeSeconds` on unauthenticated `GET /healthz` (`msgr-server/src/server/app.ts:308-327`, `src/version.ts`). |
| Strict server schemas | Request bodies use `additionalProperties: false`, and the envelope `type` is a closed enum (`src/messages/routes.ts:145-165`; `src/messages/envelope-type.ts`, whose codes are persisted and never renumbered). A client field or envelope type the server lacks is a 400. **The server must ship first.** |
| Content versioning | `v: 1` with readers that tolerate unknown keys. An unknown kind or version becomes a stored "Unsupported message" row and is never dropped (`content-schema.md:272`, vectors `:532-546`; Android `ContentCodec.kt`; iOS `ContentDocument.swift:30-38`). Additive optional fields are compatible. A new kind is visible but harmless on old clients. |
| Server migrations | Forward-only SQL files `msgr-server/migrations/0001…0017`, applied by `src/db/migrate.ts` under advisory lock `7_340_001`, with a SHA-256 checksum per file. The runner refuses a missing (`:105`), renamed or edited applied migration. A lab-only migration therefore permanently forks the schema lineage, so lab migrations must never be numbered in upstream's sequence. |
| Client migrations | Android: `core/.../db/SchemaMigrator.kt` is forward-only and refuses a database ahead of the code. iOS: `Sources/MsgrStorage/MsgrMigrations.swift` uses GRDB, is append-only, and never sets `eraseDatabaseOnSchemaChange`. A lab client build with extra local migrations cannot later be "downgraded" to an upstream build on the same install. Use a separate bundle id or applicationId so the installs never share a database. |
| Identity and ids | Server envelope `guid` and per-account ACIs belong to the server that minted them. Message identity on clients is `(senderAci, sentAt)` (see the code-ownership doc). Neither can be moved between servers. |

Prerequisites before any future sync is even designed:

- an explicit client and server version-negotiation contract;
- a migration-namespace rule for lab schema changes;
- Jon's agreement.

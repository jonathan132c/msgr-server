# MSGR Lab: code ownership and the physics extension (request §10)

This document is documentation only. Nothing here is implemented.

- **Source:** `msgr-android` @ `020bd986` and `msgr-server` @ `3381150a`. Both are `upstream/main`; see [provenance.md](provenance.md).
- **Path abbreviations:**
  - `A/` = `msgr-android/app/src/main/kotlin/app/msgr/android/`
  - `C/` = `msgr-android/core/src/main/kotlin/app/msgr/core/`
  - `S/` = `msgr-server/src/`

## 1. Who owns what

| Concern | Owner (file) | Notes |
|---|---|---|
| Conversation screen | `A/ui/conversation/ConversationScreen.kt` (`ConversationScreen`, private `MessageList`) | Stateless. A root `Box(fillMaxSize)` holds the `Column` (header, pinned banner, list, composer), followed by the overlays: `MessageMenu`, `ImageViewer` and `ViewOnceViewer`, drawn last so they sit on top. The list is a `LazyColumn(reverseLayout = true)` with `items(…, key = { it.id })`. |
| Screen state and wiring | `A/ui/conversation/ConversationRoute.kt`, `ConversationUiState.kt` (`ConversationUiState`, `ConversationActions`) | The route re-reads msgr.db after every write and calls `SecureWindow()` (FLAG_SECURE, line 86), so a conversation cannot be screenshotted or screen-recorded. A demo has to be filmed with an external camera, or SecureWindow has to be relaxed in a lab-only build. |
| Bubble rendering | `A/ui/conversation/MessageBubble.kt` (`MessageItem` → `MessageContent` → `TextBubble`, `QuoteBlock`, `TimerRow`, `SafetyNumberNotice`, `TypingRow`) | `MessageItem` dispatches on `MessageKind`. Attachment and voice bubbles live in `AttachmentBubbles.kt` and `VoiceBubble.kt`, link cards in `PreviewCard.kt`, and reaction chips in `MessageMenu.kt` (`ReactionChips`). |
| Swipe-to-reply | `MessageBubble.kt` (`SwipeToReply`) | `detectHorizontalDragGestures` plus `Modifier.offset`, applied to Text rows only. This is the only per-bubble drag in the app. |
| Long-press | `A/ui/conversation/MessageLongPress.kt` (`detectBubbleLongPress`), wired at `MessageBubble.kt:107` | The detector watches `PointerEventPass.Initial` without consuming. Once it fires, it consumes the rest of the gesture. |
| Long-press menu | `A/ui/conversation/MessageMenu.kt` (`MessageMenu`), `MessageActionsController.kt`, `MessageMenuState` in `ConversationUiState.kt` | The menu offers reactions, Reply, Edit, Pin/Unpin and Copy. It is drawn as an overlay inside the conversation window and handles Back itself. |
| Message model and storage | `C/messaging/MessageStore.kt` (`MessageRow`, `MessageKind`, `MessageStatus`, the store interface), `A/db/MessageDao.kt`, `A/db/MsgrDb.kt`, and the schema in `C/db/MsgrMigrations.kt` | SQLCipher database. The migrator, `C/db/SchemaMigrator.kt`, is forward-only and refuses to open a database that is ahead of the code. |
| Message identifiers | `MessageRow` in `C/messaging/MessageStore.kt`; `IncomingEnvelope` in `C/messaging/WireModels.kt`; the `processed_envelopes` table (migration 0005 in `C/db/MsgrMigrations.kt`) | Three identifiers, described in the bullets below this table. |
| Sending and retry | `C/messaging/MessageSender.kt`, `C/messaging/Outbox.kt`, `A/messaging/OutboxRunner.kt`, `A/messaging/Messaging.kt` (`MessagingRuntime`, protocol lock) | Retries follow the schedule +1, +2, +4, +8 and +16 s, then the message is marked Failed. A retry keeps the original `sentAt`. |
| Receiving and event handling | `C/messaging/EnvelopeProcessor.kt` (deduplicates by guid, acks after commit), `C/messaging/MessageReceiver.kt` (`dispatch`, line ~135: `when (content)` over every kind), `C/groups/GroupReceiver.kt`, `C/messaging/MessageMutations.kt` and `Pins.kt` (reaction, edit and pin), `C/messaging/Typing.kt` | |
| Content document (E2EE payload) | `C/content/Content.kt` (sealed `Content`), `C/content/ContentCodec.kt`, spec `msgr-android/docs/content-schema.md` (mirrored at `msgr-ios/docs/content-schema.md`) | Canonical JSON with `v` fixed at 1. A document is one of the 12 kinds below, padded to 160 B and encrypted with libsignal. |
| Sync (mailbox and own devices) | `C/live/MailboxFetcher.kt` (GET /v1/messages pages, at most 50 pages per drain), `A/messaging/LiveDelivery.kt` (drain on foreground, then socket), the `sentSync` kind in `MessageSender.kt` / `MessageReceiver.kt`, `A/messaging/BackupRuntime.kt` (encrypted backups) | |
| Real-time transport | Client: `C/live/WebSocketClient.kt` (acks `{"ack":"<guid>"}` after commit; backoff 1→60 s; close code 4409 = replaced), `C/live/LiveSocket.kt`, `A/net/OkHttpLiveSocketFactory.kt` (`wss://<host>/v1/websocket`, Basic auth on the upgrade), `A/net/MsgrHttp.kt`. Server: `S/delivery/websocket.ts` (`WEBSOCKET_PATHS = ['/v1/websocket','/websocket']`), `S/messages/routes.ts`, `S/messages/message-store.ts`, `S/messages/notifier.ts` | The server only relays. It never reads envelope content (`S/messages/envelope-type.ts`). |
| Multiplayer / shared sessions | **None.** | The nearest things are: Typing (`Content.Typing`, an ephemeral kind that is not stored), group fan-out (`C/groups/`, `S/groups/`), and 1:1 WebRTC calls (`A/calls/`, `C/calls/`, `C/content/CallJson.kt`, `S/calling/`). The app has no concept of a shared interactive session. |
| Animation / physics | **Almost none.** | The app uses `listState.animateScrollToItem` (`ConversationScreen.kt:311,326`) and `graphicsLayer` zoom in `ImageViewer.kt` / `ViewerZoom.kt`, and two QR codes are drawn on a `Canvas` (`ui/safety/SafetyNumberQrCard.kt`, `ui/username/UsernameQrCard.kt`). Nothing uses `withFrameNanos`, `Animatable`, springs or `onGloballyPositioned`, and there is no physics library. Toolkit: Compose BOM 2025.06.01, foundation and material3 (`gradle/libs.versions.toml`), Kotlin 2.1.21, minSdk 26. |

The three message identifiers:

- `MessageRow.id`: a local random UUID. It is the primary key on this device only, and it is the `LazyColumn` key.
- `(senderAci, sentAt)`: the sender's content timestamp in ms. It is the cross-device identity. Receipts, quotes, reactions, edits and pins name a message this way, for example `Content.Reaction.targetTimestamp` and `targetAuthorAci`.
- Envelope `guid`: the server's id for a delivery, used for ack, DELETE and replay deduplication. It is never logged.

## 2. Unknown content: how older clients behave (cite before designing anything shared)

Old clients do **not** ignore a new content kind silently.

- **Unknown `kind`, a `v` other than 1, or a missing or mistyped field:** the document decodes to `Content.Unsupported` and is stored as a **visible "Unsupported message" row**.
  - Android: `ContentCodec.decodeJson` and `readKind`'s `else -> null` (`C/content/ContentCodec.kt:68-78, 223-236`) lead to `MessageReceiver.onUnsupported` (`C/messaging/MessageReceiver.kt:148, 505-528`). The row is `MessageKind.Unsupported` and renders "Unsupported message" (`C/messaging/MessageStore.kt:51-83`; `C/chatlist/MessagePreview.kt:64`).
  - From an unknown sender, the row opens a message request.
  - iOS does the same: `.unsupported` is stored as an Unsupported system row (`msgr-ios/Sources/MsgrProtocol/ContentDocument.swift:30-38, 114`).
  - The spec states it at `docs/content-schema.md:272` and tests it with the vectors `unknown-kind` and `future-version` (`:532-546`).
- **Unknown keys on a known kind are ignored** (`content-schema.md:41, 272`). This is how `linkPreview` was added to `text` without breaking older readers.
- **Server:** the envelope `type` is a closed enum in `PUT /v1/messages` (`S/messages/routes.ts:145-165`, `additionalProperties: false`, `type: enum ENVELOPE_TYPES`), and its codes are persisted (`S/messages/envelope-type.ts`). A new **inner** content kind needs no server change, because the server never decrypts. A new **envelope type**, or any new request field, is refused with a 400 until the server ships it.

What this means for compatibility:

- A shared effect sent as a new `kind` shows up as "Unsupported message" on every older Android and iOS client. That is safe, because nothing is dropped and nothing crashes, but it is visible noise.
- An ephemeral shared effect would have to follow `Typing`'s pattern (not stored), or ride as an ignorable optional key on an existing kind.
- Either option is a protocol change that needs Jon's agreement and a content-schema.md update on both clients.

## 3. Invariants for any interactive or physics feature

1. **Original data preserved.** The physics layer reads a snapshot of `ConversationUiState.messages` and never writes `MessageRow`, msgr.db, the outbox, reactions or pins.
2. **Visual destruction never deletes.** A bubble that is shattered, flung off-screen or hidden exists only in overlay state. The only message-deletion path is expiry (`C/messaging/ExpiryWorker.kt:54` → `MessageStore.deleteMessages`), and the feature must not call it or any other store method. Leaving the mode restores the normal list unchanged.
3. **No wire change for local modes.** A purely local visual mode sends nothing, changes no content kind and needs no server change, so older clients cannot tell it exists.
4. **Anything shared is a new, versioned content kind, and only by agreement.** Ship that kind in both clients before anyone sends it. Accept that older clients show "Unsupported message" (§2). Never reuse an existing kind's semantics.
5. **Privacy rules hold.** Nothing logs content. The source's convention is that `toString()` never prints a body.

## 4. Can Compose host a temporary interactive overlay scene? Yes.

- **Overlay host:** `ConversationScreen`'s root `Box` already stacks full-screen overlays after the `Column` (`MessageMenu`, `ImageViewer`, `ViewOnceViewer`). A gravity scene is one more sibling there: `state.gravity?.let { GravityOverlay(it, actions) }`. While it is shown, it covers the list and consumes input, as `MessageMenu` does.
- **Capturing bubble positions:** add `Modifier.onGloballyPositioned { coords -> report(message.id, coords.boundsInRoot()) }` to the outer `Column` in `MessageItem` (`MessageBubble.kt:~101`). Store the results in a `SnapshotStateMap<String, Rect>` owned by the screen, so only on-screen (composed) items report. That fits the purpose: only visible bubbles fall.
- **Bubble visuals in the scene:**
  - Simple option: draw a lightweight replica (rounded rect plus text) on a `Canvas` using `DrawScope.drawRoundRect` and a `TextMeasurer`.
  - Faithful option: render each visible bubble's composable inside the overlay, wrapped in `Modifier.graphicsLayer { translationX/Y; rotationZ }`, and drive those values from the simulation. This reuses `TextBubble` unchanged.
- **Physics loop:** use `LaunchedEffect(Unit) { while (isActive) withFrameNanos { now -> … } }` with a fixed-step accumulator. The step is 1/120 s, capped at a few steps per frame. The integration is semi-implicit Euler with gravity, a restitution factor on floor and wall collisions, and AABB collisions between bubbles.
  - The state is plain arrays or `mutableStateListOf` of body positions, which are read in the draw phase so a frame triggers no recomposition.
  - No library is needed. If one is ever wanted, a small JVM 2D engine could live in `:core`, but that is not needed for a first version.
- **Dragging:** `Modifier.pointerInput(Unit) { detectDragGestures(onDragStart = hitTest, onDrag = pin body to finger, onDragEnd = set velocity from VelocityTracker) }` on the overlay. Hit-testing against the body rects picks the bubble.
- **Conflicts to avoid:**
  - Long-press (`MessageLongPress.kt`) and swipe-to-reply (`SwipeToReply`) are attached to list items, so an overlay that consumes input sidesteps both.
  - Do not let the overlay's drag reach `onReply`.
  - The `LazyColumn` stays composed underneath, which keeps the scroll position on exit.

## 5. Smallest viable extension points for "local gravity mode"

The feature: bubbles fall, bounce and can be dragged. It is a local toggle only, with no protocol change, no DB schema change and no new setting persisted in v1.

| Change | Where | Why minimal |
|---|---|---|
| Toggle entry point | A menu item in `MessageMenu.kt` (for example "Gravity mode"), or a header button in `ConversationScreen.kt` `ConversationHeader` | Lab choice. The long-press menu already has an overlay and Back handling. A header button means editing a dense, tested row. |
| UI state | Add `gravity: GravityScene? = null` to `ConversationUiState`, plus `onToggleGravity()` and `onExitGravity()` with default `= Unit` on `ConversationActions` (`ConversationUiState.kt`) | Follows the existing pattern for `imageOpen` and `viewOnceOpen`. The default no-op bodies keep every existing `ConversationActions` fake compiling. |
| State owner | Local `remember` in `ConversationRoute.kt`, or a small controller like `MessageActionsController` | Session-only. Leaving the conversation clears it. |
| Position capture | One `onGloballyPositioned` modifier in `MessageItem` (`MessageBubble.kt`), reporting into a map passed down, or a `CompositionLocal` | One modifier. It has no behaviour change when gravity is off and can be gated on a `null` reporter. |
| Scene and loop | New files `A/ui/conversation/GravityOverlay.kt` (Compose: Canvas, drag, `withFrameNanos`) and a pure `C/conversation/GravityPhysics.kt` (fixed-step integrator, unit-testable on the JVM like the rest of `:core`) | Isolated and additive. |
| Overlay mount | One line in the root `Box` of `ConversationScreen` | Same slot as the existing overlays. |
| Back | `BackHandler` inside the overlay closes it, as `MessageMenu` does | Back must never close the conversation while the scene is open. |
| Persisted preference (optional, later) | A new key in `C/settings/Settings.kt`, stored in the existing `settings` table through `A/db/SettingsDao.kt` | A key-value table needs no migration. Leave it out of v1. |

Not touched by v1:

- `C/content/*`, `MessageSender`, `MessageReceiver`, `Outbox`, `EnvelopeProcessor` and `WebSocketClient`.
- msgr.db migrations.
- All server code.
- iOS.

Lab practice: keep the change on a lab branch in a lab worktree, never in Jon's `main`, and give it a lab-only applicationId (see `ios-and-future-sync.md` for the matching iOS note).

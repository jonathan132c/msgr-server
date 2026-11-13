# Generic iPhone message alerts

`PUT /v1/accounts/push` accepts `alertNotifications: true` for `platform: "apns"`.
Migration 0019 stores this device capability, defaulting existing tokens to false.
An older client registering again clears the capability. FCM and PushKit cannot opt in.

The alert rule (MSGR-1.17-SERVER): an alert is sent only for a wake caused by a
`prekey` or `ciphertext` envelope that arrived since the device's last push.
A wake caused only by `sync`, `receipt` or a non-offer `call` envelope is a
silent background wake (no alert, no sound, no `apns-collapse-id`) even while
older `prekey`/`ciphertext` mail is still pending: that mail was alerted when
it arrived, and the collapse ID keeps its banner on screen. Before this rule,
the alert followed whether ANY such mail was pending, so a Desktop draft sync
(sent after every typing pause) re-alerted the phone for a message it had
already been alerted for. The socket ACK-grace and debounce rechecks carry the
strongest kind that arrived since the last push: they alert only when a
`prekey`/`ciphertext` envelope arrived during the wait.

For an opted-in device whose wake is alertable, the push worker also checks the
durable mailbox for unexpired `ciphertext` or `prekey` envelopes, so mail that
was already drained never alerts. It sends a priority-10 APNs `alert` with only
the fixed title `msgr`, body `New message`, sound, content-available bit,
`mutable-content: 1` and `msgr.remote-alert: true`. No sender, identifier,
ciphertext, message text or key is included. `mutable-content` (MSGR-1.16-SERVER)
makes iOS hand the alert to the app's Notification Service Extension, which may
replace the generic body with text it decrypts on the device; a device without
the extension (or an older app build) shows the same generic `msgr` /
`New message` alert as before. The silent wake, VoIP and FCM payloads are
unchanged. A per-device collapse ID coalesces offline alerts; APNs may retain
one for at most 24 hours. Control-only mail remains a silent background wake.
A typing indicator (MSGR-5.16-SERVER) sends no push at all: it is still stored
and drained to a live socket, but it never wakes an offline device, never arms
the socket ACK-grace recheck, and a typing-only backlog does not count as
pending. Otherwise typing would alert for older queued mail before any new
message was sent.

A `story` envelope (MSGR-23.1-SERVER, persisted code 7) is never alert-worthy:
its wake is the background kind (APNs `content-available` only, FCM data-only),
even while older `prekey`/`ciphertext` mail is pending, so posting a story never
rings anyone's phone. Unlike typing it does wake an offline device and counts as
pending for the ACK-grace and debounce rechecks, but never for the alert check.
A story row expires 24 hours (`STORY_TTL_HOURS`) after it is stored instead of
the 30 days every other type keeps; the expiry sweep then deletes it and
`GET /v1/messages` and the WebSocket drain stop serving it, acked or not. The
wire contract (type, code, wake kind, retention) is recorded in
`contracts/msgr-23-1-server.yaml` for MSGR-23.2-ANDROID, MSGR-23.3-IOS and
MSGR-23.4-DESKTOP.

The existing two-second socket ACK grace and trailing debounce recheck apply.
A half-open socket therefore cannot suppress an alert indefinitely. A push does
not acknowledge or delete mail. Apple accepting a push is not proof that a phone
displayed it.

Deploy this server before distributing the matching iOS build. Existing clients
retain silent wakes. The upgraded app registers its capability, suppresses the
local duplicate during an alert-triggered drain, and opens Chats when a generic
alert is tapped. Its protected keys stay unchanged; lock-screen alerts are generic.

Tests cover real PostgreSQL migrations, authenticated capability registration,
HTTP message enqueue, APNs headers/payload, legacy downgrade, silent control
traffic, and a real unacknowledged WebSocket. Release acceptance also requires
an attended TestFlight check with the receiving phone locked and backgrounded.

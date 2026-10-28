# Generic iPhone message alerts

`PUT /v1/accounts/push` accepts `alertNotifications: true` for `platform: "apns"`.
Migration 0019 stores this device capability, defaulting existing tokens to false.
An older client registering again clears the capability. FCM and PushKit cannot opt in.

For opted-in devices, the push worker checks the durable mailbox for unexpired
`ciphertext` or `prekey` envelopes. It sends a priority-10 APNs `alert` with only
the fixed title `msgr`, body `New message`, sound, content-available bit and
`msgr.remote-alert: true`. No sender, identifier, ciphertext, message text or key
is included. A per-device collapse ID coalesces offline alerts; APNs may retain
one for at most 24 hours. Control-only mail remains a silent background wake.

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

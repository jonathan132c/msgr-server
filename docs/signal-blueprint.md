# Signal Blueprint: Features, Algorithms, and Protocol Guide

Oct 7, 2026 · @Someone

## How to read this doc

Signal is three layers, and only the first has formal specifications.

| Layer | Where it is defined | Confidence in this doc |
| --- | --- | --- |
| Core cryptography (handshake, ratchets, sessions) | Six published specs on signal.org/docs | High. Written from the specs. |
| Everything else cryptographic (groups, sealed sender, calls, backups, usernames) | Signal's open source code, blog posts, and a few academic papers | Medium. Written from memory of the code. Verify before building. |
| User interface and product behavior | The apps themselves and Signal's help center | Medium to high. Checked against the help center and release notes in October 2026. |

Nothing here is copied from the specs. The protocol guide is a rewrite in build order, with pseudocode.

## User-facing features

Signal's interface has three main tabs (Chats, Calls, Stories) plus Settings. The tables below list every feature a clone would need, grouped by area. Platform differences are noted where they exist.

### Onboarding and account

| Feature | What the user sees and does |
| --- | --- |
| Registration | Enter phone number, pass a CAPTCHA if challenged, confirm an SMS or voice code |
| Profile | First and last name, photo or generated avatar, About text with emoji |
| PIN | Create a numeric or alphanumeric PIN, periodic PIN reminders, change or disable |
| Registration Lock | Require the PIN to re-register the number |
| Username | Optional handle with a numeric suffix, shareable link and QR code, resettable |
| Phone number privacy | Choose who can see the number and who can find the account by number |
| Change number | Move the account to a new phone number, keeping chats and groups |
| Contact discovery | Match address book contacts who use Signal, invite others |
| Linked devices | Link desktop (Windows, macOS, Linux) or iPad by scanning a QR code, optionally sync message history, rename or unlink devices |
| Device transfer | Direct phone to phone migration (Android to Android, iOS to iOS) |
| Secure Backups | Encrypted cloud backup with a recovery key, free tier and paid media tier |
| Local backups | Android on-device backup files, Signal Desktop backups |
| Donations | One-time and monthly donations, profile badges, gift badges |
| Signal Official Chat | Built-in chat for release notes and announcements from Signal |
| Delete account | Erase the account and its server data |

### Chat list

| Feature | What the user sees and does |
| --- | --- |
| Chat rows | Avatar, name, last message preview, timestamp, unread count, delivery status |
| Organize | Pin, archive, mute (timed or always), mark unread, delete |
| Keep muted chats archived | Muted chats stay in the archive when new messages arrive |
| Unread filter | Show only chats with unread messages |
| Chat folders | Custom folders by chat type or hand-picked chats |
| Search | Search chats, contacts, and message text |
| Note to Self | A private chat with yourself, synced across linked devices |
| Message requests | Accept, delete, block, or report a first message from a non-contact |
| Compose | New chat, new group, find by username or phone number |

### Messaging

| Feature | What the user sees and does |
| --- | --- |
| Text | Send text, long messages collapse behind Read more, drafts are saved |
| Status | Sending, sent, delivered, and read indicators; per-recipient message details |
| Read receipts and typing indicators | Both optional, both reciprocal |
| Reply | Quote a specific message; tap the quote to jump to the original |
| Forward | Forward one or more messages to several chats |
| Edit | Edit a sent message within a time window, with visible edit history |
| Delete | Delete for me, or delete for everyone within a time window |
| Reactions | Emoji reactions with a customizable quick tray |
| Text formatting | Bold, italic, strikethrough, monospace, spoiler |
| Mentions | @mention members in group chats |
| Link previews | Preview card generated on the sender's side, optional |
| Disappearing messages | Per-chat timer, default timer for new chats, custom durations |
| View-once media | Photo or video that can be opened a single time |
| Voice messages | Hold to record, lock for hands-free, variable playback speed |
| Attachments | Photos, videos, GIF search, files, contacts, location |
| Media editor | Crop, rotate, draw, add text and stickers, blur faces, choose sent quality |
| Stickers | Built-in and installable packs, pack creation on Desktop |
| Polls | Create a poll in a chat and vote |
| Pinned messages | Pin messages to the top of a chat |
| Scheduled messages | Send later (Android) |
| In-chat search and media gallery | Search within a chat; browse all media, files, audio, and links |
| Appearance | Chat colors, wallpapers, light and dark themes, per chat or global |
| Contact details | Nicknames and private notes for contacts |
| Safety numbers | View and compare by number or QR, mark verified, notice when a number changes |
| Block and report | Block a contact or group, report spam |
| Payments (optional, region limited) | Send and receive MobileCoin in a chat |

### Groups

| Feature | What the user sees and does |
| --- | --- |
| Create and edit | Name, avatar, description, up to about 1,000 members |
| Admins | Promote and demote admins, remove members |
| Permissions | Admin-set rules for who can edit info, add members, and send messages (announcement-only groups) |
| Invite links | Shareable link and QR code, optional admin approval of join requests, reset link |
| Invitations | Pending invites list, accept or decline, leave group |
| Member labels | Short labels shown next to members inside a group |
| Activity timeline | In-chat notices for joins, leaves, renames, and setting changes |
| Group timer | Disappearing message timer shared by the group |

### Calls

| Feature | What the user sees and does |
| --- | --- |
| 1:1 calls | Voice and video, ring and missed-call notifications |
| Group calls | Start from a group chat, optional ringing, up to 75 participants |
| Call links | Create a named link anyone on Signal can join, optional admin approval, remove or block participants |
| Calls tab | Call history, start new calls, manage links |
| In-call controls | Mute, camera on and off, flip camera, audio output selection, raise hand, emoji reactions |
| Views | Grid, sidebar, and speaker views on Desktop; picture-in-picture on mobile |
| Screen sharing | Desktop, and Android as of 2026 |
| Network options | Always relay calls to hide the IP address, low data mode |
| Call quality survey | Optional feedback prompt after a call |

### Stories

| Feature | What the user sees and does |
| --- | --- |
| Post | Image, video, or text stories that expire after 24 hours |
| Audience | My Story (all connections, all except, or only selected people), custom stories, group stories |
| Engagement | Viewer list, replies, reactions, optional view receipts |
| Opt out | Turn stories off entirely |

### Privacy, security, and app settings

| Feature | What the user sees and does |
| --- | --- |
| Screen lock | Require device biometrics or passcode to open the app |
| Screen security | Block screenshots and hide content in the app switcher |
| Incognito keyboard | Ask the keyboard not to learn from typing (Android) |
| Sealed sender options | Status indicator and allow-from-anyone toggle |
| Censorship circumvention | Built-in circumvention mode and custom proxy support |
| Phishing warnings | In-app confirmations and education about impersonation and scams |
| Blocked list | Review and manage blocked contacts and groups |
| Notifications | Per-chat sounds, mention alerts, choose whether previews show name and message |
| App icon | Choose an alternate icon and name on the home screen |
| Data and storage | Auto-download rules by network, storage review, message history limits, data usage for calls |
| Language and text | App language, message font size |

About 30 of these were confirmed against Signal's help center article list in October 2026. The rest come from general knowledge of the apps and may differ slightly by platform or version.

## Algorithm map

Each security-relevant feature maps to a small set of named algorithms. Rows marked with an asterisk come from memory of Signal's source code and blog posts, not from a formal spec.

| Feature | Algorithms |
| --- | --- |
| Identity keys and signatures | Curve25519, XEdDSA (Ed25519-compatible), SHA-512 |
| Session setup | PQXDH: X25519 + Kyber-1024 (ML-KEM), HKDF-SHA256 |
| 1:1 message encryption | Triple Ratchet: Double Ratchet + SPQR (ML-KEM Braid); AES-256-CBC, HMAC-SHA256 |
| Multi-device and session management | Sesame |
| Group message encryption | Sender Keys: HMAC-SHA256 chain ratchet, AES-256-CBC, XEdDSA signatures, distributed over pairwise sessions |
| Group membership and state\* | zkgroup: keyed-verification anonymous credentials (algebraic MACs), Ristretto255, Schnorr-style zero-knowledge proofs, AES-256-GCM-SIV for group attributes |
| Sealed sender\* | Sender certificates (XEdDSA), ephemeral X25519, HKDF, AES-256-CTR + HMAC-SHA256 (v1), AES-256-GCM-SIV (multi-recipient v2) |
| Profiles\* | 32-byte profile key, AES-256-GCM, zkgroup profile key credentials |
| Attachments | AES-256-CBC, HMAC-SHA256, SHA-256 digest, length padding |
| Safety numbers | Iterated SHA-512 fingerprint, shown as 60 digits or a QR code |
| Device linking\* | X25519, HKDF, AES-256-CBC + HMAC-SHA256 provisioning envelope |
| 1:1 calls\* | RingRTC over WebRTC, X25519 key agreement through the message channel, SRTP with AES-GCM |
| Group calls and call links\* | SFU relay, per-sender frame encryption (AES-256-CTR + HMAC-SHA256), key rotation on membership change, zkgroup credentials for call links |
| PIN and account recovery\* | Argon2 PIN stretching, Secure Value Recovery in SGX enclaves, remote attestation |
| Contact discovery\* | SGX enclave, Path ORAM, remote attestation, Noise protocol channel |
| Usernames\* | Ristretto255 username hash, zero-knowledge proof of the hash, encrypted username links |
| Key transparency\* | Merkle log tree + prefix tree, VRF, SHA-256 |
| Cloud backups\* | Backup key derived from the Account Entropy Pool via HKDF, AES-256-CBC + HMAC-SHA256, zkgroup credentials for anonymous authentication |
| Local storage | SQLCipher (AES-256) |
| Transport | TLS, WebSockets, protobuf framing |
| Payments (optional)\* | MobileCoin: CryptoNote-style ring signatures, RingCT, Ristretto255 |

Features that need no cryptography of their own, because they travel inside the encrypted message payload: disappearing messages, reactions, replies, edits, deletes, polls, pinned messages, mentions, text formatting, stickers, stories, typing indicators, and read receipts.

## Protocol build guide

The six published specs fit together as a pipeline: sign prekeys with XEdDSA, agree on a secret with PQXDH, encrypt messages with the Triple Ratchet, and manage sessions across devices with Sesame.

### Primitives

- Curve: X25519 for Diffie-Hellman (X448 is also permitted by the specs)
- Hash and KDF: SHA-256 or SHA-512, HKDF, HMAC
- AEAD: any authenticated encryption; Signal uses AES-256-CBC with HMAC-SHA256
- Post-quantum KEM: Kyber-1024 / ML-KEM for the handshake, ML-KEM for the ongoing ratchet

### 1. XEdDSA: signing with a DH key

One X25519 identity key serves for both key agreement and signatures.

```
calculate_key_pair(k):            # k = Montgomery private key
    E = k * B                     # B = Edwards base point
    A = E with sign bit forced to 0
    a = (E.sign == 1) ? (-k mod q) : (k mod q)
    return A, a

sign(k, M, Z):                    # Z = 64 fresh random bytes
    A, a = calculate_key_pair(k)
    r = hash1(a || M || Z) mod q  # hash1 = hash with a 0xFE, 0xFF... 32-byte prefix
    R = r * B
    h = hash(R || A || M) mod q
    s = (r + h*a) mod q
    return R || s                 # 64 bytes

verify(u, M, R||s):               # u = Montgomery public key
    reject if u >= p, or R.y or s out of range
    A = Edwards point with y = (u-1)/(u+1), sign bit 0
    h = hash(R || A || M) mod q
    accept iff  s*B - h*A == R
```

The hash is SHA-512 for the 25519 variant. VXEdDSA extends this into a verifiable random function; messaging does not depend on it.

### 2. Handshake: X3DH, then PQXDH

Bob publishes a prekey bundle to the server:

- Identity key IK\_B (long-term)
- Signed prekey SPK\_B with a signature by IK\_B, rotated periodically
- A batch of one-time prekeys OPK\_B, each handed out once and then deleted
- PQXDH adds a signed last-resort KEM prekey and a batch of signed one-time KEM prekeys (PQPK\_B)

Alice starts a session:

```
verify signatures on SPK_B and PQPK_B; abort on failure
EK_A = fresh ephemeral X25519 key pair

DH1 = DH(IK_A, SPK_B)     # authenticates Alice
DH2 = DH(EK_A, IK_B)      # authenticates Bob
DH3 = DH(EK_A, SPK_B)     # forward secrecy
DH4 = DH(EK_A, OPK_B)     # only if a one-time prekey was supplied

X3DH:   SK = KDF(DH1 || DH2 || DH3 || DH4)

PQXDH:  (CT, SS) = KEM-Encaps(PQPK_B)
        SK = KDF(DH1 || DH2 || DH3 || DH4 || SS)

KDF(KM) = HKDF(salt = zeros[hash_len],
               ikm  = F || KM,          # F = 32 bytes of 0xFF for X25519
               info = protocol-specific string)

AD = Encode(IK_A) || Encode(IK_B)
delete EK_A private key and all DH outputs
```

The initial message carries IK\_A, EK\_A, identifiers for the prekeys used, the KEM ciphertext CT, and a first ciphertext encrypted under a key derived from SK with AD as associated data.

Bob loads the matching private keys, repeats the DH calculations, decapsulates CT, derives the same SK, and deletes the one-time prekey privates. If the first ciphertext fails to decrypt, he aborts and discards SK.

Implementation notes:

- Without a one-time prekey, the initial message can be replayed. The ratchet must mix in fresh DH immediately.
- Users need a way to compare identity keys out of band (safety numbers), or the server can impersonate anyone.
- PQXDH protects against record-now, decrypt-later attacks. Authentication still relies on classical curves.
- Bind the KEM public key into the session (for example in AD) to block re-encapsulation attacks.
- Current libsignal requires PQXDH for all new sessions. Treat X3DH as background.

### 3. Double Ratchet: a new key for every message

State per session:

```
DHs        our current ratchet key pair
DHr        their current ratchet public key
RK         32-byte root key
CKs, CKr   sending and receiving chain keys
Ns, Nr     message counters in the current chains
PN         length of the previous sending chain
MKSKIPPED  map (ratchet_pub, n) -> message key, for out-of-order messages
```

Key derivation:

```
KDF_RK(rk, dh_out) -> (rk', ck)   HKDF, salt = rk, ikm = dh_out, app-specific info
KDF_CK(ck) -> (ck', mk)           mk  = HMAC(ck, 0x01)
                                  ck' = HMAC(ck, 0x02)
```

Initialization from the handshake secret SK:

```
Alice (initiator):                      Bob (responder):
  DHs = GENERATE_DH()                     DHs = his signed prekey pair
  DHr = Bob's SPK_B                       DHr = none
  RK, CKs = KDF_RK(SK, DH(DHs, DHr))      RK  = SK
  CKr = none                              CKs = CKr = none
  Ns = Nr = PN = 0                        Ns = Nr = PN = 0
```

Send:

```
CKs, mk = KDF_CK(CKs)
header  = (DHs.public, PN, Ns)
Ns += 1
return header, AEAD_Encrypt(mk, plaintext, AD || header)
```

Receive:

```
if (header.dh, header.n) in MKSKIPPED: use that key, delete it, done

if header.dh != DHr:                      # peer rotated: DH ratchet step
    skip_keys(until = header.pn)          # stash remaining keys of the old chain
    PN = Ns;  Ns = 0;  Nr = 0
    DHr = header.dh
    RK, CKr = KDF_RK(RK, DH(DHs, DHr))
    DHs = GENERATE_DH()
    RK, CKs = KDF_RK(RK, DH(DHs, DHr))

skip_keys(until = header.n)               # stash keys for messages not yet seen
CKr, mk = KDF_CK(CKr)
Nr += 1
return AEAD_Decrypt(mk, ciphertext, AD || header)

skip_keys(until):
    error if until - Nr > MAX_SKIP
    while Nr < until:
        CKr, mk = KDF_CK(CKr); MKSKIPPED[(DHr, Nr)] = mk; Nr += 1
```

Rules: work on a copy of the state and commit only if decryption succeeds, cap MAX\_SKIP, and expire stored skipped keys. The recommended message encryption is to expand the message key with HKDF into an encryption key, a MAC key, and an IV, encrypt with AES-256-CBC (PKCS#7 padding), then HMAC over the associated data plus ciphertext. An optional variant also encrypts headers.

### 4. Sesame: many devices, asynchronous delivery

Each device stores:

```
UserRecord[UserID]
  -> DeviceRecord[DeviceID]
       identity public key
       active session (0 or 1)
       ordered list of inactive sessions
       stale flag + timestamp
```

Sending to a user:

1. For every non-stale device of the recipient, and for your own other devices, encrypt the plaintext with that device's active session.
2. Submit all ciphertexts to the server together with the device list you used.
3. If the server's device list differs, it rejects and returns the current list. Mark removed devices stale, fetch prekey bundles and start sessions for new ones, then retry.

Receiving:

1. If the message starts a session you do not have, run the handshake, create the session, and make it active. The old active session moves to the front of the inactive list.
2. Otherwise try the sessions for that sender device. If an inactive session decrypts the message, promote it to active.
3. If nothing decrypts, discard all state changes.

Housekeeping: when a device's identity key changes, mark the old record stale and start a new one. Delete stale records after a maximum latency window. Cap the number of inactive sessions. Never delete a session only because a newer one appeared, since delayed messages may still need it. The promote-on-receive rule is what makes both sides converge on one session when two devices initiate at the same time.

### 5. ML-KEM Braid and the Triple Ratchet

This part gives the design and message flow, not the per-state transition tables. Implement the state machine from the published spec itself.

The problem: KEM keys and ciphertexts are far larger than DH keys, so they are sent in pieces and a new secret cannot come out of every round trip. The protocol is therefore a sparse continuous key agreement that emits secrets tagged with strictly ordered epoch numbers.

```
Send(state)         -> (msg, sending_epoch, output_key or null)
Receive(state, msg) -> (receiving_epoch, output_key or null)
```

Both sides must derive identical keys for the same epoch, emit at most one key per epoch, and agree on the epoch attached to each message.

The incremental KEM trick: the ciphertext splits into ct1 and a small reconciliation part ct2, and ct1 can be produced before the full encapsulation key arrives.

```
KeyGen()                                   -> dk, ek_header, ek_vector
Encaps1(ek_header)                         -> encaps_secret, ct1, shared_secret
Encaps2(encaps_secret, ek_header, ek_vector) -> ct2
Decaps(dk, ct1, ct2)                       -> shared_secret
```

For ML-KEM, the header is the 32-byte seed plus the SHA3-256 hash of seed and vector.

One epoch:

1. A generates a key pair and streams the header to B in chunks.
2. B rebuilds the header, runs Encaps1, keeps the secret, and streams ct1 back.
3. On the first ct1 chunk, A switches from header chunks to ek\_vector chunks. Both directions now flow in parallel.
4. A acknowledges once ct1 is complete.
5. With the full ek\_vector and that acknowledgment, B runs Encaps2 and streams ct2.
6. A receives all of ct2 and decapsulates. Both now hold the epoch secret.
7. Roles swap for the next epoch.

Chunks are erasure-code codewords, so any sufficient subset rebuilds the payload despite loss or reordering. They ride along on ordinary messages. An optional internal ratcheted authenticator covers the exchanged values.

Triple Ratchet: run this ratchet beside the Double Ratchet. For each message, combine the Double Ratchet message key with the current post-quantum epoch key through a KDF and encrypt with the result. An attacker must break both.

### Signal's concrete choices

From memory of libsignal, not from the specs. Verify against the source.

- Public keys are serialized as a 0x05 type byte plus 32 bytes
- HKDF-SHA256 throughout, with info strings WhisperText (handshake), WhisperRatchet (root), and WhisperMessageKeys (message keys)
- Message body: AES-256-CBC, HMAC-SHA256 truncated to 8 bytes, MAC computed over both identity keys, a version byte, and the serialized protobuf
- Kyber-1024 for PQXDH prekeys
- Hard limits on stored skipped keys, forward jumps, and archived sessions per device

Measured, not recalled (MSGR-1.10, @signalapp/libsignal-client 0.105.0; src/keys/native-serialization.test.ts): a Curve25519 public key serializes as `0x05` + 32 bytes (33), a Kyber-1024 public key as `0x08` + 1568 bytes (1569), and an XEdDSA signature is 64 bytes. msgr's PUT /v1/keys sends Curve25519 keys serialized and Kyber keys raw (1568 bytes, type byte stripped), and every signature covers the serialized key.

## Server and infrastructure

A working clone needs roughly nine backend services, none of which has a formal spec. Component names below are Signal's open source repositories, recalled from memory.

| Component | Job | Signal's implementation |
| --- | --- | --- |
| Account and message service | Registration, prekey storage and distribution, message queues, profiles, device lists, rate limits | Signal-Server (Java) |
| Push delivery | Wake clients through APNs and FCM, with a WebSocket fallback | Part of Signal-Server |
| Attachment storage | Encrypted blob upload and download through a CDN, resumable uploads | Object storage plus a TUS upload server |
| Group state storage | Encrypted group records, membership checks with anonymous credentials | storage-service |
| Contact discovery | Private matching of phone numbers to accounts inside an enclave | ContactDiscoveryService-Icelake |
| Secure value recovery | PIN-protected storage of the account master key inside an enclave | SecureValueRecovery2 |
| Calling | TURN relays for 1:1 calls, SFU for group calls and call links | ringrtc (client), Signal-Calling-Service (SFU) |
| Key transparency | Append-only log of identity key bindings that clients can audit | Key transparency server and libsignal client code |
| Backup storage | Encrypted backup and media archive with anonymous authentication | Part of Signal-Server and the CDN |

Clients: Signal-Android (Kotlin and Java), Signal-iOS (Swift), Signal-Desktop (Electron and TypeScript). All three share libsignal (Rust) for cryptography.

## Licensing, cautions, and build order

Building from the written specs is unencumbered, but copying or linking Signal's code is not.

- **License:** Signal's libraries, apps, and server are AGPL-3.0. Using libsignal puts the combined work under AGPL, including a network-service obligation to publish source.
- **Trademark:** "Signal" and its logos are trademarks of Signal Technology Foundation. A clone needs its own name and branding.
- **No federation:** a clone cannot talk to Signal's servers or users. Signal does not support third-party clients on its network.
- **Crypto risk:** independent reimplementations of these protocols are easy to get subtly wrong. Reusing libsignal and accepting AGPL is far safer than rewriting the cryptography.
- **Enclave services:** contact discovery and PIN recovery depend on SGX hardware and attestation. Many clones skip them or substitute simpler designs with weaker privacy.

Suggested build order:

1. Account service: registration, device list, prekey upload and fetch, message queue over WebSocket.
2. 1:1 messaging: XEdDSA, PQXDH, Double Ratchet, then Sesame for multi-device.
3. Client shell: chat list, conversation view, delivery states, local encrypted database.
4. Attachments and media, then link previews, reactions, replies, edits, deletes, disappearing timers.
5. Groups: sender keys first, then encrypted group state and permissions.
6. Sealed sender, profiles, safety numbers.
7. Calls: 1:1 through WebRTC, then group calls with an SFU, then call links.
8. Stories, polls, pinned messages, chat folders, and the remaining interface features.
9. Backups, device transfer, usernames, and phone number privacy.
10. Post-quantum ratchet (ML-KEM Braid), key transparency, and enclave services.

## Sources

- [Signal technical documentation](https://signal.org/docs/): the six published specifications
- [The PQXDH Key Agreement Protocol](https://signal.org/docs/specifications/pqxdh/)
- [The ML-KEM Braid Protocol](https://signal.org/docs/specifications/mlkembraid/)
- [Signal Messenger Features, Signal Support](https://support.signal.org/hc/en-us/sections/360001602792-Signal-Messenger-Features): feature list
- [Improving Private Signal Calls: Call Links and More](https://signal.org/blog/call-links/): call features and the 75-person limit
- [Signal Android release notes on Releasebot](https://releasebot.io/updates/signal/signal-android): screen sharing and phishing warnings in 2026
- [Diving into Signal's New Post-Quantum Protocol, PQShield](https://pqshield.com/?p=9081): SPQR and the Triple Ratchet

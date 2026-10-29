# Contact discovery (MSGR-2.3-SERVER)

msgr's contact discovery is **hashed lookup, not private contact discovery**.
This page states what it protects, what it does not, and what a stronger
design would take. Nothing here should be read as a stronger guarantee than
the code gives.

## What the server does

| Route (device auth) | Body / response |
| --- | --- |
| `PUT /v1/accounts/discoverability` | `{byNumber: boolean}` → 204. Persists `accounts.discoverable_by_number` (default `true` since migration 0001). |
| `GET /v1/discovery/pepper` | → `{pepper}`: base64 of the UTF-8 bytes of `NUMBER_HASH_PEPPER`, served with `cache-control: no-store`. |
| `POST /v1/discovery/numbers` | `{hashes: [numberHash, ...]}` (1 to 1,000) → `{matches: [{numberHash, aci}]}` |

These request and response shapes are published as the server-owned contracts
`msgr-server-discoverability-request-v1`, `msgr-server-discovery-pepper-response-v1`,
`msgr-server-discovery-numbers-request-v1` and `msgr-server-discovery-numbers-response-v1`
in `contracts/msgr-1-13-server.yaml` (MSGR-1.13-SERVER), pinned to these route schemas
by `src/discovery/discovery-contract.test.ts`.

A `numberHash` is standard padded base64 (the wire contract's encoding for
binary values) of HMAC-SHA256 over the E.164 string, keyed by the pepper —
the same value stored in `accounts.number_hash` (`src/crypto/number-hash.ts`).
A client fetches the pepper, normalises each address-book number to E.164,
hashes it locally, and uploads only hashes, in batches of at most 1,000
(1,001 is a `400 VALIDATION_FAILED`).

The response holds only accounts whose `discoverable_by_number` is true; an
opted-out account is filtered out in the SQL itself
(`src/discovery/discovery-store.ts`), so it is indistinguishable from an
unregistered number.

## What the server does not keep

- **No query is stored.** The lookup is one read-only `SELECT`; no table row
  is inserted, updated or deleted on behalf of a discovery request (the only
  write on the path is device auth's usual, throttled `devices.last_seen_at`
  touch, shared by every authenticated route and out of this ticket's scope).
  `src/discovery/routes.test.ts` proves it by snapshotting every row of every
  table with its `xmin` before and after: with the device just seen (so the
  throttled touch is a no-op) nothing changes at all, not even a same-value
  `UPDATE`; with a stale device, the only change is the caller's own
  `devices.last_seen_at`. That suite needs `MSGR_TEST_DATABASE_URL`; without
  it, it is SKIPPED and named on stderr, so a green `npm test` without the
  variable does not prove this.
- **No query is logged.** The handler logs `{requested, matched}` counts
  only. `pepper`, `hashes` and `numberHash` are also in the logger's
  `REDACTED_FIELDS`, so a future careless log line is censored too.
- The rate limiters below keep, in process memory only, per-account request
  timestamps and a per-day hash count — never the hashes.

## Rate limits

Per calling **account** (not device, so linking devices does not multiply the
budget), on top of the generic `RATE_LIMIT_PER_MIN`:

- `DISCOVERY_LOOKUPS_PER_MIN` (default 2): requests per **sliding** 60
  seconds — the third request anywhere inside a minute is `429`, with
  `retryAfter` (body) and `retry-after` (header) in seconds.
- `DISCOVERY_HASHES_PER_DAY` (default 20,000): hashes per **UTC day**. A batch
  that would overrun it is refused whole (`429`, `retryAfter` to the next
  00:00 UTC) and spends nothing, so a smaller batch can still fit.

A request refused by validation (`400`) spends neither budget. Both limiters
are per process: they reset on restart and are not shared across replicas,
the same caveat as the generic token buckets. At the defaults an account can
test at most 20,000 numbers a day.

## The privacy ceiling, plainly

1. **The pepper is not a secret from users.** Any registered device can fetch
   it. With it, anyone can hash every possible E.164 number (the space is
   small: about 10^10 per country code is hours of work on a laptop) and
   reverse every `number_hash` — so a leaked `accounts` table is protected
   only against an attacker who never registered a device. The pepper still
   keeps logs, error messages, `configDigest` and unauthenticated callers away
   from it, and rotating it orphans every stored hash, so treat it as
   sensitive, not secret.
2. **The server sees each query.** While answering, the relay learns which
   account asked about which hashes (and so, by enumeration, which numbers)
   and which of them matched. It chooses not to store or log that; a
   compromised or malicious server could.
3. **Rate limits slow enumeration; they do not stop it.** 20,000 numbers a day
   per account is a bound on one account, not on an attacker who registers
   many.
4. **The opt-out is the user's real control.** `byNumber: false` removes the
   account from every discovery answer immediately.

Because the pepper became servable, it no longer keys anything else: the
registration destination seal (`src/crypto/destination-seal.ts`) now derives
its key from a separate secret, `MSGR_DESTINATION_SEAL_SECRET`, and boot fails
if the two are equal. Registration sessions sealed under the old
pepper-derived key cannot be opened after that deploy; they live at most 15
minutes, so an affected client simply starts a new session.

## The stronger design (future spike)

Signal's contact discovery (docs/signal-blueprint.md, "Contact discovery":
SGX enclave, Path ORAM, remote attestation, a Noise channel —
ContactDiscoveryService-Icelake) runs the match inside an attested enclave,
so the operator cannot see the queried numbers and the access pattern leaks
nothing. The blueprint notes clones often substitute "simpler designs with
weaker privacy" — this is one. The spike is MSGR-10.3-XREPO: evaluate an
enclave-based or PIR-based private contact discovery service, with the server
and client changes and a cost estimate. Until it lands, this page's ceiling
is the one msgr ships.

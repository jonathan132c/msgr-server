-- Blocks (MSGR-2.5-SERVER): one row per (blocker, blocked) pair, written by
-- PUT /v1/accounts/blocks/{aci}, removed by DELETE, listed by GET for device
-- sync. PUT /v1/messages/{aci} probes it to drop a blocked sender's batch
-- (answering 200 exactly as if it were stored), so blocking is silence at the
-- relay and never wakes the blocker's phone.
-- blocked_aci deliberately has NO foreign key: a user may block any
-- well-formed aci (the route must not become an account-existence oracle),
-- as messages.source_aci already works. The blocker side cascades with the
-- account; rows NAMING a deleted account are removed explicitly by
-- AccountStore.deleteAccount, inside its transaction.
CREATE TABLE blocks (
  blocker_aci uuid NOT NULL REFERENCES accounts (aci) ON DELETE CASCADE,
  blocked_aci uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (blocker_aci, blocked_aci),
  CONSTRAINT blocks_not_self CHECK (blocker_aci <> blocked_aci)
);

-- The primary key serves every per-blocker read (GET list, the storeBatch
-- probe); this one serves deleteAccount's reverse delete by blocked_aci, which
-- would otherwise scan the whole table.
CREATE INDEX blocks_blocked_aci ON blocks (blocked_aci);

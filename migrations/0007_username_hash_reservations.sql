-- Usernames (MSGR-2.1-SERVER). accounts.username ("nickname.NN") already exists
-- from 0001; this adds username_hash = SHA-256 of that canonical form, the only
-- key GET /v1/accounts/username/{usernameHash} looks up by, so a looked-up name
-- never reaches the server. The CHECKs keep the pair in step (a name without
-- its hash could never be found; a hash without a name could never be freed)
-- and pin the hash to one 32-byte digest.
ALTER TABLE accounts
  ADD COLUMN username_hash bytea UNIQUE,
  ADD CONSTRAINT accounts_username_pair CHECK ((username IS NULL) = (username_hash IS NULL)),
  ADD CONSTRAINT accounts_username_hash_len CHECK (username_hash IS NULL OR octet_length(username_hash) = 32);

-- A 5-minute hold on one nickname.NN for one account, made by
-- PUT /v1/accounts/username/reserve and spent by .../confirm. The reservation
-- token is stored ONLY as its SHA-256 (token_hash), so a leaked table cannot
-- confirm anyone's reservation. UNIQUE (aci): a new reserve replaces the
-- account's previous one. UNIQUE (nickname, discriminator): the backstop under
-- the per-nickname advisory lock that serializes discriminator picks.
-- Expired rows are deleted opportunistically by the next reserve of the same
-- nickname (or account); expires_at is compared on the database clock.
CREATE TABLE username_reservations (
  aci uuid NOT NULL UNIQUE REFERENCES accounts (aci) ON DELETE CASCADE,
  nickname text NOT NULL,
  discriminator smallint NOT NULL CHECK (discriminator BETWEEN 1 AND 99),
  token_hash bytea NOT NULL UNIQUE,
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  UNIQUE (nickname, discriminator)
);

CREATE INDEX username_reservations_expires_at ON username_reservations (expires_at);

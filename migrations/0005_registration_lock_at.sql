-- Registration lock age (MSGR-1.4). A lock blocks re-registration of its number
-- for REGISTRATION_LOCK_DAYS (7) after it was set; the expiry is computed
-- against the database clock from this column. The CHECK keeps the pair in
-- step: a lock hash without its timestamp could never expire, and a timestamp
-- without a hash would be a lock nobody can open.
ALTER TABLE accounts
  ADD COLUMN registration_lock_at timestamptz,
  ADD CONSTRAINT accounts_registration_lock_pair
    CHECK ((registration_lock_hash IS NULL) = (registration_lock_at IS NULL));

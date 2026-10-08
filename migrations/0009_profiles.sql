-- Encrypted profiles (MSGR-2.2-SERVER). One row per account holding the
-- display name and about text ONLY as ciphertext under the account's profile
-- key, which the server never receives: there is no plaintext name column, and
-- src/db/schema.test.ts fails a migration that declares one. avatar_key names
-- the (already client-encrypted) avatar object in the object store; the row is
-- the only reference to it, so replacing or clearing the key deletes the old
-- object, and account deletion (AccountStore.deleteAccount) reads it before
-- the accounts row cascades this one away.
CREATE TABLE profiles (
  aci uuid PRIMARY KEY REFERENCES accounts (aci) ON DELETE CASCADE,
  name_ciphertext bytea NOT NULL CHECK (octet_length(name_ciphertext) BETWEEN 1 AND 4096),
  about_ciphertext bytea NOT NULL CHECK (octet_length(about_ciphertext) BETWEEN 1 AND 4096),
  avatar_key text CHECK (length(avatar_key) BETWEEN 1 AND 512),
  updated_at timestamptz NOT NULL DEFAULT now()
);

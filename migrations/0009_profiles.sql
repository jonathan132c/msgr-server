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

-- Every avatar key POST /v1/profile/avatar/upload-url has issued and no
-- profile has claimed yet. An upload lands in the object store before the
-- profile write that references it, so without this row a key the client
-- never wrote (a crash between upload and PUT /v1/profile, a second upload,
-- account deletion first) would be an object nothing points at, kept forever.
-- PUT /v1/profile accepts only a key it can claim (delete) from here;
-- upload-url sweeps rows past the claim window and deletes their objects; and
-- account deletion reads the account's rows (and deletes their objects)
-- before the accounts row cascades them away.
CREATE TABLE avatar_uploads (
  avatar_key text PRIMARY KEY CHECK (length(avatar_key) BETWEEN 1 AND 512),
  aci uuid NOT NULL REFERENCES accounts (aci) ON DELETE CASCADE,
  issued_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX avatar_uploads_aci ON avatar_uploads (aci);
CREATE INDEX avatar_uploads_issued_at ON avatar_uploads (issued_at);

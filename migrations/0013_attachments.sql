-- Encrypted attachments (MSGR-5.1-SERVER). The client encrypts a photo, file
-- or voice note under a fresh per-attachment key and PUTs the ciphertext
-- straight to the object store through a presigned URL; it then sends only a
-- pointer (the attachment id) plus that key, the filename and the content type
-- INSIDE the end-to-end-encrypted message envelope, which the relay cannot
-- open. So this row records only what the relay needs to serve and expire the
-- object: (id, size, created_at, uploader_aci). There is deliberately no
-- object-key column (the key is derived, attachments/<id>), and no filename,
-- content-type or encryption-key column: src/db/schema.test.ts fails a
-- migration that declares one.
--
-- size is the exact content-length the upload URL was signed for (the
-- presigned PUT binds it), capped at 100 MiB here as well as in the signature.
--
-- Expiry: an attachment lives 45 days from created_at. The download-url route
-- already answers 404 past that age (database clock), and an hourly sweep
-- deletes the object and then the row (attachments_created_at serves it).
--
-- uploader_aci is ON DELETE SET NULL, not CASCADE: deleting an account
-- dissociates its aci from every attachment at once, while the recipients it
-- already sent them to can still fetch the ciphertext until the 45-day expiry
-- removes it. Nothing deletes an attachment object before its 1-hour upload
-- URL is dead (the sweep runs at 45 days), so unlike avatars (0012's
-- avatar_deletions) no deferred re-delete table is needed. attachments_uploader_aci
-- keeps the SET NULL from an account delete off a sequential scan.
CREATE TABLE attachments (
  id uuid PRIMARY KEY,
  size integer NOT NULL CHECK (size BETWEEN 1 AND 104857600),
  created_at timestamptz NOT NULL DEFAULT now(),
  uploader_aci uuid REFERENCES accounts (aci) ON DELETE SET NULL
);
CREATE INDEX attachments_created_at ON attachments (created_at);
CREATE INDEX attachments_uploader_aci ON attachments (uploader_aci);

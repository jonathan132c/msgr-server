-- Secure backups (MSGR-9.1-SERVER). A client turns its 64-character recovery
-- key into three values with HKDF-SHA256: a 16-byte backupId, an auth key pair
-- and a 32-byte archiveKey. Only the first two ever reach the server: the
-- backupId names the backup, and the auth PUBLIC key (0x05 || X25519, 33 bytes)
-- verifies the signature every backup request carries. The archiveKey, the
-- per-attachment media keys derived from it, the auth private key and the
-- recovery key itself never leave the device. So no column here, or anywhere
-- else, could decrypt an archive: src/db/schema.test.ts pins backups and
-- backup_media to exact column lists and fails a migration that adds a key,
-- nonce, ciphertext, recovery or secret column.
--
-- The backup is not linked to any account on purpose: a wiped phone restores
-- with the recovery key alone, before it has registered. So account deletion
-- (AccountStore.deleteAccount) does not touch these rows; a backup ends by a
-- signed DELETE /v1/backups or 180 days without use.
--
-- generation is a random uuid per registration and the object keys derive
-- from it (backups/<generation>/archive, backup-media/<generation>/<mediaId>),
-- never stored. A backup deleted and registered again under the same backupId
-- gets fresh keys, so a still-live upload URL from the old one cannot write
-- into the new one.
--
-- archive_bytes is the content-length the latest archive upload URL was signed
-- for (bigint: the paid cap is 5 GiB, past int4).
-- last_used_at moves on every verified request; a backup unused for 180 days
-- is invisible to clients at once (database clock) and swept hourly.
CREATE TABLE backups (
  backup_id bytea PRIMARY KEY CONSTRAINT backups_backup_id_len CHECK (octet_length(backup_id) = 16),
  auth_public_key bytea NOT NULL CONSTRAINT backups_auth_public_key_shape
    CHECK (octet_length(auth_public_key) = 33 AND get_byte(auth_public_key, 0) = 5),
  generation uuid NOT NULL UNIQUE,
  tier text NOT NULL DEFAULT 'free' CONSTRAINT backups_tier_check CHECK (tier IN ('free', 'paid')),
  archive_bytes bigint CONSTRAINT backups_archive_bytes_check CHECK (archive_bytes BETWEEN 1 AND 5368709120),
  created_at timestamptz NOT NULL DEFAULT now(),
  archive_updated_at timestamptz,
  last_used_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX backups_last_used_at ON backups (last_used_at);

-- Paid-tier media: one row per attachment the client re-sealed under its media
-- key and uploaded once. media_id is the client's opaque name for it; size is
-- the signed content-length (a 100 MiB attachment plus the chunked AEAD's
-- nonce and tags at most). No key or content metadata: those stay inside the
-- archive, which only the archiveKey opens.
CREATE TABLE backup_media (
  backup_id bytea NOT NULL REFERENCES backups (backup_id) ON DELETE CASCADE,
  media_id text NOT NULL CONSTRAINT backup_media_media_id_shape CHECK (media_id ~ '^[A-Za-z0-9_-]{1,64}$'),
  size integer NOT NULL CONSTRAINT backup_media_size_check CHECK (size BETWEEN 1 AND 104859228),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (backup_id, media_id)
);

-- Object keys whose backup is gone (deleted or expired) that must be deleted
-- AGAIN once delete_after passes, as 0012's avatar_deletions does for avatars:
-- a presigned upload URL stays usable until it expires, so a PUT through a URL
-- issued before the DELETE could re-create an object no row tracks. delete_after
-- outlives every such URL; the backup sweep deletes the object, then the row.
CREATE TABLE backup_deletions (
  object_key text PRIMARY KEY CONSTRAINT backup_deletions_key_len CHECK (length(object_key) BETWEEN 1 AND 512),
  delete_after timestamptz NOT NULL
);
CREATE INDEX backup_deletions_delete_after ON backup_deletions (delete_after);

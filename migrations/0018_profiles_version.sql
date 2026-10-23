-- Opaque profile version (MSGR-11.48-SERVER). GET /v1/profile/:aci serves this
-- as updatedAt, the MSGR-2.13 change signal, instead of updated_at: any
-- authenticated caller may read any profile, and serving the write time told
-- them exactly when its owner last edited it. ProfileStore.upsertProfile
-- writes a fresh 128-bit random token (base64url) on every write; a client
-- compares it for equality only. The default seeds rows written before this
-- migration (and direct test inserts) with a random value of its own;
-- gen_random_uuid() is built in since Postgres 13. updated_at stays as
-- internal bookkeeping and is no longer served.
ALTER TABLE profiles ADD COLUMN version text NOT NULL DEFAULT gen_random_uuid()::text;

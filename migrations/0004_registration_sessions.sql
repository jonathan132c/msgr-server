-- Registration sessions (MSGR-1.3): proof that a client holds a phone number.
-- The number is stored ONLY as number_hash = HMAC-SHA256(normalised E.164,
-- server pepper); the verification code ONLY as its Argon2id hash (code_hash).
-- destination_sealed is the E.164 the codes go to, AES-256-GCM sealed under a
-- key derived from the pepper (the code route's body carries no number); it is
-- cleared once the session is verified or burned.
-- Rows outlive expires_at by the 1-hour rate window so the per-number and
-- per-IP hourly limits still count them; the sweep deletes them after that.
-- consumed_at is set by POST /registration (MSGR-1.4): a verified session is single-use.
CREATE TABLE registration_sessions (
  id uuid PRIMARY KEY,
  number_hash bytea NOT NULL,
  destination_sealed bytea,
  code_hash text,
  attempts integer NOT NULL DEFAULT 0,
  codes_sent integer NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now(),
  next_code_at timestamptz,
  verified_at timestamptz,
  consumed_at timestamptz,
  expires_at timestamptz NOT NULL,
  client_ip inet NOT NULL
);

CREATE INDEX registration_sessions_number_hash_created_at ON registration_sessions (number_hash, created_at);
CREATE INDEX registration_sessions_client_ip_created_at ON registration_sessions (client_ip, created_at);
CREATE INDEX registration_sessions_expires_at ON registration_sessions (expires_at);

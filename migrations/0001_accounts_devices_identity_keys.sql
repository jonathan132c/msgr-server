-- Accounts, devices and identity keys. A phone number is stored ONLY as
-- number_hash = HMAC-SHA256(E.164, server pepper); no column holds the raw number.
CREATE TABLE accounts (
  aci uuid PRIMARY KEY,
  number_hash bytea NOT NULL UNIQUE,
  created_at timestamptz NOT NULL DEFAULT now(),
  registration_lock_hash text,
  discoverable_by_number boolean NOT NULL DEFAULT true,
  username text UNIQUE
);

CREATE TABLE devices (
  aci uuid NOT NULL REFERENCES accounts (aci) ON DELETE CASCADE,
  device_id smallint NOT NULL,
  name_ciphertext bytea,
  password_hash text NOT NULL,
  registration_id integer NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  last_seen_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (aci, device_id)
);

CREATE TABLE identity_keys (
  aci uuid PRIMARY KEY REFERENCES accounts (aci) ON DELETE CASCADE,
  public_key bytea NOT NULL
);

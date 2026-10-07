-- Prekey stores. Every table is keyed by (aci, device_id, key_id); the server
-- holds public keys and their signatures only, never a private key.
CREATE TABLE signed_prekeys (
  aci uuid NOT NULL,
  device_id smallint NOT NULL,
  key_id integer NOT NULL,
  public_key bytea NOT NULL,
  signature bytea NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (aci, device_id, key_id),
  FOREIGN KEY (aci, device_id) REFERENCES devices (aci, device_id) ON DELETE CASCADE
);

CREATE TABLE pq_last_resort_prekeys (
  aci uuid NOT NULL,
  device_id smallint NOT NULL,
  key_id integer NOT NULL,
  public_key bytea NOT NULL,
  signature bytea NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (aci, device_id, key_id),
  FOREIGN KEY (aci, device_id) REFERENCES devices (aci, device_id) ON DELETE CASCADE
);

CREATE TABLE one_time_prekeys (
  aci uuid NOT NULL,
  device_id smallint NOT NULL,
  key_id integer NOT NULL,
  public_key bytea NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (aci, device_id, key_id),
  FOREIGN KEY (aci, device_id) REFERENCES devices (aci, device_id) ON DELETE CASCADE
);

CREATE TABLE pq_one_time_prekeys (
  aci uuid NOT NULL,
  device_id smallint NOT NULL,
  key_id integer NOT NULL,
  public_key bytea NOT NULL,
  signature bytea NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (aci, device_id, key_id),
  FOREIGN KEY (aci, device_id) REFERENCES devices (aci, device_id) ON DELETE CASCADE
);

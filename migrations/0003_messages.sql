-- The ciphertext mailbox: content is the client-encrypted envelope, opaque to
-- the server. The index serves "drain this device's queue in arrival order".
CREATE TABLE messages (
  guid uuid PRIMARY KEY,
  destination_aci uuid NOT NULL,
  destination_device_id smallint NOT NULL,
  source_aci uuid,
  source_device_id smallint,
  type smallint NOT NULL,
  content bytea NOT NULL,
  server_timestamp timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL
);

CREATE INDEX messages_destination_idx
  ON messages (destination_aci, destination_device_id, server_timestamp);

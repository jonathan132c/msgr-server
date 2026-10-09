-- Linked devices (MSGR-7.1-SERVER). A link code is minted by the primary
-- device (POST /v1/devices/link-code), travels to the new device inside the
-- client-encrypted provisioning envelope, and is spent once by
-- PUT /v1/devices/link. It is stored ONLY as its SHA-256 (code_hash): the code
-- is 32 random bytes, so a plain digest is unguessable and lets the link look
-- the row up by index, and a leaked table cannot link anyone's device.
-- The (aci, minted_by) foreign key cascades, so re-registration (which deletes
-- the account's devices) voids every code the previous holder minted.
-- used_at stays set after the link so a second attempt answers 410, not 404;
-- the sweep deletes only expired codes that were never spent.
CREATE TABLE link_codes (
  code_hash bytea PRIMARY KEY CHECK (octet_length(code_hash) = 32),
  aci uuid NOT NULL,
  minted_by smallint NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  used_at timestamptz,
  FOREIGN KEY (aci, minted_by) REFERENCES devices (aci, device_id) ON DELETE CASCADE
);

CREATE INDEX link_codes_expires_at ON link_codes (expires_at);

-- Postgres does not index the referencing side of a foreign key: without this,
-- every devices delete (unlink, idle sweep, re-registration, account deletion)
-- would cascade into a sequential scan of link_codes, which keeps spent codes.
CREATE INDEX link_codes_minted_by ON link_codes (aci, minted_by);

-- The idle sweep's scan: linked devices by last activity (device 1 is never swept).
CREATE INDEX devices_idle_linked ON devices (last_seen_at) WHERE device_id <> 1;

-- Push wake tokens (MSGR-1.8-SERVER). One APNs or FCM token per device,
-- replaced on change by PUT /v1/accounts/push and removed by DELETE (or when
-- the provider answers 410 Unregistered / UNREGISTERED). The token is the only
-- thing a wake needs: the push itself carries no guid, sender or content.
-- The (aci, device_id) foreign key cascades, so re-registration (which deletes
-- the account's devices) and account deletion drop the tokens with them.
CREATE TABLE push_tokens (
  aci uuid NOT NULL,
  device_id smallint NOT NULL,
  platform text NOT NULL CHECK (platform IN ('apns', 'fcm')),
  token text NOT NULL CHECK (length(token) BETWEEN 1 AND 4096),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (aci, device_id),
  FOREIGN KEY (aci, device_id) REFERENCES devices (aci, device_id) ON DELETE CASCADE
);

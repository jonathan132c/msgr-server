-- A second push token per device (MSGR-8.1-SERVER): an iOS device registers
-- its PushKit token as platform 'apns-voip' beside its regular APNs token, so
-- a call offer can wake it through PushKit while every other envelope keeps
-- the silent background wake. A device holds at most one regular token
-- ('apns' or 'fcm'; switching provider still replaces it) and at most one
-- 'apns-voip' token. No column is added: the row stays (aci, device_id,
-- platform, token, updated_at), and it still cascades with its device.
ALTER TABLE push_tokens DROP CONSTRAINT push_tokens_platform_check;
ALTER TABLE push_tokens ADD CONSTRAINT push_tokens_platform_check CHECK (platform IN ('apns', 'fcm', 'apns-voip'));

ALTER TABLE push_tokens DROP CONSTRAINT push_tokens_pkey;
ALTER TABLE push_tokens ADD PRIMARY KEY (aci, device_id, platform);

-- One regular token per device; PushTokenStore.upsert names this index's
-- columns and predicate in its ON CONFLICT clause.
CREATE UNIQUE INDEX push_tokens_one_regular ON push_tokens (aci, device_id) WHERE platform <> 'apns-voip';

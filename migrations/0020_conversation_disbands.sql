-- A device keeps its disband until it acknowledges applying it. A newer 1:1
-- disband replaces an older pending one for the same peer. No message content
-- is stored here. Removing a device automatically removes its pending events.
CREATE TABLE conversation_disbands (
  aci uuid NOT NULL,
  device_id smallint NOT NULL,
  kind text NOT NULL CHECK (kind IN ('direct', 'group')),
  target uuid NOT NULL,
  id uuid NOT NULL,
  cutoff bigint NOT NULL CHECK (cutoff >= 0),
  PRIMARY KEY (aci, device_id, kind, target),
  FOREIGN KEY (aci, device_id) REFERENCES devices (aci, device_id) ON DELETE CASCADE
);

CREATE INDEX conversation_disbands_device_order
  ON conversation_disbands (aci, device_id, cutoff, id);

CREATE UNIQUE INDEX conversation_disbands_device_ack
  ON conversation_disbands (aci, device_id, id);

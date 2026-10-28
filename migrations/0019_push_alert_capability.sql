-- Preserve silent wakes until an upgraded APNs client explicitly opts in.
ALTER TABLE push_tokens ADD COLUMN alert_notifications boolean NOT NULL DEFAULT false;
ALTER TABLE push_tokens ADD CONSTRAINT push_alerts_apns_only
  CHECK (NOT alert_notifications OR platform = 'apns');

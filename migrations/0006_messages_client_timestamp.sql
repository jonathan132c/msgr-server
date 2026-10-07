-- Mailbox submission (MSGR-1.6). client_timestamp is the sender's
-- millisecond-epoch `timestamp` from PUT /messages, kept so GET /messages and
-- the WebSocket frames (MSGR-1.7) can hand it back; rows queued before this
-- migration carry 0. The expires_at index serves the expiry sweep, which
-- would otherwise scan the whole mailbox every tick.
ALTER TABLE messages ADD COLUMN client_timestamp bigint NOT NULL DEFAULT 0;

CREATE INDEX messages_expires_at_idx ON messages (expires_at);

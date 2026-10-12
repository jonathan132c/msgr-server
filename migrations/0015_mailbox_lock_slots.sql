-- Mailbox lock slots (MSGR-11.11-SERVER). Every writer to a recipient mailbox
-- (a 1:1 send, a group send) first locks the slot rows of the mailboxes it
-- writes FOR UPDATE, ascending, so two writers to one mailbox serialize and the
-- per-mailbox cap and device checks see a stable mailbox.
--
-- These are ROW locks, not advisory locks, on purpose: a row lock lives in the
-- tuple header, not in Postgres' shared lock table (about
-- max_locks_per_transaction x max_connections entries), so a 1,000-member group
-- send can lock one slot per member however many sends run at once. The
-- advisory locks it replaces had to be bucketed into 64 keys to stay inside
-- that table, which made a large group send hold nearly every bucket until
-- commit and stall unrelated 1:1 sends.
--
-- slot = hashtext(aci) & (MAILBOX_LOCK_SLOTS - 1) (src/messages/message-store.ts);
-- two acis in one slot merely serialize. The table is seeded once and never
-- written again, so a slot row always exists and its lock is never re-checked.
CREATE TABLE mailbox_lock_slots (
  slot integer PRIMARY KEY CONSTRAINT mailbox_lock_slots_range CHECK (slot BETWEEN 0 AND 65535)
);

INSERT INTO mailbox_lock_slots (slot) SELECT generate_series(0, 65535);

-- Groups (MSGR-6.1-SERVER). The relay knows a group only well enough to fan
-- ciphertext out: a random id, a revision counter, a roster of acis with
-- their role, and four permission levels. Name, description, avatar pointer
-- and disappearing timer live in state_ciphertext, encrypted under a group key
-- only clients hold; the server stores and returns the bytes, never reads them.
-- The 64 KiB bound is the route's own check (src/groups/routes.ts); the CHECK
-- backs it so no other writer can store more.
CREATE TABLE groups (
  id uuid PRIMARY KEY,
  revision integer NOT NULL DEFAULT 1 CONSTRAINT groups_revision_positive CHECK (revision >= 1),
  state_ciphertext bytea NOT NULL CONSTRAINT groups_state_ciphertext_len CHECK (octet_length(state_ciphertext) BETWEEN 1 AND 65536),
  perm_add_members text NOT NULL CONSTRAINT groups_perm_add_members_check CHECK (perm_add_members IN ('admins', 'members')),
  perm_send_messages text NOT NULL CONSTRAINT groups_perm_send_messages_check CHECK (perm_send_messages IN ('admins', 'members')),
  perm_edit_info text NOT NULL CONSTRAINT groups_perm_edit_info_check CHECK (perm_edit_info IN ('admins', 'members')),
  perm_pin_messages text NOT NULL CONSTRAINT groups_perm_pin_messages_check CHECK (perm_pin_messages IN ('admins', 'members')),
  invite_link_approval boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now()
);

-- One row per (group, member). 'pending' is a join via invite link awaiting an
-- admin's approval: on the roster, but never fanned out to and unable to send.
-- The aci foreign key cascades as a backstop only: AccountStore.deleteAccount
-- deletes the rows explicitly first, so it can bump each group's revision.
CREATE TABLE group_members (
  group_id uuid NOT NULL REFERENCES groups (id) ON DELETE CASCADE,
  aci uuid NOT NULL REFERENCES accounts (aci) ON DELETE CASCADE,
  role text NOT NULL CONSTRAINT group_members_role_check CHECK (role IN ('admin', 'member', 'pending')),
  joined_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (group_id, aci)
);

-- The primary key serves every per-group read; this one serves deleteAccount's
-- "every group this aci is in", which would otherwise scan the whole table.
CREATE INDEX group_members_aci ON group_members (aci);

-- One invite link per group, replaced on re-mint. Stored ONLY as the SHA-256
-- of the 16 random link-id bytes (like link_codes in 0010): a leaked table
-- lets no one join a group, and the join looks the row up by index.
CREATE TABLE group_invite_links (
  group_id uuid PRIMARY KEY REFERENCES groups (id) ON DELETE CASCADE,
  link_hash bytea NOT NULL UNIQUE CONSTRAINT group_invite_links_hash_len CHECK (octet_length(link_hash) = 32),
  created_at timestamptz NOT NULL DEFAULT now()
);

-- The group an envelope was fanned out for, so the recipient's client routes
-- it to the right conversation; NULL for 1:1 mail. No foreign key: queued mail
-- outlives a deleted group, as it outlives a deleted sender (source_aci).
ALTER TABLE messages ADD COLUMN group_id uuid;

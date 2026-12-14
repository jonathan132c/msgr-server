-- MSGR-33.18-SERVER: a group's admin-only screenshot flag, plaintext metadata like invite_link_approval; existing groups read false.
ALTER TABLE groups ADD COLUMN block_screenshotters boolean NOT NULL DEFAULT false;

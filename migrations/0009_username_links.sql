-- Username links (MSGR-2.4-SERVER): the share link / QR payload for a
-- username. One row per account (primary key aci), so minting a new link
-- through POST /v1/accounts/username/link replaces the previous one and the
-- old link_id stops resolving; DELETE removes the row. link_id is 16 random
-- bytes, stored raw: it resolves only to username_ciphertext, which the client
-- encrypted under an entropy segment it keeps in the URL fragment, so the
-- server never holds the plaintext username nor a key that could open it.
-- The account foreign key cascades, so account deletion drops the link too.
CREATE TABLE username_links (
  aci uuid PRIMARY KEY REFERENCES accounts (aci) ON DELETE CASCADE,
  link_id bytea NOT NULL UNIQUE,
  username_ciphertext bytea NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT username_links_link_id_len CHECK (octet_length(link_id) = 16),
  CONSTRAINT username_links_ciphertext_len CHECK (octet_length(username_ciphertext) BETWEEN 1 AND 128)
);

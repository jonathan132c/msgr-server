-- MSGR-33.2-SERVER: the sealed profile flags blob (screenshotsAllowed), ciphertext only like name/about; NULL until the primary device first sends one.
ALTER TABLE profiles ADD COLUMN flags_ciphertext bytea CHECK (octet_length(flags_ciphertext) BETWEEN 1 AND 4096);

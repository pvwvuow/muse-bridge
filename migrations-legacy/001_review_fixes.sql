-- Run ONCE on a D1 database created before commit b1391bf.
ALTER TABLE users ADD COLUMN peek_key_hash TEXT;
ALTER TABLE users ADD COLUMN confirmed_at INTEGER;
ALTER TABLE messages ADD COLUMN lease_until INTEGER;
ALTER TABLE outbound ADD COLUMN next_attempt_at INTEGER;
CREATE UNIQUE INDEX IF NOT EXISTS idx_messages_tg_dedupe
  ON messages(telegram_id, tg_message_id) WHERE tg_message_id IS NOT NULL;

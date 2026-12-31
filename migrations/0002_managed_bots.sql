-- Managed Bots columns/tables for existing databases.
ALTER TABLE users ADD COLUMN bot_id INTEGER;
ALTER TABLE users ADD COLUMN bot_username TEXT;
ALTER TABLE messages ADD COLUMN bot_id INTEGER;
ALTER TABLE outbound ADD COLUMN bot_id INTEGER;
ALTER TABLE outbound ADD COLUMN markup_json TEXT;
CREATE TABLE IF NOT EXISTS managed_bots (
  bot_id INTEGER PRIMARY KEY,
  owner_id INTEGER NOT NULL,
  username TEXT,
  webhook_secret_hash TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'active',
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS managed_pending (
  bot_id INTEGER PRIMARY KEY,
  owner_id INTEGER NOT NULL,
  username TEXT,
  status TEXT NOT NULL DEFAULT 'pending',
  error TEXT,
  created_at INTEGER NOT NULL
);

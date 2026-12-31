-- Muse reverse-bridge (muse-bridge) D1 schema.
-- Users connect their OWN Muse outbound; no Muse password/cookie/token
-- ever reaches this server. Only a hashed pairing code (15 min) and a
-- hashed API key issued by us are stored.
CREATE TABLE IF NOT EXISTS users (
  telegram_id   INTEGER PRIMARY KEY,
  chat_id       INTEGER NOT NULL,
  username      TEXT,
  status        TEXT NOT NULL DEFAULT 'pending',  -- pending|paired_unconfirmed|connected|revoked
  pairing_hash  TEXT,
  pairing_exp   INTEGER,                          -- unix seconds
  api_key_hash  TEXT,
  peek_key_hash TEXT,                            -- count-only hook token, hashed
  confirmed_at  INTEGER,                         -- owner confirmed pairing in main chat
  created_at    INTEGER NOT NULL,
  connected_at  INTEGER,
  last_poll_at  INTEGER,
  day_key       TEXT,
  day_count     INTEGER NOT NULL DEFAULT 0,
  bot_id        INTEGER,                          -- managed personal bot
  bot_username  TEXT
);
CREATE TABLE IF NOT EXISTS messages (
  id            TEXT PRIMARY KEY,
  telegram_id   INTEGER NOT NULL,
  tg_message_id INTEGER,
  text          TEXT NOT NULL,
  status        TEXT NOT NULL DEFAULT 'queued',   -- queued|claimed|done|expired
  claim_token   TEXT,
  claim_session TEXT,
  claimed_at    INTEGER,
  lease_until   INTEGER,                         -- heartbeat-extendable claim lease
  created_at    INTEGER NOT NULL,
  reply_text    TEXT,
  replied_at    INTEGER,
  bot_id        INTEGER,                          -- which bot received it
  attachment_json TEXT,
  attachment_status TEXT,
  thinking_outbound_id TEXT,
  thinking_tg_id INTEGER
);
CREATE INDEX IF NOT EXISTS idx_messages_user_status ON messages(telegram_id, status, created_at);
CREATE UNIQUE INDEX IF NOT EXISTS idx_messages_tg_dedupe ON messages(telegram_id, tg_message_id) WHERE tg_message_id IS NOT NULL;
CREATE TABLE IF NOT EXISTS seen_updates (
  update_id INTEGER PRIMARY KEY,
  at        INTEGER NOT NULL
);
-- Outbound relay queue: bot token stays in Muse Secure Vault on the VM;
-- Worker never holds it. Local sender polls /admin/outbound, sends via
-- vault surrogate, acks. (Mohammad 2026-12-31: bridge on @Aimuse_Aibot.)
CREATE TABLE IF NOT EXISTS outbound (
  id          TEXT PRIMARY KEY,
  chat_id     INTEGER NOT NULL,
  text        TEXT NOT NULL,
  status      TEXT NOT NULL DEFAULT 'queued', -- queued|claimed|sent|failed
  claim_token TEXT,
  claimed_at  INTEGER,
  attempts    INTEGER NOT NULL DEFAULT 0,
  last_error  TEXT,
  next_attempt_at INTEGER,                       -- retry backoff
  created_at  INTEGER NOT NULL,
  sent_at     INTEGER,
  bot_id      INTEGER,                          -- send via this managed bot
  markup_json TEXT,                             -- inline keyboard JSON
  kind        TEXT NOT NULL DEFAULT 'send',     -- send|edit|delete|answer_callback|chat_action|photo
  payload_json TEXT,
  tg_message_id INTEGER
);
CREATE INDEX IF NOT EXISTS idx_outbound_status ON outbound(status, created_at);

-- Retention: delivered message/reply text scrubbed on done; rows deleted after 7 days (cleanup() + daily cron).

-- Managed Bots (one-tap personal bot, Peekaboo model): user taps
-- /mybot in the manager bot, Telegram creates their own bot, manager
-- receives managed_bot update. Child token never stored in D1: the VM
-- sender fetches it via getManagedBotToken (vault surrogate) and keeps
-- it in a mode-600 local file; Worker only stores the webhook secret
-- hash. Child webhook: /tg/child/<bot_id>.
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
  status TEXT NOT NULL DEFAULT 'pending', -- pending|done|failed
  error TEXT,
  created_at INTEGER NOT NULL
);

-- Attachment bytes chunked in D1 (R2 needs dashboard enablement;
-- chunk store works everywhere, max 10MB, scrubbed after reply).
CREATE TABLE IF NOT EXISTS file_chunks (
  key TEXT NOT NULL, idx INTEGER NOT NULL, chunk BLOB NOT NULL,
  content_type TEXT, created_at INTEGER NOT NULL,
  PRIMARY KEY (key, idx)
);

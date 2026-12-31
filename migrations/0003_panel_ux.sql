-- Panel UX: menus, thinking indicator, media attachments.
ALTER TABLE outbound ADD COLUMN kind TEXT NOT NULL DEFAULT 'send';
ALTER TABLE outbound ADD COLUMN payload_json TEXT;
ALTER TABLE outbound ADD COLUMN tg_message_id INTEGER;
ALTER TABLE messages ADD COLUMN attachment_json TEXT;
ALTER TABLE messages ADD COLUMN attachment_status TEXT; -- pending|ready|failed|none
ALTER TABLE messages ADD COLUMN thinking_outbound_id TEXT;

CREATE TABLE IF NOT EXISTS file_chunks (
  key TEXT NOT NULL, idx INTEGER NOT NULL, chunk BLOB NOT NULL,
  content_type TEXT, created_at INTEGER NOT NULL,
  PRIMARY KEY (key, idx)
);
ALTER TABLE messages ADD COLUMN thinking_tg_id INTEGER;

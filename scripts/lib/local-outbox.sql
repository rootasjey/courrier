-- Simulator only. No message bodies, attachment content or sessions in this table.
CREATE TABLE mail_outbox (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('reply','message')),
  draft_id TEXT NOT NULL,
  target_id TEXT NOT NULL,
  sender_id TEXT NOT NULL,
  sender_address TEXT NOT NULL,
  recipients_hash TEXT NOT NULL,
  due_at INTEGER NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('pending','dispatching','cancelled','sent','failed','uncertain')),
  result TEXT
);
CREATE INDEX mail_outbox_user ON mail_outbox(workspace_id, user_id, state);

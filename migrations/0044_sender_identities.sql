-- An inbound mailbox is not an authorization to send. Only an operator may
-- provision an exact address after checking the sending domain and transport.
CREATE TABLE mailbox_senders (
  mailbox_id TEXT PRIMARY KEY NOT NULL,
  workspace_id TEXT NOT NULL,
  address TEXT NOT NULL COLLATE NOCASE,
  transport TEXT NOT NULL CHECK (transport IN ('pilot', 'correspondence')),
  UNIQUE (workspace_id, mailbox_id),
  FOREIGN KEY (mailbox_id, workspace_id) REFERENCES mailboxes(id, workspace_id) ON DELETE CASCADE
);

CREATE TABLE workspace_primary_senders (
  workspace_id TEXT PRIMARY KEY NOT NULL,
  mailbox_id TEXT NOT NULL,
  FOREIGN KEY (workspace_id, mailbox_id) REFERENCES mailbox_senders(workspace_id, mailbox_id) ON DELETE CASCADE
);

-- Changing the sending identity must never change who can read a shared draft.
ALTER TABLE outgoing_drafts ADD COLUMN sender_mailbox_id TEXT REFERENCES mailboxes(id) ON DELETE SET NULL;
ALTER TABLE drafts ADD COLUMN sender_mailbox_id TEXT REFERENCES mailboxes(id) ON DELETE SET NULL;

-- Preserve only the existing pilot. Never provision other workspaces by name,
-- and never infer an identity for old replies.
INSERT INTO mailbox_senders (mailbox_id, workspace_id, address, transport)
SELECT mb.id, mb.workspace_id, lower(mb.address), 'pilot'
FROM mailboxes mb JOIN workspace_domains wd ON wd.id = mb.domain_id AND wd.workspace_id = mb.workspace_id
WHERE mb.workspace_id = 'legacy-courrier-workspace'
  AND mb.address = 'courrier-test@verbatims.cc' AND wd.domain = 'verbatims.cc'
  AND mb.status = 'active' AND mb.archived_at IS NULL AND mb.deletion_started_at IS NULL
  AND wd.verification_status = 'verified';

INSERT INTO workspace_primary_senders (workspace_id, mailbox_id)
SELECT workspace_id, mailbox_id FROM mailbox_senders WHERE transport = 'pilot';

UPDATE outgoing_drafts SET sender_mailbox_id = mailbox_id
WHERE mailbox_id IN (SELECT mailbox_id FROM mailbox_senders);

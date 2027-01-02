-- Operator action only. Not a migration: deploying the Worker grants no sends.
-- Either insert both identities or neither. Do not repair partial/conflicting
-- state automatically, grant mailbox access, or change the default senders.
-- The separate Worker owner setting must be absent while provisioning.
WITH eligible AS (
  SELECT mb.id, mb.workspace_id, lower(mb.address) AS address, wm.user_id, wm.role
  FROM mailboxes mb
  JOIN workspace_domains wd ON wd.id = mb.domain_id AND wd.workspace_id = mb.workspace_id
  JOIN workspaces w ON w.id = mb.workspace_id AND w.status = 'active'
  JOIN mailbox_access_grants g ON g.mailbox_id = mb.id AND g.workspace_id = mb.workspace_id
    AND g.status = 'active'
  JOIN workspace_memberships wm ON wm.user_id = g.user_id AND wm.workspace_id = mb.workspace_id
    AND wm.status = 'active'
  JOIN users u ON u.id = g.user_id AND u.status = 'active'
  JOIN role_permissions rp ON rp.role = wm.role AND rp.permission = 'mail.send'
  WHERE mb.status = 'active' AND mb.archived_at IS NULL AND mb.deletion_started_at IS NULL
    AND wd.verification_status = 'verified'
    AND NOT EXISTS (
      SELECT 1 FROM mailbox_access_grants other
      WHERE other.workspace_id = g.workspace_id AND other.mailbox_id = g.mailbox_id
        AND other.user_id <> g.user_id AND other.status = 'active'
    )
    AND (
      (mb.address = 'hello@courrier.day' AND wd.domain = 'courrier.day' AND w.name = 'Courrier')
      OR (mb.address = 'jeremie@corpinot.cc' AND wd.domain = 'corpinot.cc' AND w.id = 'legacy-courrier-workspace')
    )
),
operator AS (
  SELECT user_id FROM eligible
  WHERE role = 'owner' AND user_id IN (SELECT user_id FROM platform_admins)
  GROUP BY user_id
  HAVING COUNT(DISTINCT workspace_id) = 2 AND COUNT(DISTINCT address) = 2
)
INSERT INTO mailbox_senders (mailbox_id, workspace_id, address, transport)
SELECT id, workspace_id, address, 'correspondence' FROM eligible
WHERE user_id IN (SELECT user_id FROM operator)
  AND (SELECT COUNT(*) FROM eligible) = 2
  AND NOT EXISTS (
    SELECT 1 FROM mailbox_senders
    WHERE mailbox_id IN (SELECT id FROM eligible) OR address IN (SELECT address FROM eligible)
  );

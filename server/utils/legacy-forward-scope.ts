// Migration 0016 identified the original workspace. The migration relay is
// NOT a default forwarding policy for subsequently created workspaces.
const eligibleMailbox = `
  FROM mailboxes legacy_mb
  JOIN workspace_domains legacy_wd
    ON legacy_wd.id = legacy_mb.domain_id AND legacy_wd.workspace_id = legacy_mb.workspace_id
  JOIN workspaces legacy_w ON legacy_w.id = legacy_mb.workspace_id
  WHERE legacy_mb.workspace_id = 'legacy-courrier-workspace'
    AND legacy_w.status = 'active'
    AND legacy_wd.verification_status IN ('verified', 'legacy_unverified')
    AND lower(legacy_wd.domain) = lower(substr(legacy_mb.address, instr(legacy_mb.address, '@') + 1))
    AND legacy_mb.status = 'active'
    AND legacy_mb.archived_at IS NULL AND legacy_mb.deletion_started_at IS NULL
`

// Fixed SQL fragment, for queries where m is the stored message.
export const legacyMessageScope = `
  m.is_outgoing = 0 AND EXISTS (
    SELECT 1 ${eligibleMailbox}
      AND lower(legacy_mb.address) = lower(trim(m.envelope_to))
      AND lower(legacy_wd.domain) = lower(m.mailbox_domain)
  )
`

export async function canUseLegacyForward(db: D1Database, envelopeTo: string) {
  const match = await db.prepare(`
    SELECT 1 AS eligible ${eligibleMailbox}
      AND lower(legacy_mb.address) = ?
    LIMIT 1
  `).bind(envelopeTo.trim().toLowerCase()).first<{ eligible: number }>()

  return match?.eligible === 1
}

import type { MailStorageBindings } from '../utils/mail-store'
import { getWorkspaceUserFromContext } from '../utils/account-auth'

export default defineEventHandler(async (event) => {
  const user = getWorkspaceUserFromContext(event)
  const bindings = event.context.cloudflare?.env as MailStorageBindings | undefined
  if (!bindings?.DB) {
    throw createError({ statusCode: 503, statusMessage: 'Le stockage local des emails n’est pas prêt.' })
  }

  const result = await bindings.DB.prepare(`
    SELECT lower(trim(mailboxes.address)) AS address
    FROM mailboxes
    JOIN workspace_domains
      ON workspace_domains.id = mailboxes.domain_id
      AND workspace_domains.workspace_id = mailboxes.workspace_id
    JOIN workspaces
      ON workspaces.id = mailboxes.workspace_id
      AND workspaces.status = 'active'
    JOIN mailbox_access_grants
      ON mailbox_access_grants.mailbox_id = mailboxes.id
      AND mailbox_access_grants.workspace_id = mailboxes.workspace_id
      AND mailbox_access_grants.user_id = ?
      AND mailbox_access_grants.status = 'active'
    WHERE mailboxes.workspace_id = ?
      AND mailboxes.status = 'active'
      AND workspace_domains.verification_status IN ('verified', 'legacy_unverified')
    ORDER BY address COLLATE NOCASE
  `).bind(user.id, user.activeWorkspaceId).all<{ address: string }>()

  setResponseHeader(event, 'Cache-Control', 'private, no-store')
  return result.results.map(row => row.address)
})

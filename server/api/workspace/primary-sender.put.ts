import type { MailStorageBindings } from '../../utils/mail-store'
import { requireWorkspacePermission } from '../../utils/account-auth'
import { requireFreshWorkspaceMfa } from '../../utils/workspace-management'
import { eligibleSenderScope, requireSender } from '../../utils/sender-identities'

export default defineEventHandler(async (event) => {
  const user = await requireWorkspacePermission(event, 'workspace.settings.manage')
  await requireFreshWorkspaceMfa(event, user.id)
  const env = event.context.cloudflare?.env as MailStorageBindings
  if (env.COURRIER_DELIVERY_TEST_OWNER_ID !== undefined) {
    throw createError({ statusCode: 409, statusMessage: 'Adresse principale inchangée pendant le test de livraison.' })
  }

  const body = await readBody<{ senderId?: unknown }>(event)
  if (typeof body?.senderId !== 'string') throw createError({ statusCode: 400 })
  const sender = await requireSender(env, user, body.senderId)
  const result = await env.DB.prepare(`
    INSERT INTO workspace_primary_senders (workspace_id, mailbox_id)
    SELECT ms.workspace_id, ms.mailbox_id
    ${eligibleSenderScope}
      AND ms.mailbox_id = ? AND ms.address = ? AND ms.transport = ?
      AND EXISTS (
        SELECT 1 FROM role_permissions admin_permission
        WHERE admin_permission.role = wm.role AND admin_permission.permission = 'workspace.settings.manage'
      )
    ON CONFLICT(workspace_id) DO UPDATE SET mailbox_id = excluded.mailbox_id
  `).bind(user.activeWorkspaceId, user.id, sender.id, sender.address, sender.transport).run()
  if (!result.meta.changes) throw createError({ statusCode: 409, statusMessage: 'Recharge les adresses disponibles.' })
  return { primaryId: sender.id }
})

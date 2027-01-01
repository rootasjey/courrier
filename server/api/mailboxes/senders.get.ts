import type { MailStorageBindings } from '../../utils/mail-store'
import { getWorkspaceUserFromContext, workspaceMessageScope } from '../../utils/account-auth'
import { allowedSenders, senderOptions } from '../../utils/sender-identities'

export default defineEventHandler(async (event) => {
  const user = getWorkspaceUserFromContext(event)
  const env = event.context.cloudflare?.env as MailStorageBindings
  const { replyTo } = getQuery(event)
  const rows = await allowedSenders(env, user)
  if (replyTo === undefined) return senderOptions(rows)
  if (typeof replyTo !== 'string' || !replyTo) throw createError({ statusCode: 400 })

  const target = await env.DB.prepare(`
    SELECT CASE WHEN is_outgoing = 1 THEN envelope_from ELSE envelope_to END AS address,
      mailbox_domain AS domain FROM messages
    WHERE id = ? AND ${workspaceMessageScope('messages', user.id)}
  `).bind(replyTo, user.activeWorkspaceId).first<{ address: string, domain: string }>()
  if (!target) throw createError({ statusCode: 404, statusMessage: 'Message introuvable.' })
  return senderOptions(rows, target)
})

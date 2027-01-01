import type { MailStorageBindings } from '../../../utils/mail-store'
import { getWorkspaceUserFromContext, workspaceReplyDraftScope } from '../../../utils/account-auth'
import { allowedSenders } from '../../../utils/sender-identities'

export default defineEventHandler(async (event) => {
  const user = getWorkspaceUserFromContext(event)
  const bindings = event.context.cloudflare?.env as MailStorageBindings | undefined
  if (!bindings?.DB) {
    throw createError({ statusCode: 503, statusMessage: 'Le stockage des brouillons n’est pas disponible.' })
  }

  const messageId = getRouterParam(event, 'id')
  if (!messageId) throw createError({ statusCode: 400, statusMessage: 'Message manquant.' })

  const draft = await bindings.DB.prepare(`
    SELECT drafts.id, coalesce(drafts.revision, drafts.id) AS revision, drafts.sender_mailbox_id, drafts.to_address, drafts.subject, drafts.text_body, drafts.status, drafts.updated_at
    FROM drafts
    WHERE drafts.reply_to_message_id = ? AND ${workspaceReplyDraftScope('drafts', user.id)}
  `).bind(messageId, user.activeWorkspaceId).first<{ id: string, revision: string, sender_mailbox_id: string | null, to_address: string, subject: string, text_body: string, status: 'draft' | 'sending', updated_at: string }>()

  if (!draft) return null
  const sender = (await allowedSenders(bindings, user)).find(row => row.id === draft.sender_mailbox_id)
  return {
    id: draft.id, revision: draft.revision, senderId: sender?.id ?? null, to: draft.to_address, subject: draft.subject,
    textBody: draft.text_body, status: draft.status, updatedAt: draft.updated_at,
  }
})

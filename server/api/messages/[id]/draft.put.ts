import type { MailStorageBindings } from '../../../utils/mail-store'
import { getWorkspaceUserFromContext, workspaceMessageScope, workspaceReplyDraftScope } from '../../../utils/account-auth'
import { requireSender } from '../../../utils/sender-identities'

type ReplyTarget = {
  id: string
  envelope_from: string
  envelope_to: string
  sender_address: string
  subject: string
  mailbox_domain: string
  folder: string
  trashed_at: string | null
  is_outgoing: number
}

type ExistingDraft = { status: 'draft' | 'sending' }

function replySubject(subject: string) {
  const clean = subject.replace(/\s+/g, ' ').trim() || '(sans objet)'
  return /^re:/i.test(clean) ? clean : `Re: ${clean}`
}

export default defineEventHandler(async (event) => {
  const user = getWorkspaceUserFromContext(event)
  const bindings = event.context.cloudflare?.env as MailStorageBindings | undefined
  if (!bindings?.DB) {
    throw createError({ statusCode: 503, statusMessage: 'Le stockage des brouillons n’est pas disponible.' })
  }

  const messageId = getRouterParam(event, 'id')
  if (!messageId) throw createError({ statusCode: 400, statusMessage: 'Message manquant.' })

  const body = await readBody<{ senderId?: unknown, textBody?: unknown }>(event)
  if (typeof body?.textBody !== 'string' || body.textBody.length > 100_000) {
    throw createError({ statusCode: 400, statusMessage: 'Le texte du brouillon est invalide ou trop long.' })
  }

  const target = await bindings.DB.prepare(`
    SELECT id, envelope_from, envelope_to, sender_address, subject, mailbox_domain, folder, trashed_at, is_outgoing
    FROM messages WHERE id = ? AND ${workspaceMessageScope('messages', user.id)}
  `).bind(messageId, user.activeWorkspaceId).first<ReplyTarget>()

  if (!target) throw createError({ statusCode: 404, statusMessage: 'Message introuvable.' })
  if (target.folder === 'Screener' || target.folder === 'Trash' || target.trashed_at) {
    throw createError({ statusCode: 409, statusMessage: 'Ce message ne peut pas recevoir de réponse depuis son emplacement actuel.' })
  }

  const to = (target.is_outgoing ? target.envelope_to : target.sender_address || target.envelope_from).trim().toLocaleLowerCase('en-US')
  if (!/^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/.test(to)) {
    throw createError({ statusCode: 400, statusMessage: 'L’adresse de réponse est invalide.' })
  }

  // Saving an unsent reply is still possible when no sender is available.
  const sender = body.senderId == null ? null : await requireSender(bindings, user, body.senderId, target.mailbox_domain)
  const existing = await bindings.DB.prepare(`
    SELECT status FROM drafts WHERE reply_to_message_id = ?
      AND ${workspaceReplyDraftScope('drafts', user.id)}
  `).bind(messageId, user.activeWorkspaceId).first<ExistingDraft>()
  if (existing?.status === 'sending') {
    throw createError({ statusCode: 409, statusMessage: 'Cet envoi est en cours ou son état est incertain.' })
  }

  const now = new Date().toISOString()
  const id = crypto.randomUUID()
  const saved = await bindings.DB.prepare(`
    INSERT INTO drafts (id, reply_to_message_id, mailbox_domain, to_address, subject, text_body, created_at, updated_at, sender_mailbox_id)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(reply_to_message_id) DO UPDATE SET
      to_address = excluded.to_address,
      subject = excluded.subject,
      text_body = excluded.text_body,
      sender_mailbox_id = excluded.sender_mailbox_id,
      updated_at = excluded.updated_at
    WHERE drafts.status = 'draft'
  `).bind(id, messageId, target.mailbox_domain, to, replySubject(target.subject), body.textBody, now, now, sender?.id ?? null).run()
  if (!saved.meta.changes) {
    throw createError({ statusCode: 409, statusMessage: 'Cet envoi a déjà commencé ; le brouillon ne peut plus être modifié.' })
  }

  const draft = await bindings.DB.prepare(`
    SELECT drafts.id, drafts.sender_mailbox_id, drafts.to_address, drafts.subject, drafts.text_body, drafts.status, drafts.updated_at
    FROM drafts WHERE drafts.reply_to_message_id = ?
      AND ${workspaceReplyDraftScope('drafts', user.id)}
  `).bind(messageId, user.activeWorkspaceId).first<{ id: string, sender_mailbox_id: string | null, to_address: string, subject: string, text_body: string, status: 'draft' | 'sending', updated_at: string }>()

  return { id: draft!.id, senderId: draft!.sender_mailbox_id === sender?.id ? sender.id : null, to: draft!.to_address, subject: draft!.subject, textBody: draft!.text_body, status: draft!.status, updatedAt: draft!.updated_at }
})

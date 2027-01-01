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

  const body = await readBody<{ expectedRevision?: unknown, senderId?: unknown, textBody?: unknown }>(event)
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
  const expected = body.expectedRevision ?? null
  if (expected !== null && (typeof expected !== 'string' || !expected)) {
    throw createError({ statusCode: 400, statusMessage: 'Version du brouillon invalide.' })
  }

  // Never read the draft back separately: another tab could already have
  // replaced it. A stale editor must not overwrite or recreate a sent draft.
  const now = new Date().toISOString()
  const revision = crypto.randomUUID()
  const subject = replySubject(target.subject)
  const senderId = sender?.id ?? null
  const statement = expected === null
    ? bindings.DB.prepare(`
        INSERT INTO drafts (id, reply_to_message_id, mailbox_domain, to_address, subject,
          text_body, created_at, updated_at, sender_mailbox_id, revision)
        SELECT ?, id, mailbox_domain, ?, ?, ?, ?, ?, ?, ?
        FROM messages WHERE id = ? AND ${workspaceMessageScope('messages', user.id)}
        ON CONFLICT(reply_to_message_id) DO NOTHING
        RETURNING id, revision
      `).bind(crypto.randomUUID(), to, subject, body.textBody, now, now, senderId, revision,
        messageId, user.activeWorkspaceId)
    : bindings.DB.prepare(`
        UPDATE drafts SET to_address = ?, subject = ?, text_body = ?, updated_at = ?,
          sender_mailbox_id = ?, revision = ?
        WHERE reply_to_message_id = ? AND status = 'draft' AND coalesce(revision, id) = ?
          AND ${workspaceReplyDraftScope('drafts', user.id)}
        RETURNING id, revision
      `).bind(to, subject, body.textBody, now, senderId, revision, messageId, expected, user.activeWorkspaceId)

  const saved = await statement.first<{ id: string, revision: string }>()
  if (!saved) {
    throw createError({ statusCode: 409, statusMessage: 'Le brouillon a changé. Copie ton texte avant de recharger.' })
  }
  return {
    id: saved.id, revision: saved.revision, senderId, to, subject,
    textBody: body.textBody, status: 'draft', updatedAt: now,
  }
})

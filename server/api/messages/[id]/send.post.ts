import { recipientsHash, reserveSend, type ReservedSender } from '../../../utils/mail-outbox'
import type { AccountUser } from '../../../utils/account-auth'
import type { MailStorageBindings } from '../../../utils/mail-store'
import { keepSetAsideThread } from '../../../utils/keep-set-aside-thread'
import { clearReplyLaterThread } from '../../../utils/reply-later-thread'
import { getWorkspaceUserFromContext, workspaceMessageScope, workspaceReplyDraftScope } from '../../../utils/account-auth'
import { assertProviderReceipt, confirmedDelivery, isDefiniteRefusal, type SenderConfirmation } from '../../../utils/sender-identities'

type ReplyRow = {
  draft_id: string
  to_address: string
  subject: string
  text_body: string
  status: 'draft' | 'sending'
  id: string
  message_id: string
  in_reply_to: string | null
  references_header: string | null
  sender_name: string
  sender_address: string
  envelope_from: string
  envelope_to: string
  is_outgoing: number
  folder: string
  is_reply_later: number
  mailbox_domain: string
  trashed_at: string | null
}

function encodeBase64(value: string) {
  const bytes = new TextEncoder().encode(value)
  let binary = ''
  for (let offset = 0; offset < bytes.length; offset += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(offset, Math.min(offset + 0x8000, bytes.length)))
  }
  const encoded = btoa(binary)
  return encoded.match(/.{1,76}/g)?.join('\r\n') || ''
}

function encodeHeader(value: string) {
  const words: string[] = []
  let part = ''
  let size = 0
  for (const character of value) {
    const characterSize = new TextEncoder().encode(character).length
    if (part && size + characterSize > 30) {
      words.push(`=?UTF-8?B?${btoa(String.fromCharCode(...new TextEncoder().encode(part)))}?=`)
      part = ''
      size = 0
    }
    part += character
    size += characterSize
  }
  if (part) words.push(`=?UTF-8?B?${btoa(String.fromCharCode(...new TextEncoder().encode(part)))}?=`)
  return words.join('\r\n ')
}

function storedMime(fromAddress: string, row: ReplyRow, messageId: string, sentAt: string) {
  const refs = threadReferences(row)
  const headers = [
    `From: Courrier <${fromAddress}>`,
    `To: ${row.to_address}`,
    `Subject: ${encodeHeader(row.subject)}`,
    `Date: ${new Date(sentAt).toUTCString()}`,
    `Message-ID: ${messageId}`,
    `In-Reply-To: ${row.message_id}`,
    `References: ${refs.join(' ')}`,
    'MIME-Version: 1.0',
    'Content-Type: text/plain; charset=UTF-8',
    'Content-Transfer-Encoding: base64',
  ]
  return `${headers.join('\r\n')}\r\n\r\n${encodeBase64(row.text_body)}\r\n`
}

function threadReferences(row: ReplyRow) {
  const refs = [...new Set([...(row.references_header?.match(/<[^<>]+>/g) || []), ...(row.in_reply_to?.match(/<[^<>]+>/g) || []), row.message_id])].slice(-100)
  while (refs.length > 1 && refs.join(' ').length > 1_800) refs.shift()
  return refs
}

function replySubject(subject: string) {
  const clean = subject.replace(/\s+/g, ' ').trim() || '(sans objet)'
  return /^re:/i.test(clean) ? clean : `Re: ${clean}`
}

// Opening the recipient list must not turn a reply into a free-form send.
function matchesReplyTarget(row: ReplyRow) {
  const target = row.is_outgoing ? row.envelope_to : row.sender_address || row.envelope_from
  return row.to_address.toLowerCase() === target.trim().toLowerCase()
}

export default defineEventHandler(async (event) => {
  const user = getWorkspaceUserFromContext(event)
  const bindings = event.context.cloudflare?.env as MailStorageBindings | undefined
  if (!bindings?.DB || !bindings.MAIL_STORE) {
    throw createError({ statusCode: 503, statusMessage: 'L’envoi de réponses n’est pas configuré.' })
  }
  const selection = await readBody<SenderConfirmation>(event)

  const messageId = getRouterParam(event, 'id')
  if (!messageId) throw createError({ statusCode: 400, statusMessage: 'Message manquant.' })

  const row = await bindings.DB.prepare(`
    SELECT drafts.id AS draft_id, drafts.to_address, drafts.subject, drafts.text_body, drafts.status,
      messages.id, coalesce(messages.rfc_message_id, messages.message_id) AS message_id,
      messages.in_reply_to, messages.references_header,
      messages.sender_name, messages.sender_address, messages.envelope_from, messages.envelope_to, messages.is_outgoing, messages.folder,
      messages.mailbox_domain, messages.trashed_at, messages.is_reply_later
    FROM drafts
    JOIN messages ON messages.id = drafts.reply_to_message_id
    WHERE messages.id = ?
      AND ${workspaceMessageScope('messages', user.id)}
      AND ${workspaceReplyDraftScope('drafts', user.id)}
  `).bind(messageId, user.activeWorkspaceId, user.activeWorkspaceId).first<ReplyRow>()

  if (!row) throw createError({ statusCode: 404, statusMessage: 'Brouillon introuvable.' })
  if (row.status !== 'draft') {
    throw createError({ statusCode: 409, statusMessage: 'L’état de cet envoi est incertain. Vérifie d’abord la boîte destinataire pour éviter un doublon.' })
  }
  if (row.folder === 'Screener' || row.folder === 'Trash' || row.trashed_at) {
    throw createError({ statusCode: 409, statusMessage: 'Ce message ne peut plus recevoir de réponse.' })
  }
  if (!row.text_body.trim()) throw createError({ statusCode: 400, statusMessage: 'Écris un message avant de l’envoyer.' })
  if (!/^<[^<>\s\r\n]+@[^<>\s\r\n]+>$/.test(row.message_id)) {
    throw createError({ statusCode: 409, statusMessage: 'L’identifiant de conversation ne permet pas de produire une réponse fiable.' })
  }

  const sender = await confirmedDelivery(bindings, user, selection, [row.to_address], row.mailbox_domain)
  if (sender.ownerMode === 'external' && !matchesReplyTarget(row)) {
    throw createError({ statusCode: 403, statusMessage: 'Vérifie le destinataire de cette réponse.' })
  }
  const reserved = { ...sender, recipientsHash: await recipientsHash(row) }
  const pending = await reserveSend(bindings, user, {
    kind: 'reply', draftId: row.draft_id, targetId: messageId,
    sender: reserved, delayed: selection.delayed,
    claim: revision => bindings.DB.prepare(`
      UPDATE drafts SET status = 'sending', revision = ?, updated_at = ?
      WHERE id = ? AND mailbox_domain = ? AND status = 'draft'
        AND sender_mailbox_id = ? AND coalesce(revision, id) = ?
        AND EXISTS (
          SELECT 1 FROM messages AS source WHERE source.id = drafts.reply_to_message_id
            AND source.trashed_at IS NULL AND source.folder NOT IN ('Trash', 'Screener')
        )
        AND ${workspaceReplyDraftScope('drafts', user.id)}
    `).bind(revision, new Date().toISOString(), row.draft_id, row.mailbox_domain, sender.id, sender.revision, user.activeWorkspaceId),
  })
  if (pending) return pending
  return deliverReply(bindings, user, messageId, reserved)
})

export async function deliverReply(
  bindings: MailStorageBindings, user: AccountUser, messageId: string,
  sender: ReservedSender,
) {
  const selection = { senderId: sender.id, senderAddress: sender.address, revision: sender.revision }
  const fromAddress = sender.address
  // Only the confirmed sender and revision may be claimed. Read that snapshot
  // again with the original mailbox permissions before talking to the provider.
  const claimedRow = await bindings.DB.prepare(`
    SELECT drafts.id AS draft_id, drafts.to_address, drafts.subject, drafts.text_body, drafts.status,
      messages.id, coalesce(messages.rfc_message_id, messages.message_id) AS message_id,
      messages.in_reply_to, messages.references_header,
      messages.sender_name, messages.sender_address, messages.envelope_from, messages.envelope_to, messages.is_outgoing, messages.folder,
      messages.mailbox_domain, messages.trashed_at, messages.is_reply_later
    FROM drafts
    JOIN messages ON messages.id = drafts.reply_to_message_id
    WHERE messages.id = ? AND drafts.status = 'sending' AND drafts.sender_mailbox_id = ? AND drafts.revision = ?
      AND ${workspaceMessageScope('messages', user.id)}
      AND ${workspaceReplyDraftScope('drafts', user.id)}
  `).bind(messageId, sender.id, sender.revision, user.activeWorkspaceId, user.activeWorkspaceId).first<ReplyRow>()
  if (!claimedRow) {
    throw createError({ statusCode: 409, statusMessage: 'Le brouillon a changé pendant la préparation de l’envoi.' })
  }
  const row = claimedRow
  // Only release our own revision on a definite non-delivery. A lost
  // provider receipt is not a reason to make the reply sendable again.
  const releaseReply = (revision = sender.revision) => bindings.DB.prepare(`
    UPDATE drafts SET status = 'draft', revision = ?, updated_at = ?
    WHERE id = ? AND status = 'sending' AND sender_mailbox_id = ? AND revision = ?
      AND ${workspaceReplyDraftScope('drafts', user.id)}
  `).bind(revision, new Date().toISOString(), row.draft_id, sender.id, sender.revision, user.activeWorkspaceId).run()

  if (row.trashed_at || ['Trash', 'Screener'].includes(row.folder)) {
    await releaseReply()
    throw createError({ statusCode: 409, statusMessage: 'Ce message ne peut plus recevoir de réponse.' })
  }
  if (await recipientsHash(row) !== sender.recipientsHash) {
    await releaseReply(crypto.randomUUID())
    throw createError({ statusCode: 403, statusMessage: 'Le destinataire a changé. Recharge le brouillon avant de confirmer.' })
  }
  if (!row.text_body.trim()) {
    await releaseReply()
    throw createError({ statusCode: 400, statusMessage: 'Écris un message avant de l’envoyer.' })
  }

  const current = await confirmedDelivery(bindings, user, selection, [row.to_address], row.mailbox_domain).catch(async (error) => {
    await releaseReply()
    throw error
  })
  if (current.ownerMode === 'external' && !matchesReplyTarget(row)) {
    await releaseReply()
    throw createError({ statusCode: 403, statusMessage: 'Vérifie le destinataire de cette réponse.' })
  }
  const references = threadReferences(row)
  let result: Awaited<ReturnType<SendEmail['send']>>
  try {
    result = await current.provider.send({
      from: { email: fromAddress, name: 'Courrier' },
      to: row.to_address,
      subject: replySubject(row.subject),
      text: row.text_body,
      headers: {
        'In-Reply-To': row.message_id,
        References: references.join(' '),
      },
    })
    assertProviderReceipt(result)
  } catch (error) {
    const code = typeof error === 'object' && error && 'code' in error ? String(error.code) : ''
    const refused = isDefiniteRefusal(current, code)
    if (refused) await releaseReply()
    throw createError({
      statusCode: code ? 502 : 503,
      statusMessage: refused
        ? `Le service d’envoi a refusé le message (${code}). Le brouillon est conservé.`
        : 'L’état de l’envoi est incertain. Vérifie d’abord la boîte destinataire avant tout nouvel essai.',
    })
  }

  const sentAt = new Date().toISOString()
  const id = crypto.randomUUID()
  const rawObjectKey = `messages/${id}/sent-copy.eml`
  const raw = storedMime(fromAddress, row, result.messageId, sentAt)

  try {
    await bindings.MAIL_STORE.put(rawObjectKey, raw, {
      httpMetadata: { contentType: 'message/rfc822' },
      customMetadata: { messageId: result.messageId, envelopeTo: row.to_address },
    })
    await bindings.DB.batch([
      bindings.DB.prepare(`
        INSERT INTO messages (
          id, message_id, envelope_from, envelope_to, sender_name, sender_address,
          subject, sent_at, received_at, in_reply_to, references_header, text_body,
          raw_object_key, mailbox_domain, folder, screener_state, is_read, trashed_at, is_outgoing,
          reply_source_id
        ) VALUES (?, ?, ?, ?, 'Courrier', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'cleared', 1, NULL, 1, ?)
      `).bind(
        id, result.messageId, fromAddress, row.to_address, fromAddress, replySubject(row.subject),
        sentAt, sentAt, row.message_id, references.join(' '), row.text_body, rawObjectKey, current.domain, row.folder, row.id,
      ),
      bindings.DB.prepare(`DELETE FROM drafts WHERE id = ? AND mailbox_domain = ?
        AND ${workspaceReplyDraftScope('drafts', user.id)}`)
        .bind(row.draft_id, row.mailbox_domain, user.activeWorkspaceId),
    ])
  } catch {
    // The provider accepted the email. Leave the draft locked so the user checks delivery before retrying.
    throw createError({ statusCode: 500, statusMessage: 'Le message a été accepté par le service d’envoi, mais Courrier n’a pas pu terminer son archivage. Vérifie la boîte destinataire avant de réessayer.' })
  }

  try {
    await keepSetAsideThread(bindings.DB, id, user.activeWorkspaceId, user.id)
  } catch (error) {
    console.error('[courrier] Could not keep the Set Aside thread together after sending a reply.', { id, error })
  }

  try {
    await clearReplyLaterThread(bindings.DB, id, user.activeWorkspaceId, user.id)
  } catch (error) {
    console.error('[courrier] Could not clear the Reply Later queue after sending a reply.', { id, error })
  }

  return { id, messageId: result.messageId, sentAt, folder: row.folder }
}

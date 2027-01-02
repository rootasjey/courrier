import { deliveryAddress, deliveryFingerprintInput } from '../../shared/utils/inbound-delivery.ts'
import { legacyMessageScope } from './legacy-forward-scope.ts'
import PostalMime, { type Address, type Attachment } from 'postal-mime'
import { replyReferenceOrder } from './threading.ts'
import { extractAttachmentText, isTextExtractableAttachment } from './attachment-text.ts'

export type MailStorageBindings = {
  DB: D1Database
  MAIL_STORE: R2Bucket
  EMAIL?: SendEmail
  CORRESPONDENCE?: Pick<SendEmail, 'send'>
  CORRESPONDENCE_TEST?: Pick<SendEmail, 'send'>
  COURRIER_DELIVERY_TEST_OWNER_ID?: string
  MAIL_OUTBOX?: Queue<{ jobId: string }>
  COURRIER_LEGACY_FORWARD_TO?: string
}

export type IncomingEnvelope = {
  from: string
  to: string
  // Only the Cloudflare MX handler supplies this hint, never a raw import.
  verifiedReplyParent?: string | null
}

export type ParsedEmail = Awaited<ReturnType<typeof PostalMime.parse>>

export class IncomingMailboxUnconfiguredError extends Error {
  constructor() {
    super('The incoming envelope recipient is not an active configured Courrier mailbox.')
    this.name = 'IncomingMailboxUnconfiguredError'
  }
}

export type IncomingEmailStoreResult = {
  id: string
  duplicate: boolean
  forwardingAttempt?: 'claimed' | 'skipped'
  forwardingClaimToken?: string
}

type StoredAttachmentRow = {
  id: string
  messageId: string
  filename: string
  mimeType: string
  sizeBytes: number
  objectKey: string
  contentId: string | null
  disposition: string | null
  searchText: string
  searchStatus: string
}

const MAX_MESSAGE_EXTRACTION_BYTES = 16 * 1024 * 1024

function flattenAddresses(value: Address | Address[] | undefined) {
  const addresses = value ? (Array.isArray(value) ? value : [value]) : []
  return addresses.flatMap((address) => 'group' in address && address.group
    ? address.group
    : 'address' in address && address.address
      ? [address]
      : [])
}

function attachmentBytes(content: Attachment['content']) {
  if (typeof content === 'string') return new TextEncoder().encode(content)
  if (content instanceof ArrayBuffer) return new Uint8Array(content)
  return content
}

async function sha256(value: BufferSource) {
  const digest = await crypto.subtle.digest('SHA-256', value)
  return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('')
}

export function parseIncomingEmail(rawEmail: ArrayBuffer) {
  return PostalMime.parse(rawEmail)
}

export function incomingSenderAddress(parsed: ParsedEmail, envelope: IncomingEnvelope) {
  const sender = flattenAddresses(parsed.from)[0]
  return (sender?.address || envelope.from).trim().toLocaleLowerCase('en-US')
}

async function claimLegacyForwardDelivery(
  db: D1Database,
  messageId: string,
  recipientAddress: string,
  destination: string,
  claimedAt: string,
  claimToken: string,
) {
  const leaseExpiresBefore = new Date(Date.parse(claimedAt) - 10 * 60 * 1000).toISOString()
  const result = await db.prepare(`
    UPDATE legacy_forward_deliveries
    SET destination = ?, status = 'processing', attempt_count = attempt_count + 1,
      claimed_at = ?, claim_token = ?, last_error = NULL
    WHERE message_id = ?
      AND (
        status = 'failed'
        OR (status = 'processing' AND claimed_at < ?)
      )
      AND EXISTS (
        SELECT 1
        FROM messages m
        WHERE m.id = legacy_forward_deliveries.message_id
          AND lower(trim(m.envelope_to)) = ?
          AND ${legacyMessageScope}
      )
  `).bind(destination, claimedAt, claimToken, messageId, leaseExpiresBefore, recipientAddress).run()

  return result.meta.changes === 1
}

export async function markLegacyForwardDelivery(
  db: D1Database,
  messageId: string,
  claimToken: string,
  status: 'forwarded' | 'failed',
  error?: string,
) {
  const result = await db.prepare(`
    UPDATE legacy_forward_deliveries
    SET status = ?, forwarded_at = ?, claimed_at = NULL, claim_token = NULL, last_error = ?, delivery_method = 'email_forward'
    WHERE message_id = ? AND status = 'processing' AND claim_token = ?
  `).bind(
    status,
    status === 'forwarded' ? new Date().toISOString() : null,
    error?.slice(0, 1000) ?? null,
    messageId,
    claimToken,
  ).run()

  return result.meta.changes === 1
}

async function ownsLegacyForwardClaim(
  db: D1Database,
  messageId: string,
  claimToken: string,
) {
  const claim = await db.prepare(`
    SELECT 1 AS claimed
    FROM legacy_forward_deliveries
    WHERE message_id = ? AND status = 'processing' AND claim_token = ?
  `).bind(messageId, claimToken).first<{ claimed: number }>()

  return Boolean(claim)
}

export async function isBlockedSender(
  parsed: ParsedEmail,
  envelope: IncomingEnvelope,
  bindings: Pick<MailStorageBindings, 'DB'>,
) {
  const mailboxDomain = envelope.to.trim().split('@').at(-1)?.toLocaleLowerCase('en-US') || ''
  const senderAddress = incomingSenderAddress(parsed, envelope)
  if (!mailboxDomain || !senderAddress) return false

  const blocked = await bindings.DB.prepare(`
    SELECT 1 AS blocked FROM blocked_senders
    WHERE mailbox_domain = ? AND sender_address = ?
  `).bind(mailboxDomain, senderAddress).first<{ blocked: number }>()

  return Boolean(blocked)
}

function findIncomingDelivery(db: D1Database, address: string, rfcMessageId: string) {
  return db.prepare(`
    SELECT id FROM messages
    WHERE is_outgoing = 0 AND lower(trim(envelope_to)) = ?
      AND coalesce(rfc_message_id, message_id) = ?
  `).bind(address, rfcMessageId).first<{ id: string }>()
}

// Match the same nearest parent as getThreadGrouping. For a sent message
// the local mailbox is the sender. If another mailbox received a copy of
// the reply, stop there rather than inheriting an older delivery's state.
async function linkedReplyState(db: D1Database, domain: string, address: string, references: string[]) {
  return db.prepare(`
    SELECT folder, is_set_aside, is_reply_later FROM (
      SELECT folder, is_set_aside, is_reply_later,
        lower(trim(CASE WHEN is_outgoing = 1 THEN envelope_from ELSE envelope_to END)) AS local_address
      FROM messages
      JOIN json_each(?) AS refs ON refs.value = coalesce(rfc_message_id, message_id)
      WHERE mailbox_domain = ? AND trashed_at IS NULL
        AND folder IN ('Imbox', 'The Feed', 'Paper Trail')
        AND (is_outgoing = 1 OR lower(trim(envelope_to)) = ?)
      ORDER BY refs.key, is_outgoing DESC
      LIMIT 1
    )
    WHERE local_address = ?
  `).bind(JSON.stringify(references), domain, address, address).first<{
    folder: 'Imbox' | 'The Feed' | 'Paper Trail'
    is_set_aside: number
    is_reply_later: number
  }>()
}

export async function storeIncomingEmail(
  rawEmail: ArrayBuffer,
  envelope: IncomingEnvelope,
  bindings: MailStorageBindings,
  parsedEmail?: ParsedEmail,
  legacyForwardDestination?: string,
) {
  const parsed = parsedEmail ?? await parseIncomingEmail(rawEmail)
  const recipientAddress = deliveryAddress(envelope.to)
  const mailbox = await bindings.DB.prepare(`
    SELECT mb.id, mb.workspace_id, lower(wd.domain) AS domain
    FROM mailboxes mb
    JOIN workspace_domains wd ON wd.id = mb.domain_id AND wd.workspace_id = mb.workspace_id
    JOIN workspaces w ON w.id = mb.workspace_id
    WHERE lower(mb.address) = ? AND mb.status = 'active'
      AND mb.archived_at IS NULL AND mb.deletion_started_at IS NULL
      AND wd.verification_status IN ('verified', 'legacy_unverified')
      AND w.status = 'active'
    LIMIT 1
  `).bind(recipientAddress).first<{ id: string, workspace_id: string, domain: string }>()
  if (!mailbox) {
    throw new IncomingMailboxUnconfiguredError()
  }

  const contentHash = await sha256(rawEmail)
  const rfcMessageId = parsed.messageId?.trim() || `<${contentHash}@courrier.local>`
  const existing = await findIncomingDelivery(bindings.DB, recipientAddress, rfcMessageId)

  if (existing) return storedDelivery(bindings.DB, existing.id, recipientAddress, legacyForwardDestination)

  // The same bytes delivered to two mailboxes must never share R2 keys.
  const id = await sha256(new TextEncoder().encode(deliveryFingerprintInput(recipientAddress, contentHash)))
  // The legacy UNIQUE message_id column now identifies a delivery. For new
  // rows it matches the internal ID also used by merge members and deletion.
  const messageId = id
  const rawObjectKey = `messages/${id}/original.eml`
  const sender = flattenAddresses(parsed.from)[0]
  const senderAddress = incomingSenderAddress(parsed, envelope)
  const mailboxDomain = envelope.to.trim().split('@').at(-1)?.toLocaleLowerCase('en-US') || ''
  const references = replyReferenceOrder(parsed.inReplyTo || null, parsed.references || null)
  let replyBelongsToSetAsideThread = false
  let replyLinkLookupFailed = false
  let replyLaterFolder: 'Imbox' | 'The Feed' | 'Paper Trail' | null = null

  if (references.length) {
    try {
      const parent = await linkedReplyState(bindings.DB, mailboxDomain, recipientAddress, references)
      if (parent) {
        replyBelongsToSetAsideThread = parent.folder === 'Imbox' && Boolean(parent.is_set_aside)
        if (parent.is_reply_later) replyLaterFolder = parent.folder
      }
    } catch (error) {
      replyLinkLookupFailed = true
      console.error('[courrier] Could not look up the incoming reply’s thread state.', { id, error })
    }
  }

  const sentAt = parsed.date && !Number.isNaN(Date.parse(parsed.date))
    ? new Date(parsed.date).toISOString()
    : null
  await bindings.MAIL_STORE.put(rawObjectKey, rawEmail, {
    httpMetadata: { contentType: 'message/rfc822' },
    customMetadata: { messageId, envelopeTo: envelope.to },
  })

  const attachmentRows: StoredAttachmentRow[] = []
  let extractedBytes = 0
  for (const [index, attachment] of parsed.attachments.entries()) {
    const attachmentId = `${id}-${index}`
    const objectKey = `messages/${id}/attachments/${index}`
    const content = attachmentBytes(attachment.content)
    const filename = attachment.filename || `piece-jointe-${index + 1}`
    let extracted: Awaited<ReturnType<typeof extractAttachmentText>>
    if (attachment.disposition === 'inline' || attachment.contentId) {
      extracted = { text: '', status: 'skipped' }
    } else if (!isTextExtractableAttachment(filename, attachment.mimeType)) {
      extracted = { text: '', status: 'unsupported' }
    } else {
      extractedBytes += content.byteLength
      extracted = extractedBytes <= MAX_MESSAGE_EXTRACTION_BYTES
        ? await extractAttachmentText({
          filename,
          mimeType: attachment.mimeType,
          bytes: content,
        })
        : { text: '', status: 'skipped' }
    }

    await bindings.MAIL_STORE.put(objectKey, content, {
      httpMetadata: { contentType: attachment.mimeType },
      customMetadata: {
        filename,
        messageId,
      },
    })

    attachmentRows.push({
      id: attachmentId,
      messageId: id,
      filename,
      mimeType: attachment.mimeType,
      sizeBytes: content.byteLength,
      objectKey,
      contentId: attachment.contentId || null,
      disposition: attachment.disposition || null,
      searchText: extracted.text,
      searchStatus: extracted.status,
    })
  }

  // Start the forwarding lease immediately before the D1 batch so attachment
  // extraction and R2 writes cannot make a fresh claim look stale.
  const forwardingClaimedAt = legacyForwardDestination ? new Date().toISOString() : null
  const forwardingClaimToken = legacyForwardDestination ? crypto.randomUUID() : null
  // A verified reply is the last fallback before screening. Check the sent
  // copy at insert time (after R2 writes), not by subject or sender history.
  // Outbound envelope_to is the comma-separated list of bare SMTP recipients.
  const statements = [
    bindings.DB.prepare(`
      INSERT OR IGNORE INTO messages (
        id, message_id, rfc_message_id, envelope_from, envelope_to, sender_name, sender_address,
        subject, sent_at, received_at, in_reply_to, references_header, text_body, raw_object_key,
      mailbox_domain, folder, is_set_aside, is_reply_later
      ) SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, COALESCE(
        ?,
        (SELECT folder FROM sender_rules WHERE mailbox_domain = ? AND sender_address = ?),
        (SELECT parent.folder FROM messages parent
          WHERE parent.message_id = ? AND parent.is_outgoing = 1
            AND parent.mailbox_domain = ? AND lower(trim(parent.envelope_from)) = ?
            AND parent.trashed_at IS NULL AND parent.folder IN ('Imbox', 'The Feed', 'Paper Trail')
            AND instr(',' || lower(replace(trim(parent.envelope_to), ', ', ',')) || ',', ',' || ? || ',') > 0),
        'Screener'
      ), ?, ?
      WHERE EXISTS (
        SELECT 1 FROM mailboxes mb
        WHERE mb.id = ? AND mb.workspace_id = ? AND mb.status = 'active'
          AND mb.archived_at IS NULL AND mb.deletion_started_at IS NULL
      )
    `).bind(
      id,
      messageId,
      rfcMessageId,
      envelope.from,
      recipientAddress,
      sender?.name || '',
      senderAddress,
      parsed.subject?.trim() || '(sans objet)',
      sentAt,
      new Date().toISOString(),
      parsed.inReplyTo || null,
      parsed.references || null,
      parsed.text || '',
      rawObjectKey,
      mailboxDomain,
      replyLaterFolder ?? (replyBelongsToSetAsideThread || replyLinkLookupFailed ? 'Imbox' : null),
      mailboxDomain,
      senderAddress,
      envelope.verifiedReplyParent ?? null,
      mailboxDomain,
      recipientAddress,
      senderAddress,
      replyBelongsToSetAsideThread ? 1 : 0,
      replyLaterFolder ? 1 : 0,
      mailbox.id,
      mailbox.workspace_id,
    ),
    ...attachmentRows.map(attachment => bindings.DB.prepare(`
      INSERT OR IGNORE INTO attachments (
        id, message_id, filename, mime_type, size_bytes, object_key, content_id, disposition,
        search_text, search_status
      ) SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
      WHERE EXISTS (
        SELECT 1 FROM messages WHERE id = ? AND message_id = ?
      )
    `).bind(
      attachment.id,
      attachment.messageId,
      attachment.filename,
      attachment.mimeType,
      attachment.sizeBytes,
      attachment.objectKey,
      attachment.contentId,
      attachment.disposition,
      attachment.searchText,
      attachment.searchStatus,
      id,
      messageId,
    )),
    ...(legacyForwardDestination && forwardingClaimedAt && forwardingClaimToken ? [bindings.DB.prepare(`
      INSERT OR IGNORE INTO legacy_forward_deliveries (
        message_id, destination, status, attempt_count, claimed_at, claim_token, created_at
      )
      SELECT ?, ?, 'processing', 1, ?, ?, ?
      WHERE EXISTS (
        SELECT 1 FROM messages m
        WHERE m.id = ? AND m.message_id = ?
          AND lower(trim(m.envelope_to)) = ? AND ${legacyMessageScope}
      )
    `).bind(id, legacyForwardDestination, forwardingClaimedAt, forwardingClaimToken, forwardingClaimedAt, id, messageId, recipientAddress)] : []),
  ]

  const results = await bindings.DB.batch(statements)
  if (results[0]?.meta?.changes !== 1) {
    const existingMessage = await findIncomingDelivery(bindings.DB, recipientAddress, rfcMessageId)

    if (existingMessage) {
      // Different raw deliveries can share a Message-ID. Once D1 confirms
      // another row won the race, remove only this delivery's unique R2 keys.
      if (existingMessage.id !== id) {
        const orphanedKeys = [rawObjectKey, ...attachmentRows.map(attachment => attachment.objectKey)]
        await Promise.all(orphanedKeys.map(async key => {
          try {
            await bindings.MAIL_STORE.delete(key)
          } catch (error) {
            console.error('[courrier] Could not remove an R2 object from a duplicate delivery.', { key, error })
          }
        }))
      }

      return storedDelivery(
        bindings.DB,
        existingMessage.id,
        recipientAddress,
        legacyForwardDestination,
        existingMessage.id === id ? forwardingClaimToken : null,
      )
    } else {
      // R2 writes happen before the guarded D1 insert so a mailbox archived
      // during MIME parsing cannot leave orphaned objects behind.
      await Promise.all([rawObjectKey, ...attachmentRows.map(attachment => attachment.objectKey)].map(async (key) => {
        try {
          await bindings.MAIL_STORE.delete(key)
        } catch (error) {
          console.error('[courrier] Could not remove an R2 object after the mailbox became unavailable.', { key, error })
        }
      }))
      throw new Error('D1 did not store the incoming email and no existing Message-ID was found.')
    }
  }

  if (!legacyForwardDestination || !forwardingClaimToken) return { id, duplicate: false }

  // The message can win while the conditional delivery insert is skipped.
  if (results.at(-1)?.meta?.changes !== 1) {
    return storedDelivery(bindings.DB, id, recipientAddress, legacyForwardDestination, forwardingClaimToken, true)
  }
  return { id, duplicate: false, forwardingAttempt: 'claimed', forwardingClaimToken }
}

// A message is already durable here. A tracking failure must not look like
// a storage failure to the handler: that could send a second, untracked copy.
async function storedDelivery(
  db: D1Database,
  id: string,
  recipientAddress: string,
  destination?: string,
  batchToken?: string | null,
  inserted = false,
): Promise<IncomingEmailStoreResult> {
  const duplicate = !inserted
  if (!destination) return { id, duplicate }

  try {
    if (batchToken && await ownsLegacyForwardClaim(db, id, batchToken)) {
      return { id, duplicate: false, forwardingAttempt: 'claimed', forwardingClaimToken: batchToken }
    }

    if (!inserted) {
      const token = crypto.randomUUID()
      const claimed = await claimLegacyForwardDelivery(
        db,
        id,
        recipientAddress,
        destination,
        new Date().toISOString(),
        token,
      )
      if (claimed) return { id, duplicate, forwardingAttempt: 'claimed', forwardingClaimToken: token }
    }
  } catch {
    console.error('[courrier] Stored message; could not confirm the forwarding claim.', id)
  }
  return { id, duplicate, forwardingAttempt: 'skipped' }
}

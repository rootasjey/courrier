import type { MailStorageBindings } from '../utils/mail-store'
import { getThreadGrouping, threadDeliveryColumns, type ManualThreadMergeMember } from '../utils/threading'
import { getWorkspaceUserFromContext, workspaceDomainScope, workspaceMessageScope } from '../utils/account-auth'

type MessageRow = {
  rfc_message_id: string | null
  reply_source_id: string | null
  thread_mailbox: string
  id: string
  envelope_from: string
  envelope_to: string
  sender_name: string
  sender_address: string
  subject: string
  folder: 'Imbox' | 'The Feed' | 'Paper Trail' | 'Screener'
  screener_state: 'pending' | 'cleared' | 'blocked'
  trashed_at: string | null
  has_sender_rule: number
  is_read: number
  is_set_aside: number
  is_reply_later: number
  sent_at: string | null
  received_at: string
  preview_source: string
  raw_object_key: string
  message_id: string
  in_reply_to: string | null
  references_header: string | null
  mailbox_domain: string
  is_outgoing: number
  sender_rule_folder: 'Imbox' | 'The Feed' | 'Paper Trail' | null
  is_blocked_sender: number
}

type MessageContentRow = {
  id: string
  text_body: string
  html_body: string
}

type AttachmentRow = {
  id: string
  filename: string
  mime_type: string
  size_bytes: number
}

type MessageTagRow = { message_id: string, id: string, name: string, color: string }

export default defineEventHandler(async (event) => {
  const user = getWorkspaceUserFromContext(event)
  const params = getQuery(event)
  const includeBody = params.includeBody === 'true' || params.includeBody === '1'
  const requestedThreadId = typeof params.threadId === 'string' ? params.threadId.trim() : ''
  if (includeBody && !requestedThreadId) {
    throw createError({ statusCode: 400, statusMessage: 'Un identifiant de fil est requis pour charger son contenu.' })
  }

  const bindings = event.context.cloudflare?.env as MailStorageBindings | undefined
  if (!bindings?.DB) {
    throw createError({ statusCode: 503, statusMessage: 'Le stockage local des emails n’est pas prêt.' })
  }

  const [messageResult, mergeResult, subjectResult, tagResult] = await Promise.all([
    bindings.DB.prepare(`
    SELECT messages.id, messages.envelope_from, messages.envelope_to,
      messages.sender_name, messages.sender_address, messages.subject,
      messages.sent_at, messages.received_at, substr(messages.text_body, 1, 512) AS preview_source, messages.is_read, messages.trashed_at,
      messages.raw_object_key, messages.folder, messages.screener_state, ${threadDeliveryColumns},
      messages.in_reply_to, messages.references_header, messages.mailbox_domain,
      messages.is_set_aside, messages.is_reply_later,
      CASE WHEN sender_rules.sender_address IS NULL THEN 0 ELSE 1 END AS has_sender_rule,
      sender_rules.folder AS sender_rule_folder,
      CASE WHEN blocked_senders.sender_address IS NULL THEN 0 ELSE 1 END AS is_blocked_sender
    FROM messages
    LEFT JOIN sender_rules
      ON sender_rules.mailbox_domain = messages.mailbox_domain
      AND sender_rules.sender_address = lower(trim(messages.sender_address))
      AND ${workspaceDomainScope('sender_rules.mailbox_domain', user.id)}
    LEFT JOIN blocked_senders
      ON blocked_senders.mailbox_domain = messages.mailbox_domain
      AND blocked_senders.sender_address = lower(trim(messages.sender_address))
      AND ${workspaceDomainScope('blocked_senders.mailbox_domain', user.id)}
    WHERE ${workspaceMessageScope('messages', user.id)}
    ORDER BY COALESCE(messages.sent_at, messages.received_at) DESC
  `).bind(user.activeWorkspaceId, user.activeWorkspaceId, user.activeWorkspaceId).all<MessageRow>(),
    bindings.DB.prepare(`
      SELECT thread_merge_members.merge_id, thread_merges.mailbox_domain,
        thread_merges.folder, thread_merge_members.root_message_id
      FROM thread_merge_members
      JOIN thread_merges ON thread_merges.id = thread_merge_members.merge_id
      WHERE ${workspaceDomainScope('thread_merges.mailbox_domain', user.id)}
    `).bind(user.activeWorkspaceId).all<ManualThreadMergeMember>(),
    bindings.DB.prepare(`
      SELECT mailbox_domain, thread_id, subject FROM thread_subject_overrides
      WHERE ${workspaceDomainScope('thread_subject_overrides.mailbox_domain', user.id)}
    `).bind(user.activeWorkspaceId).all<{ mailbox_domain: string, thread_id: string, subject: string }>(),
    bindings.DB.prepare(`
      SELECT message_tags.message_id, workspace_tags.id, workspace_tags.name, workspace_tags.color
      FROM message_tags
      JOIN workspace_tags ON workspace_tags.id = message_tags.tag_id
      JOIN messages ON messages.id = message_tags.message_id
      WHERE workspace_tags.workspace_id = ? AND ${workspaceMessageScope('messages', user.id)}
      ORDER BY workspace_tags.name COLLATE NOCASE ASC
    `).bind(user.activeWorkspaceId, user.activeWorkspaceId).all<MessageTagRow>(),
  ])
  const results = messageResult.results
  const { threadIds, manualMergeIds } = getThreadGrouping(results, mergeResult.results)
  // Exclude the Screener before linking conversations, not just when loading
  // bodies: a held reply must not bridge two otherwise separate threads.
  // It keeps its own folder-scoped threadId until it is actually classified.
  const conversationGrouping = getThreadGrouping(
    results
      .filter(message => message.folder !== 'Screener')
      .map(message => ({ ...message, mailbox_domain: '__all_accessible_domains__', folder: '__all_accessible_messages__' })),
    mergeResult.results
      .filter(merge => merge.folder !== 'Screener')
      .map(merge => ({ ...merge, mailbox_domain: '__all_accessible_domains__', folder: '__all_accessible_messages__' })),
  )
  const threadRouteIds = new Map<string, string>()
  const messagesById = new Map(results.map(message => [message.id, message]))

  for (const message of results) {
    const threadRoot = threadIds.get(message.id) || message.id
    const existingMessage = messagesById.get(threadRouteIds.get(threadRoot) ?? '')
    const timestamp = new Date(message.sent_at || message.received_at).getTime()
    const existingTimestamp = existingMessage
      ? new Date(existingMessage.sent_at || existingMessage.received_at).getTime()
      : Number.POSITIVE_INFINITY

    if (timestamp < existingTimestamp) threadRouteIds.set(threadRoot, message.id)
  }

  const subjectOverrides = new Map(subjectResult.results.map(override => [
    `${override.mailbox_domain}\u0000${override.thread_id}`,
    override.subject,
  ]))
  const tagsByMessage = new Map<string, { id: string, name: string, color: string }[]>()
  for (const tag of tagResult.results) {
    const tags = tagsByMessage.get(tag.message_id) ?? []
    tags.push({ id: tag.id, name: tag.name, color: tag.color })
    tagsByMessage.set(tag.message_id, tags)
  }

  const requestedRouteMessage = results.find((message) => {
    const threadRoot = threadIds.get(message.id) || message.id
    return threadRouteIds.get(threadRoot) === requestedThreadId
  })
  const requestedConversationId = requestedRouteMessage
    ? conversationGrouping.threadIds.get(requestedRouteMessage.id)
    : undefined
  const includeFullThread = params.fullThread === 'true' || params.fullThread === '1'
  const requestedMessages = includeBody
    ? results.filter((message) => {
        if (includeFullThread && requestedConversationId) {
          return conversationGrouping.threadIds.get(message.id) === requestedConversationId
        }
        const threadRoot = threadIds.get(message.id) || message.id
        return threadRouteIds.get(threadRoot) === requestedThreadId
      })
    : results
  const messageContentById = new Map<string, MessageContentRow>()
  if (includeBody && requestedMessages.length) {
    const contentResult = await bindings.DB.prepare(`
      SELECT id, text_body, html_body
      FROM messages
      WHERE id IN (${requestedMessages.map(() => '?').join(', ')})
        AND ${workspaceMessageScope('messages', user.id)}
    `).bind(...requestedMessages.map(message => message.id), user.activeWorkspaceId).all<MessageContentRow>()
    for (const content of contentResult.results) messageContentById.set(content.id, content)
  }

  return Promise.all(requestedMessages.map(async (message) => {
    const threadId = threadRouteIds.get(threadIds.get(message.id) || message.id) || message.id
    const attachmentResult = await bindings.DB.prepare(`
      SELECT id, filename, mime_type, size_bytes
      FROM attachments
      WHERE message_id = ?
      ORDER BY filename COLLATE NOCASE
    `).bind(message.id).all<AttachmentRow>()

    return {
      id: message.id,
      threadId,
      conversationId: conversationGrouping.threadIds.get(message.id) || threadId,
      threadSubject: subjectOverrides.get(`${message.mailbox_domain}\u0000${threadId}`) ?? null,
      manualMergeIds: manualMergeIds.get(message.id) ?? [],
      tags: tagsByMessage.get(message.id) ?? [],
      sender: message.sender_name || message.sender_address || message.envelope_from,
      address: message.sender_address || message.envelope_from,
      recipient: message.is_outgoing ? message.envelope_to : '',
      recipientAddress: message.is_outgoing ? '' : message.envelope_to.trim().toLocaleLowerCase('en-US'),
      mailboxAddress: (message.is_outgoing ? message.envelope_from : message.envelope_to).trim().toLocaleLowerCase('en-US'),
      isOutgoing: Boolean(message.is_outgoing),
      mailboxDomain: message.mailbox_domain,
      subject: message.subject,
      preview: message.preview_source.replace(/\s+/g, ' ').trim().slice(0, 180),
      ...(includeBody ? {
        body: messageContentById.get(message.id)?.text_body ?? '',
        htmlBody: messageContentById.get(message.id)?.html_body || '',
      } : {}),
      timestamp: new Date(message.sent_at || message.received_at).toISOString(),
      date: new Intl.DateTimeFormat('fr-FR', {
        hour: '2-digit',
        minute: '2-digit',
        timeZone: 'Europe/Paris',
      }).format(new Date(message.sent_at || message.received_at)),
      folder: message.trashed_at ? 'Trash' : message.folder,
      screenerState: message.screener_state,
      hasSenderRule: Boolean(message.has_sender_rule),
      senderRuleFolder: message.sender_rule_folder,
      isBlockedSender: Boolean(message.is_blocked_sender),
      isRead: Boolean(message.is_read),
      isSetAside: Boolean(message.is_set_aside),
      isReplyLater: Boolean(message.is_reply_later),
      initials: (message.sender_name || message.sender_address || message.envelope_from)
        .split(/[\s@._-]+/)
        .filter(Boolean)
        .slice(0, 2)
        .map(part => part[0]?.toLocaleUpperCase('fr'))
        .join('') || '??',
      color: ['terracotta', 'blue', 'green', 'gold'][Number.parseInt(message.id.slice(0, 2), 16) % 4],
      attachments: attachmentResult.results.map(attachment => ({
        id: attachment.id,
        filename: attachment.filename,
        mimeType: attachment.mime_type,
        sizeBytes: attachment.size_bytes,
      })),
    }
  }))
})

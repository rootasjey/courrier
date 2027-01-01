// Include the local side of the SMTP envelope in every thread query.
// A message received by two mailboxes has two independent thread histories.
export const threadDeliveryColumns = `
  messages.message_id, messages.rfc_message_id, messages.reply_source_id, messages.is_outgoing,
  lower(trim(CASE WHEN messages.is_outgoing = 1
    THEN messages.envelope_from ELSE messages.envelope_to END)) AS thread_mailbox`

export type ThreadableMessage = {
  id: string
  message_id: string
  rfc_message_id: string | null
  thread_mailbox: string
  reply_source_id: string | null
  is_outgoing: number
  mailbox_domain: string
  folder: string
  in_reply_to: string | null
  references_header: string | null
}

export type ManualThreadMergeMember = {
  merge_id: string
  mailbox_domain: string
  folder: string
  root_message_id: string
}

export function messageReferences(value: string | null) {
  if (!value) return []

  const bracketed = value.match(/<[^<>]+>/g)
  const candidates = bracketed?.length ? bracketed : value.trim().split(/\s+/)

  return [...new Set(candidates.map(id => id.trim()).filter(Boolean))]
}

// A real, immediate parent takes precedence over older copies in References.
export function replyReferenceOrder(inReplyTo: string | null, referencesHeader: string | null) {
  return [...new Set([...messageReferences(inReplyTo), ...messageReferences(referencesHeader).reverse()])]
}

function node(mailboxDomain: string, folder: string, messageId: string) {
  return `${mailboxDomain.toLocaleLowerCase('en-US')}\u0000${folder}\u0000${messageId}`
}

// Older Courrier versions used the first RFC ancestor as a merge key even
// when that ancestor had never arrived. Only legacy rows can identify the
// original thread. A later delivery in a different mailbox is not evidence.
export function resolveLegacyMergeMembers(messages: ThreadableMessage[], members: ManualThreadMergeMember[]) {
  if (!members.length) return members

  const stored = new Set(messages.map(message => message.message_id))
  const missing = new Set(members.map(member => member.root_message_id).filter(id => !stored.has(id)))
  if (!missing.size) return members

  const anchors = new Map<string, ThreadableMessage | null>()
  for (const message of messages) {
    if (message.rfc_message_id != null || message.reply_source_id != null) continue
    for (const ref of [...messageReferences(message.references_header), ...messageReferences(message.in_reply_to)]) {
      if (!missing.has(ref)) continue
      const key = node(message.mailbox_domain, message.folder, ref)
      const current = anchors.get(key)
      if (current === null) continue
      if (current && current.thread_mailbox !== message.thread_mailbox) anchors.set(key, null)
      else if (!current || current.message_id > message.message_id) anchors.set(key, message)
    }
  }

  return members.map((member) => {
    const source = anchors.get(node(member.mailbox_domain, member.folder, member.root_message_id))
    return source ? { ...member, root_message_id: source.message_id } : member
  })
}

/** Group messages by RFC reply headers and optional reversible manual merges. */
export function getThreadGrouping(
  messages: ThreadableMessage[],
  manualMerges: ManualThreadMergeMember[] = [],
) {
  const parent = new Map<string, string>()

  function find(id: string): string {
    const current = parent.get(id)
    if (!current) {
      parent.set(id, id)
      return id
    }
    if (current === id) return id

    const root = find(current)
    parent.set(id, root)
    return root
  }

  function union(firstMessageId: string, secondMessageId: string) {
    const firstRoot = find(firstMessageId)
    const secondRoot = find(secondMessageId)
    if (firstRoot !== secondRoot) parent.set(secondRoot, firstRoot)
  }

  // Resolve wire IDs within the recipient mailbox. Use stored delivery keys
  // for roots so manual merges survive export/restore and remain reversible.
  const deliveryByReference = new Map<string, string>()
  const outgoingReferences = new Set<string>()
  const missingAncestors = new Map<string, string>()
  const byId = new Map(messages.map(message => [message.id, message]))

  function lookupKey(message: ThreadableMessage, reference: string) {
    return JSON.stringify([message.thread_mailbox, message.folder, reference])
  }

  for (const message of messages) {
    const key = lookupKey(message, message.rfc_message_id ?? message.message_id)
    if (!deliveryByReference.has(key) || message.is_outgoing) deliveryByReference.set(key, message.message_id)
    if (message.is_outgoing) outgoingReferences.add(node(message.mailbox_domain, message.folder, message.message_id))

    // Replies can be sent from a different identity. Only join the exact
    // selected delivery, never a sibling with the same wire Message-ID.
    if (message.is_outgoing && message.in_reply_to) {
      const source = message.reply_source_id && byId.get(message.reply_source_id)
      if (!source || source.mailbox_domain !== message.mailbox_domain || source.folder !== message.folder) continue
      if ((source.rfc_message_id ?? source.message_id) !== message.in_reply_to) continue

      union(
        node(source.mailbox_domain, source.folder, source.message_id),
        node(message.mailbox_domain, message.folder, message.message_id),
      )
    }
  }

  for (const message of messages) {
    const scope = { mailboxDomain: message.mailbox_domain, folder: message.folder }
    const ownId = node(scope.mailboxDomain, scope.folder, message.message_id)
    find(ownId)
    if (message.is_outgoing) continue

    const references = replyReferenceOrder(message.in_reply_to, message.references_header)
    for (const reference of references) {
      const key = lookupKey(message, reference)
      const referenced = deliveryByReference.get(key)
      if (referenced) {
        union(node(scope.mailboxDomain, scope.folder, referenced), ownId)
        break
      }

      // A copy received at a different address must not follow a sent
      // reply back into the original thread through an older reference.
      if (outgoingReferences.has(node(scope.mailboxDomain, scope.folder, reference))) break

      const sibling = missingAncestors.get(key)
      if (sibling) union(sibling, ownId)
      else missingAncestors.set(key, ownId)
    }
  }

  const membersByMerge = new Map<string, string[]>()
  const resolvedMergeMembers = resolveLegacyMergeMembers(messages, manualMerges)
  for (const member of resolvedMergeMembers) {
    const members = membersByMerge.get(member.merge_id) ?? []
    members.push(node(member.mailbox_domain, member.folder, member.root_message_id))
    membersByMerge.set(member.merge_id, members)
  }

  for (const members of membersByMerge.values()) {
    const [first, ...rest] = members
    if (!first) continue
    for (const member of rest) union(first, member)
  }

  const mergeIdsByRoot = new Map<string, Set<string>>()
  for (const [mergeId, members] of membersByMerge) {
    for (const member of members) {
      const root = find(member)
      const mergeIds = mergeIdsByRoot.get(root) ?? new Set<string>()
      mergeIds.add(mergeId)
      mergeIdsByRoot.set(root, mergeIds)
    }
  }

  const threadIds = new Map<string, string>()
  const manualMergeIds = new Map<string, string[]>()
  for (const message of messages) {
    const root = find(node(message.mailbox_domain, message.folder, message.message_id))
    threadIds.set(message.id, root)
    manualMergeIds.set(message.id, [...(mergeIdsByRoot.get(root) ?? [])])
  }

  return { threadIds, manualMergeIds, resolvedMergeMembers }
}

/** Keep the original helper API for consumers that do not need merge metadata. */
export function getThreadIds(messages: ThreadableMessage[]) {
  return getThreadGrouping(messages).threadIds
}

export function messageIdFromThreadRoot(threadRoot: string) {
  return threadRoot.slice(threadRoot.lastIndexOf('\u0000') + 1)
}

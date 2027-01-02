import type { SenderIdentity, SenderOptions } from '../../shared/utils/sender-identity'
import type { AccountUser } from './account-auth'
import type { MailStorageBindings } from './mail-store'
import { isValidContactAddress } from './contact-access'

type SenderRow = SenderIdentity & {
  domain: string
  transport: 'pilot' | 'correspondence'
  is_primary: number
  ownerMode?: 'pair' | 'external'
}

// The temporary delivery test is stricter than two independent Cloudflare
// allowlists: each sender may only reach the other controlled mailbox.
function testRecipient(address: string) {
  if (address === 'hello@courrier.day') return 'jeremie@corpinot.cc'
  if (address === 'jeremie@corpinot.cc') return 'hello@courrier.day'
}

// A partial configuration must never restore the historical pilot.
export function ownerPolicyConfigured(env: MailStorageBindings) {
  return env.COURRIER_DELIVERY_TEST_OWNER_ID !== undefined || env.COURRIER_EXTERNAL_RECIPIENTS !== undefined
}

// Neither the binding alone nor a client-supplied value can lift the restriction.
function ownerTransport(env: MailStorageBindings) {
  if (env.COURRIER_ENVIRONMENT === 'preview') return
  if (env.COURRIER_EXTERNAL_RECIPIENTS === undefined) {
    return { mode: 'pair', provider: env.CORRESPONDENCE_TEST } as const
  }
  if (env.COURRIER_EXTERNAL_RECIPIENTS === 'enabled') {
    return { mode: 'external', provider: env.CORRESPONDENCE_EXTERNAL } as const
  }
}

// EMAIL is restricted to the original pilot. ACCOUNT_EMAIL is not a mailbox.
function transportFor(env: MailStorageBindings, workspaceId: string, row: SenderRow) {
  if (ownerPolicyConfigured(env)) {
    const transport = ownerTransport(env)
    if (row.transport !== 'correspondence' || !testRecipient(row.address) || row.ownerMode !== transport?.mode) return
    return transport?.provider
  }
  if (row.transport === 'pilot' && workspaceId === 'legacy-courrier-workspace'
    && row.address === 'courrier-test@verbatims.cc') return env.EMAIL
  if (!env.CORRESPONDENCE_TEST && !env.CORRESPONDENCE_EXTERNAL
    && row.transport === 'correspondence' && row.address !== 'courrier-test@verbatims.cc') {
    return env.CORRESPONDENCE
  }
}

const activeSenderScope = `
  FROM mailbox_senders ms
  JOIN mailboxes mb ON mb.id = ms.mailbox_id AND mb.workspace_id = ms.workspace_id
    AND lower(ms.address) = lower(mb.address)
  JOIN workspace_domains wd ON wd.id = mb.domain_id AND wd.workspace_id = ms.workspace_id
    AND wd.verification_status = 'verified'
  JOIN workspaces w ON w.id = ms.workspace_id AND w.status = 'active'
  JOIN mailbox_access_grants g ON g.mailbox_id = mb.id AND g.workspace_id = ms.workspace_id
    AND g.status = 'active'
  JOIN workspace_memberships wm ON wm.workspace_id = ms.workspace_id AND wm.user_id = g.user_id
    AND wm.status = 'active'
  JOIN users u ON u.id = g.user_id AND u.status = 'active'
  JOIN role_permissions rp ON rp.role = wm.role AND rp.permission = 'mail.send'
  WHERE mb.status = 'active'
    AND mb.archived_at IS NULL AND mb.deletion_started_at IS NULL
`

export const eligibleSenderScope = `
  ${activeSenderScope}
    AND ms.workspace_id = ? AND g.user_id = ?
`

async function ownerSenders(env: MailStorageBindings, user: AccountUser): Promise<SenderRow[]> {
  const ownerId = env.COURRIER_DELIVERY_TEST_OWNER_ID
  const delivery = ownerTransport(env)
  if (!ownerId || ownerId !== user.id || typeof delivery?.provider?.send !== 'function') return []
  if (!/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(ownerId)) return []

  // Both modes have the same scope. Check it in one D1 snapshot, even for
  // replies and queued sends. A new read grant must not confer sending rights.
  const { results } = await env.DB.prepare(`
    SELECT mb.id, lower(mb.address) AS address, lower(wd.domain) AS domain,
      ms.transport, ms.workspace_id, EXISTS (SELECT 1 FROM workspace_primary_senders p
        WHERE p.workspace_id = ms.workspace_id AND p.mailbox_id = ms.mailbox_id) AS is_primary
    ${activeSenderScope}
      AND ms.transport = 'correspondence' AND g.user_id = ? AND wm.role = 'owner'
      AND EXISTS (SELECT 1 FROM platform_admins a WHERE a.user_id = g.user_id)
      AND NOT EXISTS (
        SELECT 1 FROM mailbox_access_grants other
        WHERE other.workspace_id = g.workspace_id AND other.mailbox_id = g.mailbox_id
          AND other.user_id <> g.user_id AND other.status = 'active'
      )
      AND (
        (mb.address = 'hello@courrier.day' AND wd.domain = 'courrier.day' AND w.name = 'Courrier')
        OR (mb.address = 'jeremie@corpinot.cc' AND wd.domain = 'corpinot.cc' AND w.id = 'legacy-courrier-workspace')
      )
  `).bind(ownerId).all<SenderRow & { workspace_id: string }>()

  const [first, second] = results
  if (results.length !== 2 || !first || !second || first.workspace_id === second.workspace_id) return []
  const local = results.find(row => row.workspace_id === user.activeWorkspaceId)
  if (!local) return []
  const { id, address, domain, transport, is_primary } = local
  return [{ id, address, domain, transport, is_primary, ownerMode: delivery.mode }]
}

export async function allowedSenders(env: MailStorageBindings, user: AccountUser) {
  if (ownerPolicyConfigured(env)) return ownerSenders(env, user)

  const { results } = await env.DB.prepare(`
    SELECT mb.id, lower(mb.address) AS address, lower(wd.domain) AS domain, ms.transport,
      EXISTS (SELECT 1 FROM workspace_primary_senders p
        WHERE p.workspace_id = ms.workspace_id AND p.mailbox_id = ms.mailbox_id) AS is_primary
    ${eligibleSenderScope}
    ORDER BY is_primary DESC, mb.address COLLATE NOCASE
  `).bind(user.activeWorkspaceId, user.id).all<SenderRow>()

  return results.filter(row => /^[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z0-9-]+$/.test(row.address)
    && row.address.split('@')[1] === row.domain
    && typeof transportFor(env, user.activeWorkspaceId, row)?.send === 'function')
}

export function senderOptions(rows: SenderRow[], reply?: { address: string, domain: string }): SenderOptions {
  // Thread identities are local to a domain. Never substitute the primary
  // address when the original mailbox cannot send, even for a hidden copy.
  const available = reply ? rows.filter(row => row.domain === reply.domain.toLowerCase()) : rows
  const primaryId = available.find(row => row.is_primary)?.id ?? null
  // New messages and forwards can autosave without promoting a temporary
  // identity to the workspace default. Existing drafts keep their own sender.
  const locked = available.length === 1 && available[0]?.ownerMode ? available[0] : null
  return {
    senders: available.map(({ id, address }) => ({ id, address })),
    ...(locked ? { primaryLocked: true } : {}),
    primaryId,
    suggestedId: reply
      ? available.find(row => row.address === reply.address.trim().toLowerCase())?.id ?? null
      : locked?.id ?? primaryId,
  }
}

export async function requireSender(
  env: MailStorageBindings,
  user: AccountUser,
  senderId: unknown,
  domain?: string,
) {
  const rows = await allowedSenders(env, user)
  const sender = senderId === undefined && domain === undefined
    ? rows.find(row => row.is_primary)
    : rows.find(row => row.id === senderId)
  if (!sender || (domain !== undefined && sender.domain !== domain.toLowerCase())) {
    throw createError({ statusCode: 403, statusMessage: 'Cette adresse d’envoi est indisponible pour cet espace.' })
  }
  const provider = transportFor(env, user.activeWorkspaceId, sender)
  if (typeof provider?.send !== 'function') {
    throw createError({ statusCode: 403, statusMessage: 'Ce service d’envoi est indisponible.' })
  }
  return { ...sender, provider }
}

export function assertProviderReceipt(result: { messageId: string }) {
  // Never save a malformed provider reference into a raw message or allow
  // an automatic retry if the transport may already have accepted the send.
  if (!result || typeof result.messageId !== 'string' || /[\r\n]/.test(result.messageId)
    || !/^<[^<>\s]+@[^<>\s]+>$/.test(result.messageId)) {
    throw new Error('Invalid mail provider receipt')
  }
}

export type SenderConfirmation = {
  delayed?: boolean
  senderId?: unknown
  senderAddress?: unknown
  revision?: unknown
  attachmentIds?: unknown
}

export async function confirmedSender(env: MailStorageBindings, user: AccountUser, body: SenderConfirmation | undefined, domain?: string) {
  if (!body || typeof body.senderId !== 'string' || typeof body.senderAddress !== 'string'
    || typeof body.revision !== 'string' || !body.revision) {
    throw createError({ statusCode: 409, statusMessage: 'Vérifie le brouillon et confirme son expéditeur.' })
  }
  const sender = await requireSender(env, user, body.senderId, domain)
  if (sender.address !== body.senderAddress) {
    throw createError({ statusCode: 409, statusMessage: 'L’adresse d’envoi a changé. Recharge le brouillon.' })
  }
  return { ...sender, revision: body.revision }
}

export function assertAllowedRecipients(sender: SenderRow, recipients: string[]) {
  if (sender.ownerMode === 'external' && (!recipients.length
    || recipients.some(address => !isValidContactAddress(address) || /[\u0000-\u001f\u007f]/u.test(address)))) {
    throw createError({ statusCode: 400, statusMessage: 'Vérifie les adresses des destinataires.' })
  }
  if (sender.ownerMode !== 'pair') return

  const target = testRecipient(sender.address)
  if (!target || !recipients.length || recipients.some(address => address.toLowerCase() !== target)) {
    throw createError({
      statusCode: 403,
      statusMessage: 'Envoi de test limité à l’autre adresse autorisée. Vérifie les champs À, Cc et Cci.',
    })
  }
}

// Use the envelope read from D1, never a recipient list from the confirmation.
export async function confirmedDelivery(
  env: MailStorageBindings, user: AccountUser, body: SenderConfirmation | undefined,
  recipients: string[], domain?: string,
) {
  const sender = await confirmedSender(env, user, body, domain)
  assertAllowedRecipients(sender, recipients)
  return sender
}

export function isDefiniteRefusal(sender: SenderRow, code: string) {
  if (sender.transport === 'pilot') {
    return !!code && !['E_INTERNAL_SERVER_ERROR', 'E_RATE_LIMIT_EXCEEDED', 'E_DELIVERY_FAILED'].includes(code)
  }
  return !!sender.ownerMode && ['E_RECIPIENT_NOT_ALLOWED', 'E_SENDER_NOT_VERIFIED'].includes(code)
}

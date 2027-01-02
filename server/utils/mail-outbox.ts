import type { AccountUser } from './account-auth'
import type { MailStorageBindings } from './mail-store'

export const undoMs = 10_000
type Kind = 'reply' | 'message'

export type ReservedSender = {
  id: string
  address: string
  revision: string
  recipientsHash: string
}

// Pin each field separately, including blind copies, without retaining any
// recipient addresses in the outbox once the draft has been sent.
export async function recipientsHash(row: { to_address: string, cc_address?: string, bcc_address?: string }) {
  const fields = JSON.stringify([row.to_address, row.cc_address ?? '', row.bcc_address ?? ''])
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(fields))
  return btoa(String.fromCharCode(...new Uint8Array(digest)))
}

export type MailJob = {
  id: string
  workspace_id: string
  user_id: string
  kind: Kind
  draft_id: string
  target_id: string
  sender_id: string
  sender_address: string
  recipients_hash: string
  due_at: number
  state: 'pending' | 'dispatching' | 'cancelled' | 'sent' | 'failed' | 'uncertain'
  result: string | null
}

type Reservation = {
  kind: Kind
  draftId: string
  targetId: string
  sender: ReservedSender
  delayed?: boolean
  claim: (revision: string) => D1PreparedStatement
}

const tableFor = (kind: Kind) => kind === 'reply' ? 'drafts' : 'outgoing_drafts'

function conflict() {
  return createError({ statusCode: 409, statusMessage: 'Le brouillon a changé ou un envoi est déjà en cours. Recharge-le.' })
}

// The same compare-and-set (revision, mailbox, attachments, permissions) protects
// immediate and delayed sends. Never downgrade a delayed request to immediate.
export async function reserveSend(env: MailStorageBindings, user: AccountUser, request: Reservation) {
  const { sender, kind, draftId, targetId, claim } = request
  if (!env.MAIL_OUTBOX) {
    if (request.delayed) throw createError({ statusCode: 503, statusMessage: 'Envoi différé indisponible.' })
    if (!(await claim(sender.revision).run()).meta.changes) throw conflict()
    return null
  }

  const id = crypto.randomUUID()
  const dueAt = Date.now() + undoMs
  // Only the transaction that locked this draft knows its new unique revision.
  const result = await env.DB.batch([
    claim(id),
    env.DB.prepare(`
      INSERT INTO mail_outbox (id,workspace_id,user_id,kind,draft_id,target_id,sender_id,sender_address,recipients_hash,due_at,state)
      SELECT ?,?,?,?,?,?,?,?,?,?,'pending' FROM ${tableFor(kind)}
      WHERE id=? AND revision=? AND status='sending'
    `).bind(id, user.activeWorkspaceId, user.id, kind, draftId, targetId,
      sender.id, sender.address, sender.recipientsHash, dueAt, draftId, id),
  ])
  if (!result[1]?.meta.changes) throw conflict()

  try {
    await env.MAIL_OUTBOX.send({ jobId: id }, { delaySeconds: undoMs / 1000 })
  } catch {
    // The editor never received the ticket. Roll back its revision together
    // with the reservation, unless the consumer already claimed the job.
    const released = await releaseJob(env.DB, { id, kind, draft_id: draftId }, 'failed', 'pending', sender.revision)
    if (!released) {
      throw createError({ statusCode: 503, statusMessage: 'L’état de cet envoi est incertain. Vérifie les messages envoyés avant de réessayer.' })
    }
    throw createError({ statusCode: 503, statusMessage: 'La mise en attente a échoué. Vérifie le brouillon avant de réessayer.' })
  }
  return { jobId: id, dueAt, serverNow: Date.now() }
}

export async function readOwnJob(env: MailStorageBindings, user: AccountUser, id: string) {
  if (env?.MAIL_OUTBOX) {
    const job = await env.DB.prepare(`
      SELECT * FROM mail_outbox WHERE id=? AND user_id=? AND workspace_id=?
    `).bind(id, user.id, user.activeWorkspaceId).first<MailJob>()
    if (job) return job
  }
  throw createError({ statusCode: 404, statusMessage: 'Envoi introuvable.' })
}

// Both actions run in one transaction. Losing a race against dispatch must
// never unlock a sending draft, even if a cancellation is replayed later.
export async function releaseJob(
  db: D1Database, job: Pick<MailJob, 'id' | 'kind' | 'draft_id'>,
  state: 'cancelled' | 'failed', previous: 'pending' | 'dispatching',
  draftRevision = job.id,
) {
  const result = await db.batch([
    db.prepare(`
      UPDATE mail_outbox SET state=? WHERE id=? AND state=?
        AND (? != 'cancelled' OR due_at > ?)
    `).bind(state, job.id, previous, state, Date.now()),
    db.prepare(`
      UPDATE ${tableFor(job.kind)} SET status='draft', revision=?
      WHERE id=? AND revision=? AND status='sending'
        AND EXISTS (SELECT 1 FROM mail_outbox WHERE id=? AND state=?)
    `).bind(draftRevision, job.draft_id, job.id, job.id, state),
  ])
  return Boolean(result[0]?.meta.changes)
}

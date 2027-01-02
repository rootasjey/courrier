import type { AccountUser } from './account-auth'
import { releaseJob, type MailJob } from './mail-outbox'
import type { MailStorageBindings } from './mail-store'
import { deliverMessage } from '../api/outgoing-drafts/[id]/send.post.ts'
import { deliverReply } from '../api/messages/[id]/send.post.ts'

export async function dispatchOutbox(env: MailStorageBindings, jobId: string) {
  // The queue contains only an opaque ID. A duplicate delivery, or an alarm
  // racing an undo, cannot claim the job twice.
  const job = await env.DB.prepare(`
    UPDATE mail_outbox SET state='dispatching'
    WHERE id=? AND state='pending' AND due_at<=? RETURNING *
  `).bind(jobId, Date.now()).first<MailJob>()
  if (!job) {
    const early = await env.DB.prepare("SELECT due_at FROM mail_outbox WHERE id=? AND state='pending'")
      .bind(jobId).first<{ due_at: number }>()
    return early ? Math.max(1, Math.ceil((early.due_at - Date.now()) / 1000)) : null
  }

  // Rebuild authority from current membership; never enqueue a browser session.
  // The delivery functions recheck both the mailbox grant and the locked revision.
  try {
    const actor = await env.DB.prepare(`
      SELECT u.id, u.email, u.display_name AS displayName, u.session_version AS sessionVersion,
        m.workspace_id AS activeWorkspaceId, m.role AS workspaceRole
      FROM workspace_memberships m
      JOIN workspaces w ON w.id=m.workspace_id AND w.status='active'
      JOIN users u ON u.id=m.user_id AND u.status='active'
      JOIN role_permissions p ON p.role=m.role AND p.permission='mail.send'
      WHERE m.workspace_id=? AND m.user_id=? AND m.status='active'
    `).bind(job.workspace_id, job.user_id).first<AccountUser>()
    if (!actor) {
      await releaseJob(env.DB, job, 'failed', 'dispatching')
      return null
    }

    const sender = {
      id: job.sender_id, address: job.sender_address, revision: job.id, recipientsHash: job.recipients_hash,
    }
    const deliver = job.kind === 'reply' ? deliverReply : deliverMessage
    const receipt = await deliver(env, actor, job.target_id, sender)
    const result = JSON.stringify({ id: receipt.id, folder: receipt.folder })
    await env.DB.prepare("UPDATE mail_outbox SET state='sent', result=? WHERE id=? AND state='dispatching'")
      .bind(result, job.id).run()
  } catch (error) {
    const status = (error as { statusCode?: number })?.statusCode
    if (status && status >= 400 && status < 500) {
      await releaseJob(env.DB, job, 'failed', 'dispatching')
    } else {
      // The provider may already have accepted the message. Do not retry.
      await env.DB.prepare("UPDATE mail_outbox SET state='uncertain' WHERE id=? AND state='dispatching'")
        .bind(job.id).run()
    }
  }
  return null
}

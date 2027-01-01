import { getWorkspaceUserFromContext } from '../../utils/account-auth'
import { readOwnJob } from '../../utils/mail-outbox'
import type { MailStorageBindings } from '../../utils/mail-store'

export default defineEventHandler(async (event) => {
  setResponseHeader(event, 'Cache-Control', 'private, no-store')
  const env = event.context.cloudflare?.env as MailStorageBindings
  const job = await readOwnJob(env, getWorkspaceUserFromContext(event), getRouterParam(event, 'id') || '')
  return { state: job.state, result: job.result ? JSON.parse(job.result) : null, dueAt: job.due_at, serverNow: Date.now() }
})

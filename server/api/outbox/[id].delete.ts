import { getWorkspaceUserFromContext } from '../../utils/account-auth'
import { readOwnJob, releaseJob } from '../../utils/mail-outbox'
import type { MailStorageBindings } from '../../utils/mail-store'

export default defineEventHandler(async (event) => {
  const env = event.context.cloudflare?.env as MailStorageBindings
  const job = await readOwnJob(env, getWorkspaceUserFromContext(event), getRouterParam(event, 'id') || '')
  if (job.state !== 'cancelled' && !await releaseJob(env.DB, job, 'cancelled', 'pending')) {
    throw createError({ statusCode: 409, statusMessage: 'Le délai d’annulation est terminé.' })
  }
  return { state: 'cancelled' }
})

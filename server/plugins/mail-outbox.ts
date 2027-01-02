import { dispatchOutbox } from '../utils/dispatch-outbox'
import type { MailStorageBindings } from '../utils/mail-store'

export default defineNitroPlugin((nitro) => {
  nitro.hooks.hook('cloudflare:queue', async ({ env, batch }) => {
    const bindings = env as MailStorageBindings
    if (batch.queue !== 'courrier-local-outbox' || !bindings.MAIL_OUTBOX) return
    for (const message of batch.messages) {
      const jobId = (message.body as { jobId?: string })?.jobId
      if (typeof jobId !== 'string') continue
      const delaySeconds = await dispatchOutbox(bindings, jobId)
      if (delaySeconds) message.retry({ delaySeconds })
      else message.ack()
    }
  })
})

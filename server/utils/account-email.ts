import type { H3Event } from 'h3'

type AccountNotification = {
  to: string
  subject: string
  text: string
  html: string
}

// Account links must never be sent through the pilot or a workspace identity.
export function requireAccountEmail(event: H3Event, unavailableMessage: string) {
  const bindings = (event.context.cloudflare as { env?: { ACCOUNT_EMAIL?: SendEmail } } | undefined)?.env
  const email = bindings?.ACCOUNT_EMAIL
  if (typeof email?.send !== 'function') {
    throw createError({ statusCode: 503, statusMessage: unavailableMessage })
  }

  return (message: AccountNotification) => email.send({
    ...message,
    from: { email: 'hello@courrier.day', name: 'Courrier' },
  })
}

import type { Ref } from 'vue'

type Queued = { jobId: string, dueAt: number, serverNow: number }
type Notice = { id: string, end: number, scope: string, cancelling: boolean, cancelled: boolean, error: boolean }
type Status<T> = { state: 'pending' | 'dispatching' | 'cancelled' | 'sent' | 'failed' | 'uncertain', result: T | null }

function unknownDelivery() {
  const statusMessage = 'L’état de l’envoi est incertain. Vérifie les messages envoyés avant de réessayer.'
  return Object.assign(new Error(statusMessage), { data: { statusMessage } })
}

export function useUndoSend() {
  const account = useState<{ undoSend?: boolean, activeWorkspaceId: string, user: { id: string } } | null>('courrier-account-session')
  const notices = useState<Notice[]>('mail-undo', () => [])
  const enabled = computed(() => account.value?.undoSend === true)
  const scope = computed(() => enabled.value ? account.value?.user.id + ':' + account.value?.activeWorkspaceId : '')
  const visible = computed(() => notices.value.filter(item => item.scope === scope.value && !item.cancelled))

  async function cancel(item: Notice) {
    if (item.scope !== scope.value || item.cancelling || item.cancelled) return
    item.cancelling = true
    try {
      await $fetch('/api/outbox/' + item.id, { method: 'DELETE', retry: 0 })
      item.cancelled = true
    } catch {
      item.error = true
    } finally {
      item.cancelling = false
    }
  }

  async function submit<T>(url: string, body: object, revision: Ref<string>): Promise<T | null> {
    const owner = scope.value
    if (!owner) throw new Error('Delayed sending unavailable')
    const original = revision.value
    const ticket = await $fetch<Queued>(url, { method: 'POST', body: { ...body, delayed: true }, retry: 0 })
      .catch((error) => {
        if (error?.data?.statusMessage) throw error
        throw unknownDelivery()
      })
    if (!ticket.jobId) throw unknownDelivery()

    const end = Date.now() + Math.max(0, ticket.dueAt - ticket.serverNow)
    const item = reactive({ id: ticket.jobId, end, scope: owner, cancelling: false, cancelled: false, error: false })
    function restoreRevision() {
      if (revision.value === original && scope.value === owner) revision.value = item.id
    }

    notices.value.push(item)
    try {
      // Only observe the server. No timer on this page is allowed to send mail.
      while (scope.value === owner && Date.now() < end + 45_000) {
        if (item.cancelled) {
          restoreRevision()
          return null
        }
        if (Date.now() < end && !item.error) {
          await new Promise(resolve => setTimeout(resolve, 120))
          continue
        }
        const status = await $fetch<Status<T>>('/api/outbox/' + item.id, { retry: 0 })
          .catch(() => { throw unknownDelivery() })
        if (status.state === 'cancelled') {
          restoreRevision()
          return null
        }
        if (status.state === 'sent' && status.result) return status.result
        if (status.state === 'failed') {
          restoreRevision()
          throw createError({ statusCode: 409, statusMessage: 'Le message n’a pas été envoyé. Recharge le brouillon.' })
        }
        if (status.state === 'uncertain') break
        await new Promise(resolve => setTimeout(resolve, 500))
      }
      throw unknownDelivery()
    } finally {
      notices.value = notices.value.filter(entry => entry.id !== item.id)
    }
  }
  return { enabled, visible, submit, cancel }
}

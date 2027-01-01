import { nextTick, ref, watch, type ComputedRef } from 'vue'
import type { SenderOptions } from '#shared/utils/sender-identity'

type ReplyableMessage = {
  id: string
}

type ReplyDraft = {
  id: string
  to: string
  subject: string
  textBody: string
  senderId: string | null
  updatedAt: string
  status: 'draft' | 'sending'
}

type SentReply = {
  id: string
  folder: string
}

export function useMailReply(options: {
  activeMessage: ComputedRef<ReplyableMessage | undefined>
  canWrite: ComputedRef<boolean>
  translate: (key: string) => string
  afterSend: (sent: SentReply) => Promise<void>
}) {
  const { sender, senderId, senders, resetSender, selectSender, confirmation, updatedAt } = useSenderIdentity()
  const composerOpen = ref(false)
  const sendConfirmOpen = ref(false)
  const body = ref('')
  const error = ref('')
  const loading = ref(false)
  const draftTargetId = ref('')
  const draftStatus = ref<'draft' | 'sending'>('draft')
  const saving = ref(false)
  const sending = ref(false)
  const saved = ref(false)
  let saveTimer: ReturnType<typeof setTimeout> | undefined
  let saveRevision = 0

  watch([body, senderId], () => {
    if (!options.canWrite.value || !composerOpen.value || loading.value || draftStatus.value === 'sending') return
    saveRevision += 1
    if (saveTimer) clearTimeout(saveTimer)
    saved.value = false
    saveTimer = setTimeout(() => { void saveDraft() }, 650)
  })

  watch(options.canWrite, (canWrite) => {
    if (canWrite) return
    if (saveTimer) clearTimeout(saveTimer)
    saveTimer = undefined
    composerOpen.value = false
    sendConfirmOpen.value = false
  })

  async function openComposer() {
    if (!options.canWrite.value) return
    const message = options.activeMessage.value
    if (!message || loading.value || saving.value || sending.value) return
    if (saveTimer) clearTimeout(saveTimer)
    resetSender()
    sendConfirmOpen.value = false
    error.value = ''
    saved.value = false
    body.value = ''
    draftStatus.value = 'draft'
    draftTargetId.value = message.id
    composerOpen.value = true
    loading.value = true
    try {
      const [draft, choices] = await Promise.all([
        $fetch<ReplyDraft | null>(`/api/messages/${encodeURIComponent(message.id)}/draft`),
        $fetch<SenderOptions>('/api/mailboxes/senders', { query: { replyTo: message.id } }),
      ])
      selectSender(choices, draft)
      body.value = draft?.textBody ?? ''
      draftStatus.value = draft?.status ?? 'draft'
      saved.value = Boolean(draft)
      await nextTick()
    } catch {
      error.value = options.translate('mail.replyLoadError')
    } finally {
      loading.value = false
    }
  }

  async function saveDraft() {
    if (!options.canWrite.value) return
    const messageId = draftTargetId.value
    if (!messageId || loading.value || draftStatus.value === 'sending' || saving.value || sending.value) return
    if (saveTimer) {
      clearTimeout(saveTimer)
      saveTimer = undefined
    }

    saving.value = true
    error.value = ''
    const revision = saveRevision
    const textBody = body.value
    try {
      const draft = await $fetch<ReplyDraft>(`/api/messages/${encodeURIComponent(messageId)}/draft`, {
        method: 'PUT',
        body: { textBody, senderId: sender.value?.id ?? null },
      })
      updatedAt.value = draft.updatedAt
      draftStatus.value = draft.status
      saved.value = true
    } catch {
      saved.value = false
      error.value = options.translate('mail.replySaveError')
    } finally {
      saving.value = false
      if (revision !== saveRevision && draftStatus.value !== 'sending') void saveDraft()
    }
  }

  async function requestSend() {
    if (!options.canWrite.value) return
    if (!sender.value || !body.value.trim() || sending.value || loading.value) return
    if (saveTimer) {
      clearTimeout(saveTimer)
      saveTimer = undefined
    }
    await saveDraft()
    while (saving.value) await new Promise(resolve => setTimeout(resolve, 25))
    if (!saved.value || error.value || !composerOpen.value || !options.canWrite.value
      || options.activeMessage.value?.id !== draftTargetId.value) return
    sendConfirmOpen.value = true
  }

  async function send() {
    if (!options.canWrite.value) return
    const messageId = draftTargetId.value
    if (!messageId || options.activeMessage.value?.id !== messageId || sending.value || !sender.value || !sendConfirmOpen.value) return
    sending.value = true
    error.value = ''
    let sent: SentReply | undefined
    try {
      sent = await $fetch<SentReply>(`/api/messages/${encodeURIComponent(messageId)}/send`, { method: 'POST', body: confirmation() })
      sendConfirmOpen.value = false
      composerOpen.value = false
    } catch (sendError) {
      sendConfirmOpen.value = false
      const data = sendError && typeof sendError === 'object' && 'data' in sendError ? sendError.data : null
      error.value = data && typeof data === 'object' && 'statusMessage' in data
        ? String(data.statusMessage)
        : options.translate('mail.replySendError')
      if (error.value.includes('est incertain') || error.value.includes('accepté par le service d’envoi')) {
        draftStatus.value = 'sending'
      }
    } finally {
      sending.value = false
    }
    if (!sent) return

    try {
      await options.afterSend(sent)
    } catch {
      error.value = options.translate('mail.replySentReloadError')
    }
  }

  return {
    sender,
    senderId,
    senders,
    composerOpen,
    sendConfirmOpen,
    body,
    error,
    loading,
    draftTargetId,
    draftStatus,
    saving,
    sending,
    saved,
    openComposer,
    saveDraft,
    requestSend,
    send,
  }
}

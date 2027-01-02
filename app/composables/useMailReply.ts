import { nextTick, ref, watch, type ComputedRef } from 'vue'
import { isDraftConflict } from '../utils/draft-conflict'
import { useSenderIdentity } from './useSenderIdentity'
import type { useUndoSend } from './useUndoSend'
import type { SenderOptions } from '#shared/utils/sender-identity'

type ReplyableMessage = {
  id: string
  subject?: string
}

type ReplyDraft = {
  id: string
  to: string
  subject: string
  textBody: string
  senderId: string | null
  revision: string
  status: 'draft' | 'sending'
}

type SentReply = {
  id: string
  folder: string
}

export function useMailReply(options: {
  undo?: ReturnType<typeof useUndoSend>
  activeMessage: ComputedRef<ReplyableMessage | undefined>
  canWrite: ComputedRef<boolean>
  translate: (key: string) => string
  afterSend: (sent: SentReply) => Promise<void>
}) {
  const { sender, senderId, senders, resetSender, selectSender, confirmation, revision } = useSenderIdentity()
  const composerOpen = ref(false)
  const sendConfirmOpen = ref(false)
  const body = ref('')
  const error = ref('')
  const conflict = ref(false)
  const loading = ref(false)
  const draftTargetId = ref('')
  const draftStatus = ref<'draft' | 'sending'>('draft')
  const saving = ref(false)
  const sending = ref(false)
  const saved = ref(false)
  let saveTimer: ReturnType<typeof setTimeout> | undefined
  let openIntent = 0
  let editNumber = 0
  let persistedEdit = 0
  let pendingSave: Promise<boolean> | null = null
  let review: ReturnType<typeof confirmation> | null = null

  function stopTimer() {
    if (saveTimer) clearTimeout(saveTimer)
    saveTimer = undefined
  }

  watch([body, senderId], ([, selected], [, previous]) => {
    if (!options.canWrite.value || !composerOpen.value || loading.value || draftStatus.value === 'sending') return
    editNumber++
    review = null
    sendConfirmOpen.value = false
    stopTimer()
    saved.value = false
    if (conflict.value) return
    // An explicit choice on a saved draft is not typing: persist it immediately.
    if (selected !== previous && selected && revision.value) {
      void saveDraft()
      return
    }
    saveTimer = setTimeout(() => { void saveDraft() }, 650)
  }, { flush: 'sync' })

  watch(options.canWrite, (canWrite) => {
    if (canWrite) return
    stopTimer()
    composerOpen.value = false
    sendConfirmOpen.value = false
  })

  async function openComposer(reload = false) {
    if (!options.canWrite.value) return
    const message = options.activeMessage.value
    if (!message || loading.value || sending.value) return
    const intent = ++openIntent
    if (reload && (!conflict.value || saving.value || message.id !== draftTargetId.value)) return
    if (!reload && draftTargetId.value === message.id && (composerOpen.value || pendingSave || persistedEdit !== editNumber)) {
      // Keep local text while the editor is collapsed, including on failure.
      composerOpen.value = true
      return
    }
    if (!reload && (pendingSave || persistedEdit !== editNumber)) {
      if (!await saveDraft() || intent !== openIntent || message.id !== options.activeMessage.value?.id) return
    }
    stopTimer()
    loading.value = true
    review = null
    sendConfirmOpen.value = false
    error.value = ''
    if (!reload) {
      resetSender()
      conflict.value = false
      saved.value = false
      body.value = ''
      draftStatus.value = 'draft'
    }
    draftTargetId.value = message.id
    composerOpen.value = true
    try {
      const [draft, choices] = await Promise.all([
        $fetch<ReplyDraft | null>(`/api/messages/${encodeURIComponent(message.id)}/draft`),
        $fetch<SenderOptions>('/api/mailboxes/senders', { query: { replyTo: message.id } }),
      ])
      if (message.id !== options.activeMessage.value?.id || !options.canWrite.value) return
      selectSender(choices, draft)
      persistedEdit = editNumber
      conflict.value = false
      body.value = draft?.textBody ?? ''
      draftStatus.value = draft?.status ?? 'draft'
      saved.value = Boolean(draft)
      await nextTick()
    } catch {
      if (!reload) draftTargetId.value = ''
      error.value = options.translate('mail.replyLoadError')
    } finally {
      loading.value = false
    }
  }

  function closeLocal() {
    if (!conflict.value || loading.value || saving.value || sending.value) return
    stopTimer()
    composerOpen.value = false
    sendConfirmOpen.value = false
    conflict.value = false
    review = null
    persistedEdit = editNumber
    draftTargetId.value = ''
    body.value = ''
    resetSender()
  }

  async function persistEdits(messageId: string) {
    saving.value = true
    error.value = ''
    try {
      // Serialize edits made during an in-flight save. Only the server-issued
      // revision of this exact save may be reused by its successor.
      while (persistedEdit !== editNumber) {
        if (!options.canWrite.value || draftTargetId.value !== messageId) return false
        stopTimer()
        const edit = editNumber
        const draft = await $fetch<ReplyDraft>(`/api/messages/${encodeURIComponent(messageId)}/draft`, {
          method: 'PUT',
          body: { textBody: body.value, senderId: sender.value?.id ?? null, expectedRevision: revision.value || null },
        })
        revision.value = draft.revision
        draftStatus.value = draft.status
        persistedEdit = edit
      }
      saved.value = true
      return true
    } catch (cause) {
      saved.value = false
      conflict.value = isDraftConflict(cause)
      error.value = conflict.value ? '' : options.translate('mail.replySaveError')
      return false
    } finally {
      saving.value = false
    }
  }

  async function saveDraft(): Promise<boolean> {
    stopTimer()
    if (conflict.value) return false
    if (pendingSave) return pendingSave
    if (persistedEdit === editNumber) return true
    if (!options.canWrite.value || !draftTargetId.value || loading.value
      || draftStatus.value === 'sending' || sending.value) return false
    pendingSave = persistEdits(draftTargetId.value).finally(() => { pendingSave = null })
    return pendingSave
  }

  async function minimize() {
    if (sending.value || loading.value) return
    sendConfirmOpen.value = false
    const intent = openIntent
    if (await saveDraft() && intent === openIntent && persistedEdit === editNumber) {
      composerOpen.value = false
    }
  }

  async function requestSend() {
    if (!options.canWrite.value || !sender.value || !body.value.trim() || sending.value || loading.value) return
    // A rejected reservation leaves the saved draft ready for a manual retry.
    // A missing receipt instead locks it as 'sending', even if the text is unchanged.
    if (!await saveDraft() || !saved.value || !revision.value || !composerOpen.value
      || draftStatus.value !== 'draft' || (error.value && !options.undo?.enabled.value)
      || persistedEdit !== editNumber || !sender.value || !body.value.trim()
      || !options.canWrite.value || options.activeMessage.value?.id !== draftTargetId.value) return
    review = confirmation()
    if (options.undo?.enabled.value) return send()
    sendConfirmOpen.value = true
  }

  async function send() {
    if (!options.canWrite.value) return
    const undo = options.undo?.enabled.value ? options.undo : null
    const messageId = draftTargetId.value
    if (!messageId || options.activeMessage.value?.id !== messageId || sending.value || !sender.value
      || (!undo && !sendConfirmOpen.value) || !review || review.revision !== revision.value) return
    const confirmed = review
    review = null
    sending.value = true
    error.value = ''
    let sent: SentReply | undefined
    try {
      const url = `/api/messages/${encodeURIComponent(messageId)}/send`
      if (undo) {
        await undo.submit(url, confirmed, {
          kind: 'reply', target: messageId, subject: options.activeMessage.value?.subject || '',
        })
      } else {
        const result = await $fetch<SentReply>(url, { method: 'POST', body: confirmed })
        if (messageId !== options.activeMessage.value?.id) return
        sent = result
      }
      if (messageId !== draftTargetId.value) return
      sendConfirmOpen.value = false
      composerOpen.value = false
      if (undo) draftTargetId.value = ''
    } catch (sendError) {
      sendConfirmOpen.value = false
      const data = sendError && typeof sendError === 'object' && 'data' in sendError ? sendError.data : null
      error.value = data && typeof data === 'object' && 'statusMessage' in data
        ? String(data.statusMessage)
        : options.translate('mail.replySendError')
      if (error.value.includes('est incertain') || error.value.includes('accepté par le service d’envoi')) {
        draftStatus.value = 'sending'
      } else if (isDraftConflict(sendError)) {
        conflict.value = true
        saved.value = false
        error.value = ''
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
    conflict,
    closeLocal,
    reloadDraft: () => openComposer(true),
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
    minimize,
    requestSend,
    send,
  }
}

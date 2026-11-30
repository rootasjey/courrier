import type { ComputedRef, Ref } from 'vue'

type MessageContent = {
  id: string
  threadId: string
  conversationId?: string
  body?: string
  htmlBody?: string
}

export function useMailThreadContent<Message extends MessageContent>(
  messages: Ref<Message[] | undefined>,
  selectedThreadId: ComputedRef<string>,
  refreshMessagesList: () => Promise<unknown>,
  showFullThread: ComputedRef<boolean>,
) {
  const loadingRequestKey = ref('')
  const requests = new Map<string, Promise<void>>()
  const isLoadingSelectedThread = computed(() => Boolean(selectedThreadId.value)
    && loadingRequestKey.value === `${selectedThreadId.value}:${showFullThread.value ? 'full' : 'matched'}`)

  async function loadThreadContent(threadId: string) {
    const allMessages = messages.value ?? []
    const selectedMessage = allMessages.find(message => message.threadId === threadId)
    const conversationId = selectedMessage?.conversationId
    const threadMessages = showFullThread.value && conversationId
      ? allMessages.filter(message => message.conversationId === conversationId)
      : allMessages.filter(message => message.threadId === threadId)
    if (!threadMessages.length || threadMessages.every(message => message.body !== undefined)) return

    const requestKey = `${threadId}:${showFullThread.value ? 'full' : 'matched'}`
    const pendingRequest = requests.get(requestKey)
    if (pendingRequest) return pendingRequest

    loadingRequestKey.value = requestKey
    const request = (async () => {
      try {
        const details = await $fetch<MessageContent[]>('/api/messages', {
          query: { includeBody: 'true', threadId, ...(showFullThread.value ? { fullThread: 'true' } : {}) },
        })
        const detailsById = new Map(details.map(message => [message.id, message]))
        messages.value = (messages.value ?? []).map((message) => {
          const detail = detailsById.get(message.id)
          return detail
            ? { ...message, body: detail.body ?? '', htmlBody: detail.htmlBody ?? '' }
            : message
        })
      } catch {
        // The reader shows a localized retry hint when the content is still missing.
      } finally {
        if (loadingRequestKey.value === requestKey) loadingRequestKey.value = ''
        requests.delete(requestKey)
      }
    })()
    requests.set(requestKey, request)
    return request
  }

  async function refreshMessages() {
    await refreshMessagesList()
    if (selectedThreadId.value) await loadThreadContent(selectedThreadId.value)
  }

  return {
    isLoadingSelectedThread,
    loadThreadContent,
    refreshMessages,
  }
}

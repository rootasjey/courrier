import { computed, ref } from 'vue'
import type { SenderIdentity, SenderOptions } from '#shared/utils/sender-identity'

export function useSenderIdentity() {
  const senders = ref<SenderIdentity[]>([])
  const senderId = ref('')
  const sender = computed(() => senders.value.find(row => row.id === senderId.value))
  const updatedAt = ref('')

  function resetSender() {
    senderId.value = ''
    senders.value = []
    updatedAt.value = ''
  }

  function selectSender(options: SenderOptions, draft?: { senderId?: string | null, updatedAt?: string } | null) {
    senders.value = options.senders
    // Existing drafts require a new explicit choice if access has been lost.
    const preferred = draft ? draft.senderId : options.suggestedId
    senderId.value = options.senders.find(row => row.id === preferred)?.id ?? ''
    updatedAt.value = draft?.updatedAt || ''
  }

  function confirmation() {
    return { senderId: sender.value?.id, senderAddress: sender.value?.address, updatedAt: updatedAt.value }
  }

  return { senders, senderId, sender, updatedAt, resetSender, selectSender, confirmation }
}

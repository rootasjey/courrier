import { computed, ref } from 'vue'
import type { SenderIdentity, SenderOptions } from '#shared/utils/sender-identity'

export function useSenderIdentity() {
  const senders = ref<SenderIdentity[]>([])
  const senderId = ref('')
  const sender = computed(() => senders.value.find(row => row.id === senderId.value))
  const revision = ref('')

  function resetSender() {
    senderId.value = ''
    senders.value = []
    revision.value = ''
  }

  function selectSender(options: SenderOptions, draft?: { senderId?: string | null, revision?: string } | null) {
    senders.value = options.senders
    // Existing drafts require a new explicit choice if access has been lost.
    const preferred = draft ? draft.senderId : options.suggestedId
    senderId.value = options.senders.find(row => row.id === preferred)?.id ?? ''
    revision.value = draft?.revision || ''
  }

  function confirmation() {
    return { senderId: sender.value?.id, senderAddress: sender.value?.address, revision: revision.value }
  }

  return { senders, senderId, sender, revision, resetSender, selectSender, confirmation }
}

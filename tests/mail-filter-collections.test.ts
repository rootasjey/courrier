import assert from 'node:assert/strict'
import { computed, ref } from 'vue'
import { test } from 'node:test'
import { useMailThreadCollections } from '../app/composables/useMailThreadCollections.ts'

type FilterMessage = {
  id: string
  threadId: string
  conversationId: string
  folder: string
  mailboxDomain: string
  mailboxAddress: string
  isSetAside: boolean
  isReplyLater: boolean
  isRead: boolean
  isOutgoing: boolean
  recipientAddress: string
  timestamp: string
  threadSubject: string | null
  subject: string
  preview: string
  sender: string
  manualMergeIds: string[]
  tags: { id: string }[]
}

function message(id: string, address: string, domain: string, timestamp: string): FilterMessage {
  return {
    id,
    threadId: 'mixed-domain-thread',
    conversationId: 'mixed-domain-conversation',
    folder: 'Imbox',
    mailboxDomain: domain,
    mailboxAddress: address,
    isSetAside: false,
    isReplyLater: false,
    isRead: false,
    isOutgoing: false,
    recipientAddress: address,
    timestamp,
    threadSubject: null,
    subject: 'Shared conversation',
    preview: 'A short preview',
    sender: 'sender@example.test',
    manualMergeIds: [],
    tags: [],
  }
}

test('recipient and domain/mailbox filters intersect per message and drive thread counts and empty state', () => {
  const messages = ref([
    message('alpha-message', 'first@alpha.test', 'alpha.test', '2026-11-30T12:00:00.000Z'),
    message('beta-message', 'team@beta.test', 'beta.test', '2026-11-30T13:00:00.000Z'),
  ])
  const selectedRecipientAddress = ref('first@alpha.test')
  const selectedMailboxScope = ref('domain:alpha.test')
  const collections = useMailThreadCollections({
    messages,
    activeFolder: computed(() => 'Imbox'),
    search: computed(() => ''),
    selectedTagId: computed(() => ''),
    selectedRecipientAddress,
    selectedMailboxScope,
    showFullThread: computed(() => false),
    selectedThreadId: computed(() => 'mixed-domain-thread'),
  })

  assert.deepEqual(collections.folderMessages.value.map(item => item.id), ['alpha-message'])
  assert.equal(collections.visibleThreads.value.length, 1)
  assert.equal(collections.visibleThreads.value[0]?.unreadCount, 1)
  assert.deepEqual(collections.selectedThread.value?.messages.map(item => item.id), ['alpha-message'])

  selectedMailboxScope.value = 'domain:beta.test'
  assert.equal(collections.folderMessages.value.length, 0)
  assert.equal(collections.visibleThreads.value.length, 0)
  assert.equal(collections.selectedThread.value, undefined)

  selectedMailboxScope.value = 'mailbox:first@alpha.test'
  assert.deepEqual(collections.folderMessages.value.map(item => item.id), ['alpha-message'])
})

test('full-thread view can reveal other authorized messages in the same multi-domain conversation', () => {
  const messages = ref([
    message('alpha-message', 'first@alpha.test', 'alpha.test', '2026-11-30T12:00:00.000Z'),
    message('beta-message', 'team@beta.test', 'beta.test', '2026-11-30T13:00:00.000Z'),
  ])
  const showFullThread = ref(false)
  const collections = useMailThreadCollections({
    messages,
    activeFolder: computed(() => 'Imbox'),
    search: computed(() => ''),
    selectedTagId: computed(() => ''),
    selectedRecipientAddress: computed(() => 'first@alpha.test'),
    selectedMailboxScope: computed(() => 'domain:alpha.test'),
    showFullThread,
    selectedThreadId: computed(() => 'mixed-domain-thread'),
  })

  assert.deepEqual(collections.selectedThread.value?.messages.map(item => item.id), ['alpha-message'])
  showFullThread.value = true
  assert.deepEqual(collections.selectedThread.value?.messages.map(item => item.id), ['beta-message', 'alpha-message'])
})

<template>
  <section v-if="isGlobalSearch" class="search-results" :aria-label="$t('mail.searchResults')">
    <p class="search-results-summary" aria-live="polite">
      <span v-if="searchLoading">{{ $t('mail.searching') }}</span>
      <span v-else>{{ $t(searchTotal === 1 ? 'mail.searchSummaryOne' : 'mail.searchSummaryMany', { messages: searchTotal, threads: globalSearchThreads.length }) }}</span>
    </p>
    <p v-if="searchExceedsLimit" class="search-limit-notice" role="status">
      <svg viewBox="0 0 20 20" aria-hidden="true">
        <path d="M8.8 3.3a1.4 1.4 0 0 1 2.4 0l6.1 10.6a1.4 1.4 0 0 1-1.2 2.1H3.9a1.4 1.4 0 0 1-1.2-2.1z" />
        <path d="M10 7v4" />
        <circle cx="10" cy="13.7" r=".6" fill="currentColor" stroke="none" />
      </svg>
      <span>{{ $t('mail.searchLimit') }}</span>
    </p>
    <p v-if="searchError" class="search-error" role="alert">{{ searchError }}</p>
    <p v-else-if="searchLoading && !globalSearchThreads.length" class="search-empty">{{ $t('mail.searchingMessages') }}</p>
    <p v-else-if="!globalSearchThreads.length" class="search-empty">{{ $t('mail.searchNoResults', { query: searchQuery.trim() }) }}</p>
    <div v-else class="thread-list search-result-list" role="list">
      <div v-for="thread in globalSearchThreads" :key="thread.id" role="listitem">
        <button class="thread-row search-result-row" type="button" @click="$emit('activate-search-result', thread.latest)">
          <span class="thread-avatar-wrap" :class="{ 'is-merged': thread.manualMergeIds.length }" :title="thread.manualMergeIds.length ? $t('mail.mergedThreadSuffix') : undefined">
            <MailSenderAvatar :initials="thread.latest.initials" :color="thread.latest.color" v-bind="threadAvatarFor(thread.latest)" />
            <span v-if="thread.manualMergeIds.length" class="merged-avatar-mark" aria-hidden="true" />
          </span>
          <span class="thread-content">
            <span class="thread-subject">{{ thread.subject }}</span>
            <span class="thread-preview"><span class="search-folder-label">{{ folderLabel(thread.latest.folder) }}</span><span aria-hidden="true"> · </span><span class="thread-sender-badge">{{ thread.latest.sender }}</span><span aria-hidden="true"> · </span>{{ thread.snippet || thread.latest.preview }}</span>
          </span>
          <span v-if="thread.messages.length > 1" class="thread-message-count">{{ thread.messages.length }}</span>
          <time class="thread-date" :datetime="thread.latest.timestamp" :title="absoluteMailDate(thread.latest.timestamp)">{{ relativeMailDate(thread.latest.timestamp) }}</time>
        </button>
      </div>
    </div>
    <button v-if="searchHasMore" class="search-load-more" type="button" :disabled="searchLoading" @click="$emit('load-more-search-results')">
      {{ searchLoading ? $t('mail.loading') : $t('mail.showMoreResults') }}
    </button>
  </section>

  <template v-else-if="activeFolder === 'Imbox' && visibleThreads.length">
    <section v-if="newThreads.length" class="message-group message-group-new" aria-labelledby="new-messages-heading">
      <header class="group-heading">
        <h2 id="new-messages-heading">{{ $t('mail.newMessages') }}</h2>
        <span class="group-heading-count">{{ newThreads.length }}</span>
      </header>
      <div class="thread-list thread-card-grid" role="list">
        <MailThreadListRow
          v-for="(thread, index) in newThreads"
          :key="thread.id"
          :stagger-index="index"
          v-bind="threadListRowProps(thread, 'inbox')"
          @select="$emit('select-item', { id: thread.id, event: $event })"
          @open="$emit('activate-thread', { thread, event: $event })"
        />
      </div>
    </section>

    <section v-if="previouslySeenThreads.length" class="message-group message-group-seen" aria-labelledby="seen-messages-heading">
      <header class="group-heading">
        <h2 id="seen-messages-heading">{{ $t('mail.previouslySeen') }}</h2>
        <span class="group-heading-count">{{ previouslySeenThreads.length }}</span>
      </header>
      <div class="thread-list thread-card-grid" role="list">
        <MailThreadListRow
          v-for="(thread, index) in previouslySeenThreads"
          :key="thread.id"
          :stagger-index="index"
          v-bind="threadListRowProps(thread, 'inbox')"
          @select="$emit('select-item', { id: thread.id, event: $event })"
          @open="$emit('activate-thread', { thread, event: $event })"
        />
      </div>
    </section>
  </template>

  <div v-else-if="activeFolder === 'The Feed' && visibleFeedEditions.length" class="thread-list other-folder-list feed-edition-list" role="list">
    <MailFeedEditionRow
      v-for="message in visibleFeedEditions"
      :key="message.id"
      :message="message"
      :selection="{
        canSelect: canSelectThreads,
        active: threadSelectionMode,
        selected: selectedItemIds.includes(message.id),
        keyboardCursor: keyboardSelectionThreadId === message.id,
      }"
      :avatar-for="threadAvatarFor"
      :relative-date="relativeMailDate"
      :absolute-date="absoluteMailDate"
      @select="$emit('select-item', { id: message.id, event: $event })"
      @open="$emit('activate-feed-edition', { message, event: $event })"
    />
  </div>

  <div v-else-if="activeFolder !== 'Screener' && visibleThreads.length" class="thread-list other-folder-list" :class="{ 'thread-card-grid': activeFolder === 'Paper Trail' }" role="list">
    <MailThreadListRow
      v-for="thread in visibleThreads"
      :key="thread.id"
      v-bind="threadListRowProps(thread, activeFolder === 'Paper Trail' ? 'paper' : 'other-folder')"
      @select="$emit('select-item', { id: thread.id, event: $event })"
      @open="$emit('activate-thread', { thread, event: $event })"
      @restore="$emit('restore-message', thread.latest)"
    />
  </div>

  <div v-else class="empty-list">
    <svg class="empty-mark" viewBox="0 0 32 32" aria-hidden="true"><circle cx="14" cy="14" r="8.5" /><path d="m20 20 6 6" /></svg>
    <strong>{{ $t(activeFolder === 'Screener' ? 'mail.emptyScreenerTitle' : activeFolder === 'Trash' ? 'mail.emptyTrashTitle' : activeFolder === 'Set Aside' ? 'mail.emptySetAsideTitle' : activeFolder === 'Reply Later' ? 'mail.emptyReplyLaterTitle' : 'mail.emptyFolderTitle') }}</strong>
    <span>{{ $t(emptyInboxFilters ? 'mail.emptyInboxFilters' : searchQuery ? 'mail.emptySearchHint' : activeFolder === 'Screener' ? 'mail.emptyScreenerHint' : activeFolder === 'Trash' ? 'mail.emptyTrashHint' : activeFolder === 'Set Aside' ? 'mail.emptySetAsideHint' : activeFolder === 'Reply Later' ? 'mail.emptyReplyLaterHint' : 'mail.emptyFolderHint') }}</span>
    <button v-if="isDevelopment && activeFolder === 'Imbox' && !searchQuery" class="fixture-button" type="button" :disabled="isImportingFixture" @click="$emit('import-fixture')">
      {{ isImportingFixture ? $t('mail.importFixture') : $t('mail.loadFixture') }}
    </button>
    <span v-if="fixtureError" class="fixture-error" role="alert">{{ fixtureError }}</span>
  </div>
</template>

<script setup lang="ts">
import MailFeedEditionRow from '~/components/MailFeedEditionRow.vue'
import MailSenderAvatar from '~/components/MailSenderAvatar.vue'
import MailThreadListRow from '~/components/MailThreadListRow.vue'
import type { MailboxFolder, StoredFolder, WorkspaceTag } from '~/types/mail'
import type { MailboxKey } from '~/utils/mailbox-routing'

type Message = {
  id: string
  threadId: string
  conversationId: string
  threadSubject: string | null
  manualMergeIds: string[]
  tags: WorkspaceTag[]
  sender: string
  address: string
  subject: string
  preview: string
  date: string
  timestamp: string
  folder: StoredFolder
  screenerState: 'pending' | 'cleared' | 'blocked'
  hasSenderRule: boolean
  senderRuleFolder: MailboxFolder | null
  isBlockedSender: boolean
  isRead: boolean
  isSetAside: boolean
  isReplyLater: boolean
  isOutgoing: boolean
  recipient: string
  recipientAddress: string
  mailboxAddress: string
  mailboxDomain: string
  initials: string
  color: string
  body?: string
  htmlBody?: string
  attachments: { id: string, filename: string, mimeType: string, sizeBytes: number }[]
}

type MessageThread = {
  id: string
  messages: Message[]
  latest: Message
  subject: string
  unreadCount: number
  manualMergeIds: string[]
  tags: WorkspaceTag[]
}

type SearchThread = MessageThread & { snippet: string }

const props = defineProps<{
  activeFolder: MailboxKey
  isGlobalSearch: boolean
  searchQuery: string
  searchLoading: boolean
  searchTotal: number
  searchExceedsLimit: boolean
  searchError: string
  searchHasMore: boolean
  globalSearchThreads: SearchThread[]
  newThreads: MessageThread[]
  previouslySeenThreads: MessageThread[]
  visibleThreads: MessageThread[]
  visibleFeedEditions: Message[]
  canSelectThreads: boolean
  threadSelectionMode: boolean
  selectedItemIds: string[]
  keyboardSelectionThreadId: string | null
  isDevelopment: boolean
  isImportingFixture: boolean
  fixtureError: string
  emptyInboxFilters: boolean
  threadListRowProps: (thread: MessageThread, variant: 'inbox' | 'paper' | 'other-folder') => Record<string, unknown>
  threadAvatarFor: (message: Message) => { avatarUrl?: string | null, logoUrl?: string | null }
  relativeMailDate: (timestamp: string) => string
  absoluteMailDate: (timestamp: string) => string
  folderLabel: (folder: string) => string
}>()

defineEmits<{
  'activate-search-result': [message: Message]
  'activate-thread': [payload: { thread: MessageThread, event: MouseEvent }]
  'activate-feed-edition': [payload: { message: Message, event: MouseEvent }]
  'select-item': [payload: { id: string, event: MouseEvent }]
  'restore-message': [message: Message]
  'load-more-search-results': []
  'import-fixture': []
}>()

const { $t } = useI18n()
const {
  activeFolder, isGlobalSearch, searchQuery, searchLoading, searchTotal, searchExceedsLimit,
  searchError, searchHasMore, globalSearchThreads, newThreads, previouslySeenThreads,
  visibleThreads, visibleFeedEditions, canSelectThreads, threadSelectionMode,
  selectedItemIds, keyboardSelectionThreadId, isDevelopment, isImportingFixture,
  fixtureError, emptyInboxFilters, threadListRowProps, threadAvatarFor, relativeMailDate, absoluteMailDate,
  folderLabel,
} = toRefs(props)
</script>

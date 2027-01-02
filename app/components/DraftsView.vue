<template>
  <main class="mail-page drafts-page">
    <section class="drafts-view" aria-labelledby="drafts-title">
      <header class="drafts-heading">
        <NuxtLink class="drafts-back" to="/mail/inbox">← {{ $t('drafts.back') }}</NuxtLink>
        <h1 id="drafts-title">{{ $t('drafts.title') }}</h1>
        <p>{{ $t(drafts.length === 1 ? 'drafts.countOne' : 'drafts.countMany', { count: drafts.length }) }}</p>
      </header>

      <div v-if="error" class="drafts-error" role="alert">
        <p>{{ error }}</p>
        <button type="button" @click="loadDrafts">{{ $t('common.retry') }}</button>
      </div>
      <div v-else-if="loading" class="drafts-state" role="status">{{ $t('drafts.loading') }}</div>
      <div v-else-if="!drafts.length" class="drafts-empty">
        <h2>{{ $t('drafts.emptyTitle') }}</h2>
        <p>{{ $t(canWriteMail ? 'drafts.emptyDescription' : 'drafts.readOnlyEmpty') }}</p>
        <button v-if="canWriteMail" class="drafts-primary" type="button" @click="startNewDraft">{{ $t('drafts.writeMessage') }}</button>
      </div>
      <ul v-else class="drafts-list" :aria-label="$t('drafts.listLabel')">
        <li v-for="draft in drafts" :key="draft.id" class="draft-row">
          <button class="draft-open" type="button" @click="openDraft(draft.id)">
            <span class="draft-avatar" aria-hidden="true">{{ avatarLabel(draft.to) }}</span>
            <span class="draft-copy">
              <strong>{{ draft.subject || $t('drafts.noSubject') }}</strong>
              <span v-if="draft.senderAddress" class="draft-meta">{{ $t('composer.from') }} {{ draft.senderAddress }}</span>
              <span class="draft-meta">{{ recipientSummary(draft.to) }}<template v-if="draft.cc || draft.bcc"> · {{ $t('drafts.ccBcc') }}</template><template v-if="draft.attachmentCount"> · {{ $t(draft.attachmentCount === 1 ? 'drafts.attachmentOne' : 'drafts.attachmentMany', { count: draft.attachmentCount }) }}</template></span>
              <span v-if="draft.preview" class="draft-preview">{{ draft.preview }}</span>
            </span>
            <time class="draft-date" :datetime="draft.updatedAt">{{ formatDate(draft.updatedAt) }}</time>
          </button>
          <NTooltip v-if="canWriteMail" :content="$t('drafts.delete')">
            <button class="draft-delete" type="button" :aria-label="$t('drafts.deleteNamed', { subject: draft.subject || $t('drafts.noSubject') })" :disabled="deletingId === draft.id" @click="askDelete(draft)">
              <svg viewBox="0 0 20 20" aria-hidden="true"><path d="M3.5 5.5h13m-11.5 0 .7 11h8.6l.7-11M7.5 5.5V3.8h5v1.7m-3.5 3v5m2-5v5" /></svg>
            </button>
          </NTooltip>
        </li>
      </ul>
      <p v-if="!canWriteMail && drafts.length" class="drafts-read-only-note" role="status">{{ $t('drafts.readOnly') }}</p>
    </section>

    <NDialog
      :open="Boolean(readOnlyDraft)"
      :title="readOnlyDraft?.subject || $t('drafts.noSubject')"
      :description="$t('drafts.readOnly')"
      :show-close="false"
      :_dialog-content="{ class: 'classification-dialog draft-read-only-card' }"
      @update:open="(open: boolean) => { if (!open) readOnlyDraft = null }"
    >
      <template #content>
        <article v-if="readOnlyDraft" class="draft-read-only-content-shell">
          <header class="draft-read-only-header">
            <div>
              <p class="draft-read-only-kicker">{{ $t('drafts.readOnly') }}</p>
              <NDialogTitle id="draft-read-only-title" class="draft-read-only-title">{{ readOnlyDraft.subject || $t('drafts.noSubject') }}</NDialogTitle>
            </div>
            <NDialogClose as-child>
              <button class="draft-read-only-close" type="button" :aria-label="$t('composer.closeComposer')">
                <svg viewBox="0 0 20 20" aria-hidden="true"><path d="m5 5 10 10M15 5 5 15" /></svg>
              </button>
            </NDialogClose>
          </header>
          <NDialogDescription class="sr-only">{{ $t('drafts.readOnly') }}</NDialogDescription>
          <dl>
            <div><dt>{{ $t('composer.to') }}</dt><dd>{{ readOnlyDraft.to || $t('drafts.noRecipients') }}</dd></div>
            <div v-if="readOnlyDraft.cc"><dt>{{ $t('composer.cc') }}</dt><dd>{{ readOnlyDraft.cc }}</dd></div>
            <div v-if="readOnlyDraft.bcc"><dt>{{ $t('composer.bcc') }}</dt><dd>{{ readOnlyDraft.bcc }}</dd></div>
          </dl>
          <DraftReadOnlyContent :nodes="readOnlyContent" />
          <ul v-if="readOnlyDraft.attachments.some(attachment => attachment.disposition === 'attachment')" class="draft-read-only-attachments" :aria-label="$t('composer.attachments')">
            <li v-for="attachment in readOnlyDraft.attachments.filter(item => item.disposition === 'attachment')" :key="attachment.id">{{ attachment.filename }} · {{ formatSize(attachment.sizeBytes) }}</li>
          </ul>
        </article>
      </template>
    </NDialog>

    <OutgoingComposer
      v-if="canWriteMail && composeOpen"
      ref="outgoingEditor"
      :open="composeOpen"
      :draft-id="selectedDraftId"
      @update:open="onComposerOpenChange"
      @show-drafts="onShowDrafts"
      @sent="loadDrafts"
    />

    <NDialog
      :open="Boolean(draftToDelete)"
      :title="$t('drafts.deleteTitle')"
      :description="$t('drafts.deleteDescription')"
      :show-close="false"
      :_dialog-content="{ class: 'classification-dialog' }"
      @update:open="(open: boolean) => { if (!open && !deletingId) draftToDelete = null }"
    >
      <template #content>
        <header class="dialog-header">
          <p class="dialog-kicker">{{ $t('drafts.deleteKicker') }}</p>
          <NDialogTitle class="dialog-title">{{ $t('drafts.deleteTitle') }}</NDialogTitle>
          <NDialogDescription class="screener-confirm-copy">{{ $t('drafts.deleteNamedDescription', { subject: draftToDelete?.subject || $t('drafts.noSubject') }) }}</NDialogDescription>
        </header>
        <footer class="dialog-actions">
          <NDialogClose as-child><button class="dialog-cancel" type="button" :disabled="Boolean(deletingId)">{{ $t('common.cancel') }}</button></NDialogClose>
          <NTooltip :content="$t('drafts.deleteWithShortcut')" :una="{ tooltipContent: 'compose-tooltip-content z-[120]' }">
            <button class="dialog-danger" type="button" aria-keyshortcuts="Control+Enter Meta+Enter" :disabled="Boolean(deletingId)" @click="deleteDraft">{{ deletingId ? $t('drafts.deleting') : $t('drafts.delete') }}</button>
          </NTooltip>
        </footer>
      </template>
    </NDialog>
  </main>
</template>

<script setup lang="ts">
import { draftReadOnlyContent } from '~/utils/draft-read-only-content'
type DraftSummary = {
  senderAddress: string | null
  id: string
  to: string
  cc: string
  bcc: string
  subject: string
  preview: string
  updatedAt: string
  attachmentCount: number
}
type ReadOnlyDraft = {
  to: string
  cc: string
  bcc: string
  subject: string
  id: string
  content: unknown
  attachments: { id: string, filename: string, sizeBytes: number, disposition: 'attachment' | 'inline' }[]
}

const { $t } = useI18n()
const { locale } = useI18nLocale()
const canWriteMail = useMailWriteAccess()

const drafts = ref<DraftSummary[]>([])
const loading = ref(true)
const error = ref('')
const composeOpen = ref(false)
const selectedDraftId = ref<string | null>(null)
const outgoingEditor = ref<{ closeComposer: () => Promise<boolean> } | null>(null)
useUndoSend({
  busy: () => composeOpen.value || Boolean(draftToDelete.value),
  park: async () => await outgoingEditor.value?.closeComposer() ?? false,
  open(draft) {
    if (draft.kind !== 'message' || !canWriteMail.value) return false
    void openDraft(draft.target)
    return true
  },
})
watch(useMailStateRefreshRevision(), () => { void loadDrafts() })
const draftToDelete = ref<DraftSummary | null>(null)
const deletingId = ref('')
const readOnlyDraft = ref<ReadOnlyDraft | null>(null)
const readOnlyContent = computed(() => readOnlyDraft.value
  ? draftReadOnlyContent(readOnlyDraft.value.content, readOnlyDraft.value.id, readOnlyDraft.value.attachments)
  : [])

watch(canWriteMail, (allowed) => {
  if (!allowed) composeOpen.value = false
})

async function loadDrafts() {
  loading.value = true
  error.value = ''
  try {
    drafts.value = await $fetch<DraftSummary[]>('/api/outgoing-drafts')
  } catch (cause) {
    error.value = cause && typeof cause === 'object' && 'data' in cause && (cause as { data?: { statusMessage?: string } }).data?.statusMessage
      ? (cause as { data: { statusMessage: string } }).data.statusMessage
      : $t('drafts.loadError')
  } finally {
    loading.value = false
  }
}

async function openDraft(id: string) {
  if (!canWriteMail.value) {
    try {
      readOnlyDraft.value = await $fetch<ReadOnlyDraft>(`/api/outgoing-drafts/${encodeURIComponent(id)}`)
    } catch (cause) {
      error.value = cause && typeof cause === 'object' && 'data' in cause && (cause as { data?: { statusMessage?: string } }).data?.statusMessage
        ? (cause as { data: { statusMessage: string } }).data.statusMessage
        : $t('drafts.loadError')
    }
    return
  }
  selectedDraftId.value = id
  composeOpen.value = true
}

function startNewDraft() {
  if (!canWriteMail.value) return
  selectedDraftId.value = null
  composeOpen.value = true
}

function formatSize(bytes: number) {
  return bytes < 1024 ? `${bytes} o` : `${(bytes / 1024).toFixed(1)} Ko`
}

function onComposerOpenChange(open: boolean) {
  composeOpen.value = open
  if (!open) {
    selectedDraftId.value = null
    void loadDrafts()
  }
}

function onShowDrafts() {
  composeOpen.value = false
  selectedDraftId.value = null
  void loadDrafts()
}

function askDelete(draft: DraftSummary) {
  draftToDelete.value = draft
}

async function deleteDraft() {
  const draft = draftToDelete.value
  if (!draft || deletingId.value) return
  deletingId.value = draft.id
  error.value = ''
  try {
    await $fetch(`/api/outgoing-drafts/${encodeURIComponent(draft.id)}`, { method: 'DELETE' })
    drafts.value = drafts.value.filter(item => item.id !== draft.id)
    draftToDelete.value = null
  } catch (cause) {
    error.value = cause && typeof cause === 'object' && 'data' in cause && (cause as { data?: { statusMessage?: string } }).data?.statusMessage
      ? (cause as { data: { statusMessage: string } }).data.statusMessage
      : $t('drafts.deleteError')
    draftToDelete.value = null
  } finally {
    deletingId.value = ''
  }
}

function onDeleteShortcut(event: KeyboardEvent) {
  if (!draftToDelete.value || deletingId.value || event.repeat || event.isComposing) return
  if (event.key !== 'Enter' || (!event.metaKey && !event.ctrlKey) || event.altKey || event.shiftKey) return

  event.preventDefault()
  event.stopPropagation()
  void deleteDraft()
}

function recipientSummary(addresses: string) {
  return addresses.trim() || $t('drafts.noRecipients')
}

function avatarLabel(addresses: string) {
  const first = addresses.trim().split(/[;,\s]+/)[0]
  return first ? first.slice(0, 1).toLocaleUpperCase(locale.value) : '•'
}

function formatDate(value: string) {
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return ''
  return new Intl.DateTimeFormat(locale.value, { dateStyle: 'medium', timeStyle: 'short' }).format(date)
}

onMounted(() => {
  void loadDrafts()
  window.addEventListener('keydown', onDeleteShortcut, true)
})

onUnmounted(() => window.removeEventListener('keydown', onDeleteShortcut, true))
</script>

<style scoped>
.drafts-page { padding-top: 30px; }
.drafts-view { width: min(100%, 1290px); min-height: 360px; margin: 0 auto; padding: 26px clamp(20px, 4vw, 56px) 38px; border: 1px solid var(--line); border-radius: 20px; background: var(--paper); }
.drafts-heading { position: relative; display: grid; grid-template-columns: 1fr auto 1fr; align-items: center; gap: 8px; margin: 18px 0 28px; }
.drafts-heading::before, .drafts-heading::after { height: 1px; background: var(--line); content: ''; }
.drafts-heading h1 { margin: 0 10px; font-size: clamp(34px, 4vw, 52px); font-weight: 730; letter-spacing: -2px; }
.drafts-heading p { position: absolute; top: calc(100% + 6px); left: 50%; margin: 0; color: var(--quiet); font-size: 12px; transform: translateX(-50%); }
.drafts-back { position: absolute; top: -32px; left: 0; color: var(--muted); font-size: 12px; text-decoration: none; }
.drafts-back:hover { color: var(--violet); }
.drafts-list { display: grid; margin: 0; padding: 0; list-style: none; }
.draft-row { display: flex; min-width: 0; align-items: center; gap: 12px; padding: 12px 6px; border-bottom: 1px solid var(--line); }
.draft-row:last-child { border-bottom: 0; }
.draft-open { display: flex; min-width: 0; flex: 1; align-items: center; gap: 12px; padding: 4px; border: 0; border-radius: 10px; background: transparent; color: var(--ink); text-align: left; cursor: pointer; }
.draft-open:hover { background: var(--surface-soft); }
.draft-open:focus-visible, .draft-delete:focus-visible { outline: 2px solid var(--violet); outline-offset: 2px; }
.draft-avatar { display: grid; width: 42px; height: 42px; flex: 0 0 42px; place-items: center; border-radius: 50%; background: var(--violet-wash); color: var(--violet); font-weight: 650; }
.draft-copy { display: grid; min-width: 0; flex: 1; gap: 3px; }
.draft-copy strong, .draft-meta, .draft-preview { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.draft-copy strong { font-size: 14px; font-weight: 650; }
.draft-meta, .draft-preview, .draft-date { color: var(--quiet); font-size: 12px; }
.draft-preview { color: var(--muted); }
.draft-date { flex: 0 0 auto; white-space: nowrap; }
.draft-delete { display: grid; width: 36px; height: 36px; flex: 0 0 36px; place-items: center; border: 1px solid color-mix(in srgb, var(--violet) 48%, var(--line)); border-radius: 50%; background: transparent; color: var(--violet); cursor: pointer; }
.draft-delete:hover { background: var(--violet-wash); }
.draft-delete:disabled { opacity: .55; cursor: wait; }
.draft-delete svg { width: 18px; height: 18px; fill: none; stroke: currentColor; stroke-linecap: round; stroke-linejoin: round; stroke-width: 1.5; }
.drafts-state, .drafts-empty, .drafts-error { display: grid; min-height: 220px; align-content: center; justify-items: center; gap: 8px; color: var(--muted); text-align: center; }
.drafts-empty h2, .drafts-empty p, .drafts-error p { margin: 0; }
.drafts-empty h2 { color: var(--ink); font-size: 20px; }
.drafts-primary, .drafts-error button { margin-top: 8px; padding: 10px 15px; border: 1px solid var(--violet); border-radius: 9px; background: var(--violet); color: white; font: inherit; font-size: 13px; font-weight: 650; cursor: pointer; }
.drafts-error { color: #aa3d37; }
.drafts-read-only-note { margin: 18px 0 0; color: var(--muted); font-size: 13px; }
.draft-read-only-content-shell { display: grid; width: min(100%, 720px); max-height: min(80vh, 800px); gap: 18px; overflow: auto; padding: 24px; }
.draft-read-only-header { display: flex; align-items: start; justify-content: space-between; gap: 16px; }
.draft-read-only-title { margin: 0; color: var(--ink); font-size: 22px; }
.draft-read-only-kicker { margin: 0 0 5px; color: var(--quiet); font-size: 12px; }
.draft-read-only-close { display: grid; width: 36px; height: 36px; flex: 0 0 36px; place-items: center; border: 1px solid var(--line); border-radius: 50%; background: transparent; color: var(--ink); cursor: pointer; }
.draft-read-only-close svg { width: 16px; height: 16px; fill: none; stroke: currentColor; stroke-linecap: round; stroke-width: 1.7; }
.draft-read-only-close:focus-visible { outline: 2px solid var(--accent); outline-offset: 3px; }
.draft-read-only-content-shell dl { display: grid; gap: 8px; margin: 0; }
.draft-read-only-content-shell dl div { display: grid; grid-template-columns: 54px 1fr; gap: 10px; }
.draft-read-only-content-shell dt { color: var(--quiet); }
.draft-read-only-content-shell dd { min-width: 0; margin: 0; color: var(--ink); overflow-wrap: anywhere; }
.draft-read-only-attachments { display: grid; gap: 6px; margin: 0; padding-left: 20px; color: var(--muted); }
@media (max-width: 640px) {
  .drafts-page { padding: 18px 12px 30px; }
  .drafts-view { padding: 22px 14px; border-radius: 15px; }
  .drafts-heading { margin-top: 20px; }
  .drafts-heading h1 { font-size: 34px; }
  .draft-date { display: none; }
  .draft-row { gap: 5px; padding-inline: 0; }
  .draft-open { gap: 9px; }
  .draft-avatar { width: 36px; height: 36px; flex-basis: 36px; }
  .draft-copy strong { font-size: 13px; }
  .draft-meta, .draft-preview { font-size: 11px; }
}
</style>

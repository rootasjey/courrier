<template>
  <div class="conflict" role="alert">
    <span>{{ $t('mail.replyConflict') }}</span>
    <button type="button" class="resolve" :disabled="busy" @click="open = true">{{ $t('mail.resolveDraft') }}</button>
    <NDialog
      v-model:open="open"
      :title="$t('mail.resolveDraft')"
      :description="$t('mail.replaceDraftNotice')"
      :_dialog-overlay="{ class: 'compose-confirm-overlay' }"
      :_dialog-content="{ class: 'classification-dialog compose-confirm-dialog' }"
    >
      <template #content>
        <header class="dialog-header">
          <NDialogTitle class="dialog-title">{{ $t('mail.resolveDraft') }}</NDialogTitle>
          <NDialogDescription class="screener-confirm-copy">{{ $t('mail.replaceDraftNotice') }}</NDialogDescription>
        </header>
        <footer class="dialog-actions recovery-actions">
          <button type="button" class="dialog-cancel" @click="open = false">{{ $t('common.cancel') }}</button>
          <button type="button" class="dialog-cancel" :disabled="busy" @click="open = false; emit('close')">{{ $t('mail.closeLocal') }}</button>
          <button type="button" class="dialog-save" :disabled="busy" @click="open = false; emit('reload')">{{ $t('mail.reloadDraft') }}</button>
        </footer>
      </template>
    </NDialog>
  </div>
</template>

<script setup lang="ts">
defineProps<{ busy: boolean }>()
const emit = defineEmits<{ close: [], reload: [] }>()
const open = ref(false)
const { $t } = useI18n()
</script>

<style scoped>
.conflict { color: var(--ink); font-size: 13px; line-height: 1.5; }
.resolve { background: transparent; padding: 4px; color: var(--accent); font: inherit; border: 0; cursor: pointer; text-decoration: underline; }
.recovery-actions { flex-wrap: wrap; }
</style>

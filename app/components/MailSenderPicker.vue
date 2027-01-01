<template>
  <label class="mail-sender">
    <span>{{ $t('composer.from') }}</span>
    <select v-if="senders.length" v-model="senderId" :disabled="disabled || (senders.length === 1 && !!senderId)" :aria-label="$t('composer.from')">
      <option disabled value="">{{ $t('composer.chooseSender') }}</option>
      <option v-for="sender in senders" :key="sender.id" :value="sender.id">{{ sender.address }}</option>
    </select>
    <span v-else class="unavailable" role="status">{{ $t('composer.noSender') }}</span>
  </label>
</template>

<script setup lang="ts">
import type { SenderIdentity } from '#shared/utils/sender-identity'
defineProps<{ senders: SenderIdentity[], disabled: boolean }>()
const senderId = defineModel<string>({ required: true })
const { $t } = useI18n()
</script>

<style scoped>
.mail-sender { display: flex; align-items: center; gap: 15px; min-height: 42px; min-width: 0; color: var(--quiet); font-size: 13px; border-bottom: 1px solid color-mix(in srgb, var(--line) 58%, transparent); }
.mail-sender select { max-width: 100%; min-width: 0; padding: 6px 4px; background: var(--paper); color: var(--ink); font: inherit; border: 0; border-radius: 6px; cursor: pointer; text-overflow: ellipsis; }
.mail-sender select:disabled { appearance: none; opacity: 1; cursor: default; }
.mail-sender select:focus-visible { outline: 2px solid var(--accent); }
.unavailable { color: var(--muted); line-height: 1.45; }
</style>

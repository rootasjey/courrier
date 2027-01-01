<template>
  <label class="mail-sender">
    <span>{{ $t('composer.from') }}</span>
    <!-- A draft can predate the first authorized sender, or have lost access.
         Surface the sole option without silently changing who will send it. -->
    <button
      v-if="soleSender && !senderId"
      type="button"
      class="use-sender"
      :disabled="disabled"
      @click="senderId = soleSender.id"
    >
      {{ $t('composer.useSender', { address: soleSender.address }) }}
    </button>
    <select v-else-if="senders.length" v-model="senderId" :disabled="disabled || !!soleSender" :aria-label="$t('composer.from')">
      <option disabled value="">{{ $t('composer.chooseSender') }}</option>
      <option v-for="sender in senders" :key="sender.id" :value="sender.id">{{ sender.address }}</option>
    </select>
    <span v-else class="unavailable" role="status">{{ $t('composer.noSender') }}</span>
  </label>
</template>

<script setup lang="ts">
import type { SenderIdentity } from '#shared/utils/sender-identity'
const props = defineProps<{ senders: SenderIdentity[], disabled: boolean }>()
const soleSender = computed(() => props.senders.length === 1 ? props.senders[0] : undefined)
const senderId = defineModel<string>({ required: true })
const { $t } = useI18n()
</script>

<style scoped>
.mail-sender { display: flex; align-items: center; gap: 15px; min-height: 42px; min-width: 0; color: var(--quiet); font-size: 13px; border-bottom: 1px solid color-mix(in srgb, var(--line) 58%, transparent); }
.mail-sender select { max-width: 100%; min-width: 0; padding: 6px 4px; background: var(--paper); color: var(--ink); font: inherit; border: 0; border-radius: 6px; cursor: pointer; text-overflow: ellipsis; }
.mail-sender select:disabled { appearance: none; opacity: 1; cursor: default; }
.use-sender {
  min-width: 0;
  padding: 6px 4px;
  border: 0;
  border-radius: 6px;
  background: transparent;
  font: inherit;
  font-weight: 600;
  color: var(--accent);
  overflow-wrap: anywhere;
  text-align: left;
  cursor: pointer;
}
.use-sender:hover { text-decoration: underline; text-underline-offset: 3px; }
.use-sender:disabled { opacity: .6; cursor: default; }
.mail-sender select:focus-visible, .use-sender:focus-visible { outline: 2px solid var(--accent); }
.unavailable { color: var(--muted); line-height: 1.45; }
</style>

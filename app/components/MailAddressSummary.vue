<template>
  <span class="address-summary">
    <span>{{ $t('composer.from') }}</span><strong>{{ sender }}</strong>
    <span>{{ $t('composer.to') }}</span><span>{{ to }}</span>
    <template v-if="cc"><span>{{ $t('composer.cc') }}</span><span>{{ cc }}</span></template>
    <template v-if="bcc"><span>{{ $t('composer.bcc') }}</span><span>{{ bcc }}</span></template>
    <template v-if="attachments?.length">
      <span>{{ $t('composer.attachments') }}</span>
      <span class="attachment-names"><span v-for="(file, index) in attachments" :key="index">{{ file }}</span></span>
    </template>
  </span>
</template>

<script setup lang="ts">
defineProps<{ sender: string, to: string, cc?: string, bcc?: string, attachments?: string[] }>()
const { $t } = useI18n()
</script>

<style scoped>
.address-summary { display: grid; grid-template-columns: max-content minmax(0, 1fr); gap: 5px 14px; margin-top: 12px; color: var(--ink); overflow-wrap: anywhere; }
.address-summary > :nth-child(odd) { color: var(--muted); }
.attachment-names { max-height: 22vh; overflow-y: auto; }
.attachment-names > span { display: block; }
</style>

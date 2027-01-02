<template>
  <section class="workspace-section primary-sender" aria-labelledby="primary-sender-title">
    <h2 id="primary-sender-title">{{ $t('workspace.primarySender') }}</h2>
    <p v-if="choices?.primaryLocked">{{ $t('workspace.primarySenderLocked') }}</p>
    <p v-else>{{ $t('workspace.primarySenderHint') }}</p>
    <form v-if="choices?.senders.length && !choices.primaryLocked" @submit.prevent="save">
      <select v-model="selected" :aria-label="$t('workspace.primarySender')" :disabled="busy" required>
        <option value="" disabled>{{ $t('workspace.chooseMailbox') }}</option>
        <option v-for="row in choices.senders" :key="row.id" :value="row.id">{{ row.address }}</option>
      </select>
      <button type="submit" :disabled="busy || !selected || selected === choices.primaryId">{{ $t('workspace.saveSender') }}</button>
    </form>
    <p v-else-if="choices && !choices.primaryLocked">{{ $t('workspace.noSender') }}</p>
    <p v-if="notice" role="status">{{ notice }}</p>
    <NuxtLink v-if="reauth" :to="{ path: '/mfa', query: { redirect: '/workspace' } }">{{ $t('workspace.verifyMfa') }}</NuxtLink>
  </section>
</template>

<script setup lang="ts">
import type { SenderOptions } from '#shared/utils/sender-identity'

const { $t } = useI18n()
const choices = ref<SenderOptions>()
const selected = ref('')
const notice = ref('')
const reauth = ref(false)
const busy = ref(false)

onMounted(async () => {
  try {
    choices.value = await $fetch<SenderOptions>('/api/mailboxes/senders')
    selected.value = choices.value.primaryId ?? ''
  } catch {
    notice.value = $t('workspace.loadError')
  }
})

async function save() {
  if (busy.value || !selected.value || !choices.value) return
  busy.value = true
  notice.value = ''
  reauth.value = false
  try {
    const data = await $fetch<{ primaryId: string }>('/api/workspace/primary-sender', {
      method: 'PUT', body: { senderId: selected.value },
    })
    choices.value.primaryId = data.primaryId
    notice.value = $t('workspace.senderSaved')
  } catch (error) {
    const details = (error as { data?: { code?: string, data?: { code?: string } } })?.data
    reauth.value = (details?.code ?? details?.data?.code) === 'mfa_required'
    notice.value = $t(reauth.value ? 'workspace.mfaRequired' : 'workspace.senderFailed')
  } finally {
    busy.value = false
  }
}
</script>

<style scoped>
.primary-sender h2 { font-size: 16px; margin: 0 0 8px; }
.primary-sender p { color: var(--muted); font-size: 13px; line-height: 1.5; margin: 8px 0; }
.primary-sender form { display: flex; flex-wrap: wrap; gap: 12px; margin-top: 16px; }
.primary-sender select, .primary-sender button { max-width: 100%; padding: 9px 12px; color: var(--ink); background: var(--paper); border: 1px solid var(--line); border-radius: 9px; font: inherit; font-size: 13px; }
.primary-sender button { background: var(--accent); border-color: var(--accent); color: var(--accent-ink, white); cursor: pointer; }
.primary-sender button:disabled { opacity: .55; cursor: default; }
</style>

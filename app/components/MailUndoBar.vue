<template>
  <Teleport to="body">
    <div v-if="visible.length" class="mail-undo-stack">
      <div v-for="item in visible" :key="item.id" class="mail-undo">
        <span class="i-tabler-clock" aria-hidden="true" />
        <span role="status">
          {{ item.error ? $t('composer.undoError') : remaining(item.end) > 0 ? $t('composer.pendingSend') : $t('composer.sending') }}
          <span v-if="remaining(item.end) > 0" aria-hidden="true">{{ remaining(item.end) }} s</span>
        </span>
        <button v-if="remaining(item.end) > 0" type="button" :disabled="item.cancelling" @click="cancel(item)">
          {{ $t('composer.undoSend') }}
        </button>
      </div>
    </div>
  </Teleport>
</template>

<script setup lang="ts">
const { $t } = useI18n()
const { visible, cancel } = useUndoSend()
const now = ref(Date.now())
const remaining = (end: number) => Math.max(0, Math.ceil((end - now.value) / 1000))
watch(() => visible.value.length, (count, _, cleanup) => {
  if (!count) return
  now.value = Date.now()
  const tick = setInterval(() => { now.value = Date.now() }, 100)
  cleanup(() => clearInterval(tick))
}, { immediate: true })
</script>

<style scoped>
.mail-undo-stack {
  position: fixed;
  inset: auto auto max(18px, env(safe-area-inset-bottom)) 50%;
  transform: translateX(-50%);
  display: grid;
  gap: 8px;
  width: max-content;
  max-width: calc(100vw - 24px);
  z-index: 300;
}
.mail-undo {
  display: flex;
  gap: 10px;
  align-items: center;
  background: var(--ink);
  color: var(--paper);
  padding: 8px 10px 8px 18px;
  font-size: 14px;
  font-weight: 600;
  font-variant-numeric: tabular-nums;
  border-radius: 16px;
  box-shadow: 0 6px 26px #0003;
}
.mail-undo button {
  background: var(--paper);
  color: var(--ink);
  padding: 10px 14px;
  border: none;
  border-radius: 11px;
  font: inherit;
  cursor: pointer;
}
.mail-undo button:focus-visible { outline: 2px solid currentColor; outline-offset: -5px; }
.mail-undo button:disabled { opacity: .7; cursor: progress; }
</style>

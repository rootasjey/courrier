<template>
  <Teleport to="body">
    <div v-if="visible.length" class="mail-undo-stack" :class="{ 'is-writing': editing }">
      <div v-for="item in visible" :key="item.id" class="mail-undo">
        <span v-if="item.phase === 'pending'" class="i-tabler-clock" aria-hidden="true" />
        <span class="undo-copy" role="status">
          <strong v-if="visible.length > 1 || editing">{{ item.subject || $t('drafts.noSubject') }}</strong>
          <span v-if="item.phase === 'restored'">{{ $t('composer.sendCancelled') }}</span>
          <span v-else-if="item.phase === 'failed'">{{ $t('composer.sendError') }}</span>
          <span v-else-if="item.phase === 'uncertain'">{{ $t('composer.checkDelivery') }}</span>
          <span v-else-if="item.error">{{ $t('composer.undoError') }}</span>
          <span v-else-if="remaining(item.end) > 0">{{ $t('composer.pendingSend') }} <span aria-hidden="true">{{ remaining(item.end) }} s</span></span>
          <span v-else>{{ $t('composer.sending') }}</span>
        </span>
        <button v-if="item.phase === 'pending' && remaining(item.end) > 0" type="button" :disabled="item.cancelling" @click="cancel(item)">
          {{ $t('composer.undoSend') }}
        </button>
        <template v-else-if="item.phase !== 'pending'">
          <button v-if="item.phase !== 'uncertain'" type="button" :disabled="Boolean(resuming)" @click="resume(item)">
            {{ $t('composer.resumeDraft') }}
          </button>
          <button class="dismiss" type="button" :aria-label="$t('composer.dismissNotice')" @click="dismiss(item)">×</button>
        </template>
      </div>
    </div>
  </Teleport>
</template>

<script setup lang="ts">
const { $t } = useI18n()
const { visible, editing, resuming, cancel, resume, dismiss } = useUndoSend()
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
  max-height: 45dvh;
  overflow: auto;
  border-radius: 16px;
  z-index: 300;
}
.mail-undo-stack.is-writing { bottom: max(100px, calc(env(safe-area-inset-bottom) + 92px)); }
.mail-undo {
  min-width: 0;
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
.undo-copy { display: grid; min-width: 0; gap: 2px; max-width: min(320px, 45vw); }
.undo-copy strong { font-size: 12px; opacity: .8; overflow: hidden; white-space: nowrap; text-overflow: ellipsis; }
.mail-undo .dismiss { font-size: 20px; line-height: 1; background: transparent; color: inherit; padding: 8px; }
.mail-undo .i-tabler-clock { flex-shrink: 0; }
.mail-undo button { max-width: 48vw; }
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

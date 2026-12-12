<template>
  <fieldset class="workspace-tag-color-picker" :class="{ 'is-inline-editor': inlineEditor }">
    <legend>{{ label }} <span>· {{ $t(`tags.colors.${modelValue}`) }}</span></legend>
    <div class="workspace-tag-color-options">
      <NTooltip v-for="color in colors" :key="color" :content="$t(`tags.colors.${color}`)">
        <button
          class="workspace-tag-color-option"
          :class="[`tag-color-${color}`, { 'is-selected': modelValue === color }]"
          type="button"
          :aria-label="$t(`tags.colors.${color}`)"
          :aria-pressed="modelValue === color"
          @click="modelValue = color"
        >
          <span class="workspace-tag-color-dot" :class="`tag-color-${color}`" aria-hidden="true" />
        </button>
      </NTooltip>
    </div>
  </fieldset>
</template>

<script setup lang="ts">
const colors = ['rose', 'violet', 'amber', 'teal', 'green', 'blue'] as const
const { $t } = useI18n()
defineProps<{ label: string, inlineEditor?: boolean }>()
const modelValue = defineModel<typeof colors[number]>({ required: true })
</script>

<style scoped>
.workspace-tag-color-picker {
  min-width: 0;
  margin: 0;
  padding: 0;
  border: 0;
}

.workspace-tag-color-picker.is-inline-editor { padding-top: 1px; }

.workspace-tag-color-picker legend {
  margin-bottom: 8px;
  padding: 0;
  color: var(--muted);
  font-size: 12px;
  font-weight: 650;
}

.workspace-tag-color-picker legend span { color: var(--quiet); font-weight: 500; }
.workspace-tag-color-options { display: flex; align-items: center; gap: 9px; }

.workspace-tag-color-option {
  display: grid;
  width: 27px;
  height: 27px;
  flex: 0 0 27px;
  place-items: center;
  padding: 0;
  border: 0;
  border-radius: 50%;
  background: transparent;
  cursor: pointer;
}

.workspace-tag-color-option.is-selected { box-shadow: 0 0 0 2px var(--paper), 0 0 0 3.5px var(--tag-color); }
.workspace-tag-color-option:focus-visible { outline: 2px solid var(--accent); outline-offset: 4px; }
.workspace-tag-color-dot { display: block; width: 20px; height: 20px; border: 1px solid color-mix(in srgb, var(--tag-color) 22%, transparent); border-radius: 50%; background: var(--tag-color); }

@media (max-width: 520px) {
  .workspace-tag-color-options { gap: 11px; }
}
</style>

<template>
  <section class="inbox-filters" :aria-label="$t('mail.filters')">
    <div class="inbox-filters-desktop">
      <div class="inbox-filter-field" role="group" :aria-label="$t('mail.filterByMailbox')">
        <span class="inbox-filter-label">{{ $t('mail.filterByMailbox') }}</span>
        <NCombobox
          class="inbox-filter-combobox"
          :items="mailboxOptions"
          :model-value="selectedMailboxOption"
          value-key="value"
          by="value"
          :_combobox-input="{ placeholder: $t('mail.searchFilterOptions'), autocomplete: 'off' }"
          :_combobox-list="{ align: 'start', side: 'bottom', sideOffset: 6, class: 'inbox-filter-list z-[120]' }"
          :_combobox-viewport="{ class: 'inbox-filter-viewport' }"
          :_combobox-trigger="{ class: 'inbox-filter-trigger', trailing: 'i-lucide-chevron-down', ariaLabel: $t('mail.filterByMailboxCurrent', { value: selectedMailboxOption?.label ?? '' }) }"
          :_combobox-item="{ class: 'inbox-filter-item' }"
          :text-empty="$t('mail.noFilterOptionsFound')"
          @update:model-value="emit('update:mailboxScope', $event?.value ?? '')"
        >
          <template #trigger>
            <span class="inbox-filter-trigger-label">{{ selectedMailboxOption?.label }}</span>
          </template>
        </NCombobox>
      </div>

      <div class="inbox-filter-field" role="group" :aria-label="$t('mail.filterByRecipient')">
        <span class="inbox-filter-label">{{ $t('mail.filterByRecipient') }}</span>
        <NCombobox
          class="inbox-filter-combobox"
          :items="recipientOptions"
          :model-value="selectedRecipientOption"
          value-key="value"
          by="value"
          :_combobox-input="{ placeholder: $t('mail.searchFilterOptions'), autocomplete: 'off' }"
          :_combobox-list="{ align: 'start', side: 'bottom', sideOffset: 6, class: 'inbox-filter-list z-[120]' }"
          :_combobox-viewport="{ class: 'inbox-filter-viewport' }"
          :_combobox-trigger="{ class: 'inbox-filter-trigger', trailing: 'i-lucide-chevron-down', ariaLabel: $t('mail.filterByRecipientCurrent', { value: selectedRecipientOption?.label ?? '' }) }"
          :_combobox-item="{ class: 'inbox-filter-item' }"
          :text-empty="$t('mail.noFilterOptionsFound')"
          @update:model-value="emit('update:recipient', $event?.value ?? '')"
        >
          <template #trigger>
            <span class="inbox-filter-trigger-label">{{ selectedRecipientOption?.label }}</span>
          </template>
        </NCombobox>
      </div>
    </div>

    <div class="inbox-filters-mobile">
      <NDrawer
        :title="$t('mail.filters')"
        :description="$t('mail.filtersDrawerDescription')"
        direction="bottom"
        :modal="true"
        :dismissible="true"
        :should-scale-background="false"
        :una="{ drawerContent: 'mail-mobile-drawer-content inbox-filter-drawer z-[120]', drawerOverlay: 'mail-mobile-drawer-overlay z-[119]', drawerHeader: 'mail-mobile-drawer-header', drawerTitle: 'mail-mobile-drawer-title', drawerDescription: 'mail-mobile-drawer-description', drawerFooter: 'mail-mobile-drawer-footer' }"
      >
        <template #trigger="{ open }">
          <button class="inbox-filter-mobile-trigger" type="button" :aria-expanded="open" :aria-label="activeFilterCount ? $t('mail.filtersActiveCount', { count: activeFilterCount }) : $t('mail.filters')">
            <span>{{ $t('mail.filters') }}</span>
            <span v-if="activeFilterCount" class="inbox-filter-count" aria-hidden="true">{{ activeFilterCount }}</span>
          </button>
        </template>
        <template #body>
          <div class="inbox-filter-mobile-fields">
            <div class="inbox-filter-mobile-field">
              <span class="inbox-filter-label">{{ $t('mail.filterByMailbox') }}</span>
              <p class="inbox-filter-help">{{ $t('mail.mailboxScopeFilterDescription') }}</p>
              <NCombobox
                class="inbox-filter-combobox"
                :items="mailboxOptions"
                :model-value="selectedMailboxOption"
                value-key="value"
                by="value"
                :_combobox-input="{ placeholder: $t('mail.searchFilterOptions'), autocomplete: 'off' }"
                :_combobox-list="{ align: 'start', side: 'top', sideOffset: 6, class: 'inbox-filter-list z-[130]' }"
                :_combobox-viewport="{ class: 'inbox-filter-viewport' }"
                :_combobox-trigger="{ class: 'inbox-filter-trigger', trailing: 'i-lucide-chevron-down', ariaLabel: $t('mail.filterByMailboxCurrent', { value: selectedMailboxOption?.label ?? '' }) }"
                :_combobox-item="{ class: 'inbox-filter-item' }"
                :text-empty="$t('mail.noFilterOptionsFound')"
                @update:model-value="emit('update:mailboxScope', $event?.value ?? '')"
              >
                <template #trigger>
                  <span class="inbox-filter-trigger-label">{{ selectedMailboxOption?.label }}</span>
                </template>
              </NCombobox>
            </div>

            <div class="inbox-filter-mobile-field">
              <span class="inbox-filter-label">{{ $t('mail.filterByRecipient') }}</span>
              <p class="inbox-filter-help">{{ $t('mail.recipientFilterDescription') }}</p>
              <NCombobox
                class="inbox-filter-combobox"
                :items="recipientOptions"
                :model-value="selectedRecipientOption"
                value-key="value"
                by="value"
                :_combobox-input="{ placeholder: $t('mail.searchFilterOptions'), autocomplete: 'off' }"
                :_combobox-list="{ align: 'start', side: 'top', sideOffset: 6, class: 'inbox-filter-list z-[130]' }"
                :_combobox-viewport="{ class: 'inbox-filter-viewport' }"
                :_combobox-trigger="{ class: 'inbox-filter-trigger', trailing: 'i-lucide-chevron-down', ariaLabel: $t('mail.filterByRecipientCurrent', { value: selectedRecipientOption?.label ?? '' }) }"
                :_combobox-item="{ class: 'inbox-filter-item' }"
                :text-empty="$t('mail.noFilterOptionsFound')"
                @update:model-value="emit('update:recipient', $event?.value ?? '')"
              >
                <template #trigger>
                  <span class="inbox-filter-trigger-label">{{ selectedRecipientOption?.label }}</span>
                </template>
              </NCombobox>
            </div>
          </div>
        </template>
        <template #footer>
          <NDrawerClose as-child>
            <button class="mail-mobile-drawer-close" type="button">{{ $t('palette.close') }}</button>
          </NDrawerClose>
        </template>
      </NDrawer>
      <p v-if="activeFilterCount" class="inbox-filter-active-summary" :aria-label="$t('mail.activeFilters')">
        <span v-if="selectedMailboxScope">{{ $t('mail.filterByMailbox') }}: {{ selectedMailboxOption?.label }}</span>
        <span v-if="selectedRecipientAddress">{{ $t('mail.filterByRecipient') }}: {{ selectedRecipientOption?.label }}</span>
      </p>
      <p v-if="loadError" class="inbox-filter-error inbox-filter-error-mobile" role="alert">
        {{ $t('mail.mailboxFilterLoadError') }}
        <button type="button" @click="emit('retry')">{{ $t('mail.retry') }}</button>
      </p>
    </div>

    <p v-if="loadError" class="inbox-filter-error inbox-filter-error-desktop" role="alert">
      {{ $t('mail.mailboxFilterLoadError') }}
      <button type="button" @click="emit('retry')">{{ $t('mail.retry') }}</button>
    </p>
  </section>
</template>

<script setup lang="ts">
import { computed } from 'vue'

type Mailbox = { address: string, domain: string }
type FilterOption = { value: string, label: string }
type FilterGroup = { label: string, items: FilterOption[] }

const props = defineProps<{
  mailboxes: Mailbox[]
  selectedMailboxScope: string
  selectedRecipientAddress: string
  loadError: boolean
}>()

const emit = defineEmits<{
  'update:mailboxScope': [value: string]
  'update:recipient': [value: string]
  retry: []
}>()

const { $t } = useI18n()

const domains = computed(() => [...new Set(props.mailboxes.map(mailbox => mailbox.domain))].sort((a, b) => a.localeCompare(b)))
const mailboxOptions = computed<FilterGroup[]>(() => {
  const generalOptions: FilterOption[] = [{ value: '', label: $t('mail.allAccessibleMailboxes') }]
  if (props.selectedMailboxScope && !props.mailboxes.some(mailbox =>
    `domain:${mailbox.domain}` === props.selectedMailboxScope || `mailbox:${mailbox.address}` === props.selectedMailboxScope,
  )) {
    generalOptions.push({ value: props.selectedMailboxScope, label: props.selectedMailboxScope.replace(/^(domain|mailbox):/, '') })
  }

  return [
    { label: $t('mail.filterGeneralGroup'), items: generalOptions },
    { label: $t('mail.domains'), items: domains.value.map(domain => ({ value: `domain:${domain}`, label: domain })) },
    { label: $t('mail.mailboxes'), items: props.mailboxes.map(mailbox => ({ value: `mailbox:${mailbox.address}`, label: mailbox.address })) },
  ].filter(group => group.items.length)
})

const recipientOptions = computed<FilterOption[]>(() => {
  const options = [{ value: '', label: $t('mail.allRecipients') }]
  if (props.selectedRecipientAddress && !props.mailboxes.some(mailbox => mailbox.address === props.selectedRecipientAddress)) {
    options.push({ value: props.selectedRecipientAddress, label: props.selectedRecipientAddress })
  }
  options.push(...props.mailboxes.map(mailbox => ({ value: mailbox.address, label: mailbox.address })))
  return options
})

const selectedMailboxOption = computed(() => mailboxOptions.value.flatMap(group => group.items).find(option => option.value === props.selectedMailboxScope) ?? mailboxOptions.value[0]?.items[0])
const selectedRecipientOption = computed(() => recipientOptions.value.find(option => option.value === props.selectedRecipientAddress) ?? recipientOptions.value[0])
const activeFilterCount = computed(() => Number(Boolean(props.selectedMailboxScope)) + Number(Boolean(props.selectedRecipientAddress)))
</script>

<style>
.inbox-filters { width: 100%; margin-top: 16px; }
.inbox-filters-desktop { display: flex; justify-content: center; gap: 12px; }
.inbox-filter-field { display: grid; min-width: 220px; max-width: 340px; gap: 5px; text-align: left; }
.inbox-filter-label { color: var(--muted); font-size: 11px; font-weight: 650; letter-spacing: .015em; }
.inbox-filter-combobox { min-width: 0; }
.inbox-filter-trigger { width: 100%; min-height: 38px; justify-content: space-between; gap: 10px; padding: 7px 10px; border: 1px solid var(--line); border-radius: 9px; background: var(--paper); color: var(--ink); font: inherit; font-size: 12px; text-align: left; }
.inbox-filter-trigger:hover { border-color: color-mix(in srgb, var(--accent) 42%, var(--line)); background: var(--surface-soft); }
.inbox-filter-trigger:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
.inbox-filter-trigger-label { display: block; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.inbox-filter-list { width: min(360px, calc(100vw - 24px)); min-width: min(300px, calc(100vw - 32px)); max-width: min(360px, calc(100vw - 24px)); max-height: min(340px, calc(100dvh - 32px)); overflow: hidden; border: 1px solid var(--line); border-radius: 12px; background: var(--paper); color: var(--ink); box-shadow: 0 12px 30px rgb(33 43 38 / 14%); }
.inbox-filter-viewport { max-height: min(300px, calc(100dvh - 100px)); overflow-y: auto; overscroll-behavior: contain; padding: 5px; }
.inbox-filter-item { min-height: 36px; border-radius: 7px; color: var(--ink); font-size: 12px; overflow-wrap: anywhere; white-space: normal; }
.inbox-filter-item[data-highlighted] { background: var(--accent-wash); color: var(--accent); }
.inbox-filters-mobile { display: none; }
.inbox-filter-error { display: flex; flex-wrap: wrap; align-items: center; justify-content: center; gap: 8px; margin: 8px 0 0; color: var(--error); font-size: 12px; text-align: center; }
.inbox-filter-error-mobile { display: none; }
.inbox-filter-error button { border: 0; background: transparent; color: inherit; font: inherit; text-decoration: underline; text-underline-offset: 2px; cursor: pointer; }
.inbox-filter-error button:focus-visible { outline: 2px solid currentColor; outline-offset: 2px; }

@media (max-width: 720px) {
  .inbox-filters { grid-column: 1 / -1; margin-top: 14px; }
  .inbox-filters-desktop, .inbox-filter-error-desktop { display: none; }
  .inbox-filters-mobile { display: grid; justify-items: center; gap: 8px; }
  .inbox-filter-error-mobile { display: flex; }
  .inbox-filter-mobile-trigger { display: inline-flex; min-height: 38px; align-items: center; gap: 8px; padding: 6px 12px; border: 1px solid var(--line); border-radius: 999px; background: var(--paper); color: var(--ink); font: inherit; font-size: 12px; font-weight: 650; cursor: pointer; }
  .inbox-filter-mobile-trigger:hover { background: var(--accent-wash); color: var(--accent); }
  .inbox-filter-mobile-trigger:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
  .inbox-filter-count { display: grid; min-width: 20px; height: 20px; place-items: center; padding: 0 5px; border-radius: 999px; background: var(--accent-wash); color: var(--accent); font-size: 11px; }
  .inbox-filter-active-summary { display: grid; max-width: 100%; gap: 2px; margin: 0; color: var(--muted); font-size: 11px; line-height: 1.5; text-align: center; overflow-wrap: anywhere; }
  .inbox-filter-mobile-fields { display: grid; gap: 22px; padding: 4px 18px 20px; }
  .inbox-filter-mobile-field { display: grid; gap: 7px; }
  .inbox-filter-mobile-field .inbox-filter-label { color: var(--ink); font-size: 13px; }
  .inbox-filter-help { margin: 0; color: var(--muted); font-size: 12px; line-height: 1.5; }
  .inbox-filter-drawer { display: flex; max-height: min(82dvh, 680px); flex-direction: column; }
  .inbox-filter-mobile-fields { min-height: 0; flex: 1 1 auto; overflow-y: auto; overscroll-behavior: contain; }
}
</style>

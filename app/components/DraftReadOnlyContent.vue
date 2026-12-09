<script lang="ts">
import { defineComponent, h, type PropType, type VNodeChild } from 'vue'
import type { DraftReadOnlyNode } from '~/utils/draft-read-only-content'

export default defineComponent({
  props: {
    nodes: { type: Array as PropType<DraftReadOnlyNode[]>, required: true },
  },
  setup(props) {
    function renderNode(node: DraftReadOnlyNode): VNodeChild {
      const children = node.children?.length
        ? node.children.map(renderNode)
        : node.text ?? ''
      return h(node.tag, node.attrs || {}, children)
    }

    return () => h('div', { class: 'draft-read-only-content' }, props.nodes.map(renderNode))
  },
})
</script>

<style scoped>
.draft-read-only-content { display: grid; gap: 10px; min-width: 0; color: var(--message-body); font-size: 15px; line-height: 1.75; }
.draft-read-only-content :deep(p), .draft-read-only-content :deep(h1), .draft-read-only-content :deep(h2), .draft-read-only-content :deep(h3), .draft-read-only-content :deep(blockquote), .draft-read-only-content :deep(pre) { margin: 0; }
.draft-read-only-content :deep(h1), .draft-read-only-content :deep(h2), .draft-read-only-content :deep(h3) { color: var(--ink); line-height: 1.3; }
.draft-read-only-content :deep(ul), .draft-read-only-content :deep(ol) { display: grid; gap: 4px; margin: 0; padding-left: 24px; }
.draft-read-only-content :deep(blockquote) { padding-left: 14px; border-left: 2px solid var(--line); color: var(--muted); }
.draft-read-only-content :deep(pre) { overflow-x: auto; padding: 12px; border-radius: 8px; background: var(--surface-soft); font: 13px/1.6 ui-monospace, SFMono-Regular, Menlo, monospace; white-space: pre-wrap; }
.draft-read-only-content :deep(a) { color: var(--accent); text-decoration: underline; text-underline-offset: 3px; }
.draft-read-only-content :deep(.draft-read-only-link) { display: inline; }
.draft-read-only-content :deep(.draft-read-only-link-destination) { display: block; overflow-wrap: anywhere; color: var(--muted); font-size: 12px; }
.draft-read-only-content :deep(img) { display: block; max-width: 100%; height: auto; border-radius: 8px; }
.draft-read-only-content :deep(hr) { width: 100%; border: 0; border-top: 1px solid var(--line); }
</style>

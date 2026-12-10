export type DraftReadOnlyAttachment = {
  id: string
  filename: string
  disposition: 'attachment' | 'inline'
}

export type DraftReadOnlyNode = {
  tag: string
  text?: string
  attrs?: Record<string, string>
  children?: DraftReadOnlyNode[]
}

type DraftContentNode = {
  type?: unknown
  text?: unknown
  attrs?: Record<string, unknown>
  marks?: Array<{ type?: unknown, attrs?: Record<string, unknown> }>
  content?: DraftContentNode[]
}

function textContent(node: DraftContentNode): string {
  if (node.type === 'text') return typeof node.text === 'string' ? node.text : ''
  return (node.content || []).map(textContent).join('')
}

function safeHref(value: unknown): string | null {
  if (typeof value !== 'string' || !value.trim()) return null
  try {
    if (!/^(https?:\/\/|mailto:)/i.test(value.trim())) return null
    const href = new URL(value.trim(), 'https://courrier.invalid')
    return ['http:', 'https:', 'mailto:'].includes(href.protocol) ? href.href : null
  } catch {
    return null
  }
}

function markedText(node: DraftContentNode): DraftReadOnlyNode {
  let result: DraftReadOnlyNode = { tag: 'span', text: typeof node.text === 'string' ? node.text : '' }
  for (const mark of node.marks || []) {
    if (mark.type === 'bold') result = { tag: 'strong', children: [result] }
    else if (mark.type === 'italic') result = { tag: 'em', children: [result] }
    else if (mark.type === 'strike') result = { tag: 's', children: [result] }
    else if (mark.type === 'code') result = { tag: 'code', children: [result] }
    else if (mark.type === 'link') {
      const href = safeHref(mark.attrs?.href)
      if (!href) continue
      const label = textContent(node)
      const visibleDestination = label.trim() && label.trim() !== href
        ? [{ tag: 'small', attrs: { class: 'draft-read-only-link-destination' }, text: href }]
        : []
      result = {
        tag: 'span',
        attrs: { class: 'draft-read-only-link' },
        children: [
          { tag: 'a', attrs: { href, target: '_blank', rel: 'noopener noreferrer' }, children: [result] },
          ...visibleDestination,
        ],
      }
    }
  }
  return result
}

function renderNode(node: DraftContentNode, draftId: string, attachments: Map<string, DraftReadOnlyAttachment>): DraftReadOnlyNode[] {
  const children = (node.content || []).flatMap(child => renderNode(child, draftId, attachments))
  switch (node.type) {
    case 'doc': return children
    case 'text': return [markedText(node)]
    case 'paragraph': return [{ tag: 'p', children }]
    case 'heading': {
      const level = Number(node.attrs?.level)
      const tag = `h${Number.isInteger(level) && level >= 1 && level <= 3 ? level : 1}`
      return [{ tag, children }]
    }
    case 'bulletList': return [{ tag: 'ul', children }]
    case 'orderedList': return [{ tag: 'ol', children }]
    case 'listItem': return [{ tag: 'li', children }]
    case 'blockquote': return [{ tag: 'blockquote', children }]
    case 'codeBlock': return [{ tag: 'pre', children: [{ tag: 'code', children }] }]
    case 'hardBreak': return [{ tag: 'br' }]
    case 'horizontalRule': return [{ tag: 'hr' }]
    case 'image': {
      const src = typeof node.attrs?.src === 'string' ? node.attrs.src : ''
      const match = src.match(new RegExp(`^/api/outgoing-drafts/${draftId}/attachments/([a-f0-9-]+)/content$`, 'i'))
      const attachment = match ? attachments.get(match[1]!) : undefined
      if (!attachment || attachment.disposition !== 'inline') return []
      return [{
        tag: 'img',
        attrs: {
          src: `/api/outgoing-drafts/${encodeURIComponent(draftId)}/attachments/${encodeURIComponent(attachment.id)}/content`,
          alt: typeof node.attrs?.alt === 'string' && node.attrs.alt ? node.attrs.alt : attachment.filename,
          loading: 'lazy',
        },
      }]
    }
    default: return children
  }
}

export function draftReadOnlyContent(
  content: unknown,
  draftId: string,
  rows: DraftReadOnlyAttachment[],
): DraftReadOnlyNode[] {
  if (!content || typeof content !== 'object' || !draftId) return []
  const attachments = new Map(rows.map(row => [row.id.toLowerCase(), row]))
  return renderNode(content as DraftContentNode, draftId, attachments)
}

import assert from 'node:assert/strict'
import test from 'node:test'
import { draftReadOnlyContent } from '../app/utils/draft-read-only-content.ts'

function flatten(nodes: ReturnType<typeof draftReadOnlyContent>) {
  return nodes.flatMap((node) => [node, ...flatten(node.children || [])])
}

test('read-only rendering preserves formatting, safe link destinations, and inline images', () => {
  const draftId = '00000000-0000-4000-8000-000000000001'
  const attachmentId = '00000000-0000-4000-8000-000000000002'
  const nodes = draftReadOnlyContent({
    type: 'doc',
    content: [
      { type: 'heading', attrs: { level: 2 }, content: [{ type: 'text', text: 'Planning' }] },
      { type: 'paragraph', content: [
        { type: 'text', text: 'Project page', marks: [{ type: 'link', attrs: { href: 'https://example.test/project' } }] },
        { type: 'text', text: ' safe', marks: [{ type: 'bold' }] },
      ] },
      { type: 'bulletList', content: [{ type: 'listItem', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'One' }] }] }] },
      { type: 'paragraph', content: [{
        type: 'image',
        attrs: { src: `/api/outgoing-drafts/${draftId}/attachments/${attachmentId}/content`, alt: 'Diagram' },
      }] },
      { type: 'paragraph', content: [{ type: 'text', text: 'unsafe', marks: [{ type: 'link', attrs: { href: 'javascript:alert(1)' } }] }] },
    ],
  }, draftId, [
    { id: attachmentId, filename: 'diagram.png', disposition: 'inline' },
    { id: '00000000-0000-4000-8000-000000000003', filename: 'notes.txt', disposition: 'attachment' },
  ])

  const all = flatten(nodes)
  assert.ok(all.some(node => node.tag === 'h2' && node.children?.[0]?.text === 'Planning'))
  assert.ok(all.some(node => node.tag === 'ul'))
  assert.ok(all.some(node => node.tag === 'strong' && node.children?.[0]?.text === ' safe'))
  assert.ok(all.some(node => node.tag === 'a' && node.attrs?.href === 'https://example.test/project'))
  assert.ok(all.some(node => node.tag === 'small' && node.text === 'https://example.test/project'))
  assert.ok(all.some(node => node.tag === 'img' && node.attrs?.alt === 'Diagram'
    && node.attrs?.src === `/api/outgoing-drafts/${draftId}/attachments/${attachmentId}/content`))
  assert.ok(!all.some(node => node.tag === 'a' && node.attrs?.href?.startsWith('javascript:')))
})

test('invalid documents and non-inline or unlisted image sources render no unsafe image', () => {
  assert.deepEqual(draftReadOnlyContent(null, 'draft-id', []), [])
  const id = '00000000-0000-4000-8000-000000000003'
  const content = { type: 'doc', content: [{
    type: 'image', attrs: { src: `/api/outgoing-drafts/draft-id/attachments/${id}/content`, alt: 'hidden' },
  }] }
  assert.deepEqual(draftReadOnlyContent(content, 'draft-id', []), [])
  assert.deepEqual(draftReadOnlyContent(content, 'draft-id', [
    { id, filename: 'notes.png', disposition: 'attachment' },
  ]), [])
})

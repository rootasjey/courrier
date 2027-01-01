import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import { setImmediate as flush } from 'node:timers/promises'
import { ref } from 'vue'
import { createSendTracker, type EditorHost } from '../app/utils/send-tracker.ts'

const reply = { kind: 'reply', target: 'm1', subject: 'Reply' } as const
const message = { kind: 'message', target: 'd2', subject: 'Second' } as const

function fixture(t: TestContext) {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 100 })
  const scope = ref('account:workspace')
  const opened: string[] = []
  const checks: string[] = []
  let count = 0
  let refreshes = 0
  let path = '/mail/inbox/threads/t1?message=m1'
  const deps: Parameters<typeof createSendTracker>[0] = {
    scope,
    currentPath: () => path,
    navigate: async target => { path = target },
    refresh: () => { refreshes++ },
    enqueue: async () => ({ jobId: String(++count), dueAt: 10_100, serverNow: 100 }),
    check: async id => { checks.push(id); return { state: 'sent' } },
    revoke: async () => ({ state: 'cancelled' }),
  }
  const tracker = createSendTracker(deps)
  const editor: EditorHost = {
    busy: () => false,
    park: async () => true,
    open: draft => { opened.push(draft.target); return true },
  }
  const disconnect = tracker.connect(editor)
  return { tracker, editor, disconnect, deps, opened, checks, refreshes: () => refreshes }
}

test('receipt frees the editor immediately; cancellation restores only the targeted draft', async (t) => {
  const { tracker, opened, checks } = fixture(t)
  await tracker.submit('reply', {}, reply)
  await tracker.submit('message', {}, message)
  const [first, second] = tracker.visible.value
  assert.ok(first && second)
  assert.equal(first.end, 10_100)
  assert.deepEqual(checks, [])
  await tracker.cancel(first)
  await flush()
  assert.deepEqual(opened, ['m1'])
  assert.deepEqual(tracker.visible.value.map(n => n.id), [second.id])
  t.mock.timers.tick(10_000)
  await flush()
  assert.deepEqual(checks, [second.id])
  assert.equal(tracker.visible.value.length, 0)
})

test('undo cannot replace new writing, including when parking the new draft fails', async (t) => {
  const { tracker, editor, opened } = fixture(t)
  await tracker.submit('message', {}, message)
  const notice = tracker.visible.value[0]!
  editor.busy = () => true
  editor.park = async () => false
  await tracker.cancel(notice)
  await flush()
  assert.equal(notice.phase, 'restored')
  assert.deepEqual(opened, [])
  await tracker.resume(notice)
  assert.deepEqual(opened, [])
  editor.park = async () => { editor.busy = () => false; return true }
  await tracker.resume(notice)
  assert.deepEqual(opened, ['d2'])
  assert.equal(tracker.visible.value.length, 0)
})

test('a later view can undo a reply and resume the right thread after mounting', async (t) => {
  const { tracker, disconnect, deps, editor, opened } = fixture(t)
  await tracker.submit('reply', {}, reply)
  const notice = tracker.visible.value[0]!
  disconnect()
  await deps.navigate('/mail/inbox')
  tracker.connect({ ...editor, open: () => false })
  await tracker.cancel(notice)
  await flush()
  assert.equal(deps.currentPath(), notice.origin)
  assert.deepEqual(opened, [])
  tracker.connect(editor)
  await flush()
  assert.deepEqual(opened, ['m1'])
})

test('a failed post does not queue, and a late status cannot restore across workspaces', async (t) => {
  const { tracker, deps, opened, refreshes } = fixture(t)
  const enqueue = deps.enqueue
  deps.enqueue = async () => { throw { data: { statusMessage: 'Rejected' } } }
  await assert.rejects(tracker.submit('message', {}, message))
  assert.equal(tracker.visible.value.length, 0)
  deps.enqueue = enqueue
  await tracker.submit('message', {}, message)
  const cancel = tracker.cancel(tracker.visible.value[0]!)
  deps.scope.value = 'account:other'
  await cancel
  deps.scope.value = 'account:workspace'
  await flush()
  assert.equal(tracker.visible.value.length, 0)
  assert.deepEqual(opened, [])
  assert.equal(refreshes(), 0)
})

test('a late delivery failure never interrupts the current editor or reports success', async (t) => {
  const { tracker, deps, opened } = fixture(t)
  deps.check = async () => ({ state: 'failed' })
  await tracker.submit('message', {}, message)
  t.mock.timers.tick(10_000)
  await flush()
  assert.equal(tracker.visible.value[0]?.phase, 'failed')
  assert.deepEqual(opened, [])
})

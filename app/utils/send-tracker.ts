import { computed, nextTick, reactive, ref, shallowRef, watch, type Ref } from 'vue'

type Ticket = { jobId: string, dueAt: number, serverNow: number }
type Status = { state: 'pending' | 'dispatching' | 'cancelled' | 'sent' | 'failed' | 'uncertain' }
type Draft = { kind: 'reply' | 'message', target: string, subject: string }
type Notice = Draft & {
  id: string
  scope: string
  origin: string
  end: number
  phase: 'pending' | 'restored' | 'failed' | 'uncertain'
  cancelling: boolean
  error: boolean
}

export type EditorHost = {
  busy: () => boolean
  park: () => Promise<boolean>
  open: (draft: Draft) => boolean
}

type Dependencies = {
  scope: Ref<string>
  currentPath: () => string
  navigate: (path: string) => Promise<unknown>
  refresh: () => void
  enqueue: (url: string, payload: object) => Promise<Ticket>
  check: (id: string) => Promise<Status>
  revoke: (id: string) => Promise<Status>
}

function unknownDelivery() {
  const statusMessage = 'L’état de l’envoi est incertain. Vérifie les messages envoyés avant de réessayer.'
  return Object.assign(new Error(statusMessage), { data: { statusMessage } })
}

// Owned by the application, not by the editor that happens to be mounted.
// Hold only the information needed to reload a draft; D1 keeps the content.
export function createSendTracker(deps: Dependencies) {
  const notices = ref<Notice[]>([])
  const host = shallowRef<EditorHost>()
  const enabled = computed(() => Boolean(deps.scope.value))
  const visible = computed(() => notices.value.filter(item => item.scope === deps.scope.value))
  const editing = computed(() => host.value?.busy() ?? false)
  const resuming = ref('')

  const current = (item: Notice) => visible.value.includes(item)
  function dismiss(item: Notice) {
    notices.value = notices.value.filter(entry => entry.id !== item.id)
  }

  watch(deps.scope, () => {
    resuming.value = ''
    notices.value = []
  }, { flush: 'sync' })

  function connect(editor: EditorHost) {
    host.value = editor
    return () => { if (host.value === editor) host.value = undefined }
  }

  // An automatic undo never takes focus away from a second message. Only
  // an explicit "Resume" can park that editor, and only after a safe save.
  async function resume(item: Notice, automatic = false) {
    if (!current(item) || resuming.value || !['restored', 'failed'].includes(item.phase)) return
    const editor = host.value
    if (automatic && (!editor || editor.busy())) return

    resuming.value = item.id
    try {
      if (editor?.busy() && !await editor.park()) return
      await nextTick()
      if (!current(item) || editing.value || host.value !== editor) return
      if (editor?.open(item)) {
        dismiss(item)
        return
      }

      // The original thread may have unmounted. Wait for its own editor
      // rather than applying a previous thread's draft to the current one.
      if (deps.currentPath() !== item.origin) await deps.navigate(item.origin)
      if (!current(item) || deps.currentPath() !== item.origin) return
      await new Promise<void>((resolve) => {
        const finish = () => { clearTimeout(timeout); stop(); resolve() }
        const timeout = setTimeout(finish, 4000)
        const stop = watch(() => [host.value, deps.currentPath(), deps.scope.value], attempt, { flush: 'post' })
        function attempt() {
          if (!current(item) || deps.currentPath() !== item.origin || editing.value) return finish()
          if (host.value?.open(item)) {
            dismiss(item)
            finish()
          }
        }
        attempt()
      })
    } finally {
      if (resuming.value === item.id) resuming.value = ''
    }
  }

  function settle(item: Notice, status: Status) {
    if (!current(item) || item.phase !== 'pending') return
    switch (status.state) {
      case 'sent':
        dismiss(item)
        deps.refresh()
        break
      case 'cancelled':
        item.phase = 'restored'
        deps.refresh()
        void resume(item, true)
        break
      case 'failed':
        item.phase = 'failed'
        deps.refresh()
        break
      case 'uncertain':
        item.phase = 'uncertain'
    }
  }

  async function cancel(item: Notice) {
    if (!current(item) || item.phase !== 'pending' || item.cancelling || Date.now() >= item.end) return
    item.cancelling = true
    try {
      settle(item, await deps.revoke(item.id))
    } catch {
      item.error = true
    } finally {
      item.cancelling = false
    }
  }

  // Poll for a receipt only. Closing the tab can't cancel or trigger delivery.
  async function observe(item: Notice) {
    await new Promise(resolve => setTimeout(resolve, Math.max(0, item.end - Date.now())))
    while (current(item) && item.phase === 'pending') {
      try {
        settle(item, await deps.check(item.id))
      } catch {
        // A temporary connection loss does not mean the send failed.
      }
      if (!current(item) || item.phase !== 'pending') return
      if (Date.now() >= item.end + 45_000) {
        settle(item, { state: 'uncertain' })
        return
      }
      await new Promise(resolve => setTimeout(resolve, 750))
    }
  }

  async function submit(url: string, payload: object, draft: Draft) {
    const scope = deps.scope.value
    if (!scope) throw new Error('Delayed sending unavailable')
    const origin = deps.currentPath()
    const startedAt = Date.now()
    const ticket = await deps.enqueue(url, { ...payload, delayed: true }).catch((error) => {
      if (error?.data?.statusMessage) throw error
      throw unknownDelivery()
    })
    if (!ticket.jobId || !Number.isFinite(ticket.dueAt - ticket.serverNow)) throw unknownDelivery()
    if (scope !== deps.scope.value) return
    // Anchor the server's remaining duration to the start of the request.
    // This conservatively counts network time without comparing clock epochs.
    const end = startedAt + Math.max(0, ticket.dueAt - ticket.serverNow)
    const item = reactive<Notice>({
      ...draft, id: ticket.jobId, end, scope, origin, phase: 'pending', cancelling: false, error: false,
    })
    notices.value.push(item)
    void observe(item)
  }

  return { enabled, visible, editing, resuming, connect, submit, cancel, resume, dismiss }
}

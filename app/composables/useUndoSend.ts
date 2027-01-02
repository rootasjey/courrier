import { createSendTracker, type EditorHost } from '~/utils/send-tracker'
import type { InjectionKey } from 'vue'

const key: InjectionKey<ReturnType<typeof createSendTracker>> = Symbol('mail-outbox')

export function provideUndoSend() {
  const account = useState<{ undoSend?: boolean, activeWorkspaceId: string | null, user: { id: string } } | null>('courrier-account-session')
  const router = useRouter()
  const revision = useMailStateRefreshRevision()
  const scope = computed(() => account.value?.undoSend && account.value.activeWorkspaceId
    ? account.value.user.id + ':' + account.value.activeWorkspaceId
    : '')

  provide(key, createSendTracker({
    scope,
    currentPath: () => router.currentRoute.value.fullPath,
    navigate: path => router.push(path),
    refresh: () => { revision.value++ },
    enqueue: (url, body) => $fetch(url, { method: 'POST', body, retry: 0 }),
    check: id => $fetch('/api/outbox/' + id, { retry: 0, timeout: 5000 }),
    revoke: id => $fetch('/api/outbox/' + id, { method: 'DELETE', retry: 0, timeout: 5000 }),
  }))
}

export function useUndoSend(editor?: EditorHost) {
  const tracker = inject(key)
  if (!tracker) throw new Error('Mail tracker not installed')
  if (editor) {
    let disconnect: (() => void) | undefined
    onMounted(() => { disconnect = tracker.connect(editor) })
    onBeforeUnmount(() => disconnect?.())
  }
  return tracker
}

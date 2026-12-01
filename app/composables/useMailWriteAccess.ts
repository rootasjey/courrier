import { hasMailWriteAccess } from '~/utils/mail-write-access'

export function useMailWriteAccess() {
  const accountSession = useState<{ activeWorkspaceRole: 'owner' | 'admin' | 'member' | 'viewer' | null } | null>(
    'courrier-account-session',
    () => null,
  )

  return computed(() => hasMailWriteAccess(accountSession.value?.activeWorkspaceRole))
}

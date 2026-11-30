export function hasMailWriteAccess(role: unknown): boolean {
  return role === 'owner' || role === 'admin' || role === 'member'
}

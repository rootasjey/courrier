// ofetch, h3 and the local handler tests expose the status in different places.
export function isDraftConflict(error: unknown) {
  const cause = error as { statusCode?: number, status?: number, response?: { status?: number } } | undefined
  const status = cause?.statusCode ?? cause?.status ?? cause?.response?.status
  return status === 409 || status === 404
}

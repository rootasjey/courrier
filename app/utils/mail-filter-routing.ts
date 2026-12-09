import type { LocationQuery, LocationQueryRaw } from 'vue-router'

export function buildThreadRouteQuery(
  query: LocationQuery,
  messageId: string,
  options: { readTogetherIds?: string[], returnToInbox?: boolean } = {},
): LocationQueryRaw {
  return {
    ...query,
    ...(options.readTogetherIds ? { readTogether: options.readTogetherIds } : {}),
    ...(options.returnToInbox ? { returnToInbox: '1' } : {}),
    message: messageId,
  }
}

export function buildInboxReturnQuery(query: LocationQuery): LocationQueryRaw {
  const result: LocationQueryRaw = { ...query }
  delete result.message
  delete result.readTogether
  delete result.fullThread
  delete result.returnToInbox
  return result
}

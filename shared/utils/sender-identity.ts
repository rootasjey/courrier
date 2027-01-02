export type SenderIdentity = { id: string, address: string }
export type SenderOptions = {
  senders: SenderIdentity[]
  primaryId: string | null
  primaryLocked?: boolean
  suggestedId: string | null
}

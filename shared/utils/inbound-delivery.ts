// Shared by the Worker and the offline restore tool. The envelope recipient
// is authoritative even when MIME To lists another address (for example Bcc).
export function deliveryAddress(address: string) {
  return address.trim().toLowerCase()
}

export function deliveryFingerprintInput(address: string, contentHash: string) {
  return JSON.stringify(['courrier-inbound-v1', deliveryAddress(address), contentHash])
}

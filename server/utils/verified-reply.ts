import { addressParser, type Email } from 'postal-mime'

// Email Routing prepends its own field when Cloudflare is the receiving MX.
// Read only that first field in wire order, never Headers.get() or a later match.
// https://developers.cloudflare.com/email-service/api/route-emails/email-handler/
function cloudflareDmarcPass(value: string, domain: string) {
  if (!value || value.length > 8192 || /[^\t\x20-\x7e]/.test(value)) return false

  // Conservative RFC 8601 subset. Ignore comments (including nested ones)
  // and never interpret separators inside a quoted property as a new result.
  let depth = 0
  let quoted = false
  let field = ''
  const parts: string[] = []
  for (let i = 0; i < value.length; i++) {
    const char = value[i]!
    if ((depth || quoted) && char === '\\') {
      if (++i === value.length) return false
      if (quoted) field += '\\' + value[i]
    } else if (!quoted && char === '(') {
      depth++
      field += ' '
    } else if (!quoted && char === ')') {
      if (!depth) return false
      depth--
    } else if (!depth) {
      if (char === '"') quoted = !quoted
      if (!quoted && char === ';') {
        parts.push(field.trim())
        field = ''
      } else {
        field += char
      }
    }
  }
  if (depth || quoted) return false
  if (field.trim()) parts.push(field.trim())
  if (!/^mx\.cloudflare\.net(?:\s+1)?$/i.test(parts.shift() ?? '')) return false

  let passed = false
  for (const part of parts) {
    const method = /^([a-z][\w-]*)(?:\/(\d+))?\s*=\s*([a-z][\w-]*)/i.exec(part)
    if (!method) return false
    const dmarc = method[1]!.toLowerCase() === 'dmarc'
    if (dmarc) {
      if (passed || method[2] || method[3]!.toLowerCase() !== 'pass') return false
      passed = true
    }

    const property = /\s+(reason|[a-z][\w-]*\.[a-z][\w-]*)\s*=\s*("(?:[^"\\]|\\.)*"|[^\s";,]+)/iy
    property.lastIndex = method[0].length
    let hasFrom = false
    while (property.lastIndex < part.length) {
      const match = property.exec(part)
      if (!match) return false
      if (dmarc && match[1]!.toLowerCase() === 'header.from') {
        if (hasFrom || match[2]!.replace(/^"|"$/g, '').toLowerCase() !== domain) return false
        hasFrom = true
      }
    }
    // The aligned domain must be explicit on the DMARC result itself.
    if (dmarc && !hasFrom) return false
  }
  return passed
}

const messageId = /^<[^<>\s@]+@[^<>\s@]+>$/

// This identifies a candidate, not an authorization. The insert also checks
// the sender against the participants in the local delivery.
export function verifiedReplyParent(parsed: Email): string | null {
  if (!parsed.inReplyTo && !parsed.references) return null
  const headers = parsed.headers
  const direct = headers.filter(header => header.key === 'in-reply-to')
  const refs = headers.filter(header => header.key === 'references')
  if (direct.length > 1 || refs.length > 1) return null

  // Do not skip an unknown immediate parent to find an older sent ancestor.
  let parent = direct[0]?.value
  if (parent === undefined) {
    const chain = refs[0]?.value.trim().split(/[ \t]+/)
    if (!chain || !chain.every(id => messageId.test(id)) || new Set(chain).size !== chain.length) return null
    parent = chain.at(-1)
  }
  if (!parent || !messageId.test(parent) || parent === parsed.messageId) return null

  const from = headers.filter(header => header.key === 'from')
  if (from.length !== 1 || !parsed.from?.address) return null
  const senders = addressParser(from[0]!.value)
  if (senders.length !== 1 || senders[0]?.address !== parsed.from.address) return null
  const sender = parsed.from.address.trim().toLowerCase()
  if (!/^[^\s,;<>@]+@[a-z0-9.-]+$/.test(sender)) return null

  const auth = headers.find(header => header.key === 'authentication-results')
  return auth && cloudflareDmarcPass(auth.value, sender.split('@')[1]!) ? parent : null
}

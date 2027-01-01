import assert from 'node:assert/strict'
import { test } from 'node:test'
import { ConcurrentD1, MemoryR2, rawEmail } from './fixtures/inbound-deliveries.ts'
import { storeIncomingEmail, type MailStorageBindings } from '../server/utils/mail-store.ts'
import { getThreadGrouping, threadDeliveryColumns, type ThreadableMessage } from '../server/utils/threading.ts'

Object.assign(globalThis, {
  defineEventHandler: (handler: (event: unknown) => unknown) => handler,
  readBody: async (event: { body: unknown }) => event.body,
  getRouterParam: (event: { params: Record<string, string> }, key: string) => event.params[key],
  createError: (options: { statusMessage: string }) => new Error(options.statusMessage),
})

const send = (await import('../server/api/messages/[id]/send.post.ts')).default
const moveGroup = (await import('../server/api/messages/[id]/group-folder.patch.ts')).default
const primary = 'courrier-test@verbatims.cc'
const secondary = 'info@verbatims.cc'
const wireId = '<same-message@example.net>'

test('une réponse envoyée depuis une autre identité ne modifie que la copie sélectionnée', async () => {
  const db = new ConcurrentD1(true, false)
  const sqlite = db.sqlite
  const user = { id: crypto.randomUUID(), activeWorkspaceId: 'legacy-courrier-workspace' }
  const sent: Record<string, string>[] = []
  const env = {
    DB: db,
    MAIL_STORE: new MemoryR2(),
    EMAIL: {
      send: async ({ headers }: { headers: Record<string, string> }) => {
        sent.push(headers)
        return { messageId: '<out@example.org>' }
      },
    },
  }

  try {
    sqlite.exec(`
      ALTER TABLE messages ADD COLUMN screener_state TEXT;
      ALTER TABLE messages ADD COLUMN is_read INTEGER;
      CREATE TABLE users AS SELECT '${user.id}' AS id, 'active' AS status;
      CREATE TABLE workspace_memberships AS SELECT '${user.id}' AS user_id,
        'legacy-courrier-workspace' AS workspace_id, 'active' AS status, 'owner' AS role;
      CREATE TABLE role_permissions AS SELECT 'owner' AS role, 'mail.send' AS permission;
      CREATE TABLE mailbox_senders AS SELECT 'mailbox-test' AS mailbox_id, 'legacy-courrier-workspace' AS workspace_id,
        '${primary}' AS address, 'pilot' AS transport;
      CREATE TABLE workspace_primary_senders AS SELECT mailbox_id, workspace_id FROM mailbox_senders;
      CREATE TABLE mailbox_access_grants AS
        SELECT id AS mailbox_id, workspace_id, '${user.id}' AS user_id, 'active' AS status FROM mailboxes;
      CREATE TABLE thread_merges(id, mailbox_domain, folder);
      CREATE TABLE thread_merge_members(merge_id, root_message_id);
    `)
    const raw = new TextEncoder().encode(rawEmail('Un même original')).buffer
    const deliver = (to: string) => storeIncomingEmail(raw, { from: 'jules@example.net', to }, env as unknown as MailStorageBindings)
    const source = await deliver(secondary)
    const other = await deliver(primary)
    sqlite.exec(`
      UPDATE messages SET folder = 'Imbox', is_reply_later = 1;
      CREATE TABLE drafts AS
        SELECT id AS reply_to_message_id, 'draft' AS id, mailbox_domain, sender_address AS to_address,
          subject, text_body, 'draft' AS status, 'v1' AS updated_at, 'v1' AS revision, 'mailbox-test' AS sender_mailbox_id FROM messages WHERE envelope_to = '${secondary}';
    `)
    sqlite.prepare('UPDATE messages SET is_set_aside = 1 WHERE id = ?').run(source.id)

    const result = await send({
      body: { senderId: 'mailbox-test', senderAddress: primary, revision: 'v1' },
      params: { id: source.id }, context: { accountUser: user, cloudflare: { env } },
    } as never)
    assert.equal(sent.length, 1)
    assert.equal(sent[0]?.['In-Reply-To'], wireId)
    assert.equal(sent[0]?.References, wireId)
    const status = sqlite.prepare('SELECT is_reply_later, is_set_aside FROM messages WHERE id = ?')
    assert.equal(status.get(source.id)?.is_reply_later, 0)
    assert.equal(status.get(other.id)?.is_reply_later, 1)
    assert.equal(status.get(result.id)?.is_set_aside, 1)
    assert.equal(status.get(other.id)?.is_set_aside, 0)

    const rows = sqlite.prepare(`
      SELECT id, ${threadDeliveryColumns}, mailbox_domain, folder, in_reply_to, references_header
      FROM messages
    `).all() as ThreadableMessage[]
    const grouped = getThreadGrouping(rows).threadIds
    assert.equal(grouped.get(result.id), grouped.get(source.id))
    assert.notEqual(grouped.get(result.id), grouped.get(other.id))

    // If access to the source disappears, never fall back to another copy.
    const restricted = getThreadGrouping(rows.filter(row => row.id !== source.id)).threadIds
    assert.notEqual(restricted.get(result.id), restricted.get(other.id))

    // External mail clients normally return to the actual sending identity.
    // The older wire ID in References must not pull the other copy back in.
    const followup = rawEmail('Retour du destinataire').replace(
      'Message-ID: ' + wireId,
      'Message-ID: <return@example.org>\r\nIn-Reply-To: <out@example.org>\r\nReferences: ' + wireId + ' <out@example.org>',
    )
    const receive = (to: string) => storeIncomingEmail(new TextEncoder().encode(followup).buffer,
      { from: 'jules@example.net', to }, env as unknown as MailStorageBindings)
    const incoming = await receive(primary)
    const copied = await receive(secondary)
    assert.equal(status.get(incoming.id)?.is_set_aside, 1)
    assert.equal(status.get(incoming.id)?.is_reply_later, 0)
    assert.equal(status.get(copied.id)?.is_set_aside, 0)
    sqlite.exec("UPDATE messages SET folder = 'Imbox'")
    const updated = sqlite.prepare(`
      SELECT id, ${threadDeliveryColumns}, mailbox_domain, folder, in_reply_to, references_header
      FROM messages
    `).all() as ThreadableMessage[]
    for (const order of [updated, [...updated].reverse()]) {
      const after = getThreadGrouping(order).threadIds
      assert.equal(after.get(incoming.id), after.get(result.id))
      assert.notEqual(after.get(incoming.id), after.get(other.id))
      assert.notEqual(after.get(incoming.id), after.get(copied.id))
    }
  } finally {
    db.close()
  }
})

test('une fusion historique sur un ancêtre absent ne capte pas la seconde boîte', () => {
  const scope = { mailbox_domain: 'verbatims.cc', folder: 'Imbox' }
  const older = {
    ...scope, thread_mailbox: secondary, id: 'old', message_id: wireId, rfc_message_id: null,
    is_outgoing: 0, reply_source_id: null, references_header: null, in_reply_to: '<missing@example.net>',
  }
  const separate = { ...older, id: 'old2', message_id: '<other@example.net>', in_reply_to: null }
  const copy = { ...older, id: 'new', message_id: 'new', rfc_message_id: wireId, thread_mailbox: primary }
  const merges = ['<missing@example.net>', separate.message_id].map(root_message_id => ({
    ...scope, merge_id: 'historical', root_message_id,
  }))

  for (const rows of [[older, separate, copy], [copy, separate, older]]) {
    const grouped = getThreadGrouping(rows, merges)
    assert.equal(grouped.threadIds.get(older.id), grouped.threadIds.get(separate.id))
    assert.notEqual(grouped.threadIds.get(older.id), grouped.threadIds.get(copy.id))
    assert.deepEqual(grouped.manualMergeIds.get(older.id), ['historical'])
    assert.deepEqual(grouped.manualMergeIds.get(copy.id), [])
  }
})

test('une réponse sans References reprend les états de la boîte qui a envoyé le message', async () => {
  const db = new ConcurrentD1(true, false)
  const env = { DB: db, MAIL_STORE: new MemoryR2() } as unknown as MailStorageBindings
  try {
    db.sqlite.prepare(`
      INSERT INTO messages (id, message_id, envelope_from, envelope_to, received_at, raw_object_key,
        mailbox_domain, folder, is_outgoing, is_set_aside, is_reply_later)
      VALUES ('out', '<sent@example.org>', ?, 'jules@example.net', datetime('now'), 'sent.eml',
        'verbatims.cc', 'Imbox', 1, 1, 1)
    `).run(primary)
    const raw = rawEmail('Retour').replace('Subject:', 'In-Reply-To: <sent@example.org>\r\nSubject:')
    const receive = (to: string) => storeIncomingEmail(
      new TextEncoder().encode(raw).buffer, { from: 'jules@example.net', to }, env,
    )
    const a = await receive(primary)
    const b = await receive(secondary)
    const state = db.sqlite.prepare('SELECT folder, is_set_aside, is_reply_later FROM messages WHERE id = ?')
    assert.deepEqual({ ...state.get(a.id) }, { folder: 'Imbox', is_set_aside: 1, is_reply_later: 1 })
    assert.deepEqual({ ...state.get(b.id) }, { folder: 'Screener', is_set_aside: 0, is_reply_later: 0 })
  } finally {
    db.close()
  }
})

test('une fusion historique reste déplaçable avec deux descendants du même ancêtre absent', async () => {
  const db = new ConcurrentD1(true, false)
  const user = { id: crypto.randomUUID(), activeWorkspaceId: 'legacy-courrier-workspace' }
  try {
    db.sqlite.exec(`
      CREATE TABLE mailbox_access_grants AS
        SELECT id AS mailbox_id, workspace_id, '${user.id}' AS user_id, 'active' AS status FROM mailboxes;
      CREATE TABLE thread_merges(id, mailbox_domain, folder);
      CREATE TABLE thread_merge_members(merge_id, root_message_id);
      INSERT INTO thread_merges VALUES ('history', 'verbatims.cc', 'Imbox');
      INSERT INTO thread_merge_members VALUES ('history', '<missing@example.net>'), ('history', '<separate@example.net>');
    `)
    const insert = db.sqlite.prepare(`
      INSERT INTO messages (id, message_id, envelope_from, envelope_to, received_at, raw_object_key,
        mailbox_domain, folder, in_reply_to)
      VALUES (?, ?, 'jules@example.net', ?, datetime('now'), ?, 'verbatims.cc', 'Imbox', ?)
    `)
    insert.run('z', '<z@example.net>', secondary, 'z.eml', '<missing@example.net>')
    insert.run('a', '<a@example.net>', secondary, 'a.eml', '<missing@example.net>')
    insert.run('other', '<separate@example.net>', secondary, 'other.eml', null)
    insert.run('unrelated', '<unrelated@example.net>', primary, 'unrelated.eml', null)

    const result = await moveGroup({
      params: { id: 'z' }, body: { folder: 'The Feed' },
      context: { accountUser: user, cloudflare: { env: { DB: db } } },
    } as never)
    assert.equal(result.movedMessages, 3)
    const folder = db.sqlite.prepare('SELECT folder FROM messages WHERE id = ?')
    for (const id of ['z', 'a', 'other']) assert.equal(folder.get(id)?.folder, 'The Feed')
    assert.equal(folder.get('unrelated')?.folder, 'Imbox')
  } finally {
    db.close()
  }
})

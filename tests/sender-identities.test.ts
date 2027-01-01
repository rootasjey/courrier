import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import { DatabaseSync } from 'node:sqlite'
import { readFileSync, readdirSync } from 'node:fs'
import { ConcurrentD1, MemoryR2 } from './fixtures/inbound-deliveries.ts'

type Request = { params: { id: string }, body?: unknown, query?: unknown }
Object.assign(globalThis, {
  defineEventHandler: (fn: unknown) => fn,
  getRouterParam: (event: Request) => event.params.id,
  getQuery: (event: Request) => event.query ?? {},
  readBody: async (event: Request) => event.body,
  createError: (options: { statusMessage: string }) => Object.assign(new Error(options.statusMessage), options),
})
const list = (await import('../server/api/mailboxes/senders.get.ts')).default
const create = (await import('../server/api/outgoing-drafts.post.ts')).default
const edit = (await import('../server/api/outgoing-drafts/[id].patch.ts')).default
const getDraft = (await import('../server/api/outgoing-drafts/[id].get.ts')).default
const send = (await import('../server/api/outgoing-drafts/[id]/send.post.ts')).default
const replyDraft = (await import('../server/api/messages/[id]/draft.put.ts')).default
const sendReply = (await import('../server/api/messages/[id]/send.post.ts')).default
const content = { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Bonjour' }] }] }
const body = { subject: 'Test local', to: 'recipient@example.test', content }
const first = 'hello@wellness.test'
const second = 'merina@wellness.test'

function fixture(t: TestContext) {
  const sqlite = new DatabaseSync(':memory:')
  t.after(() => sqlite.close())
  sqlite.exec('PRAGMA foreign_keys = ON')
  const migrations = new URL('../migrations/', import.meta.url)
  for (const name of readdirSync(migrations).filter(file => file.endsWith('.sql')).sort()) {
    sqlite.exec(readFileSync(new URL(name, migrations), 'utf8'))
  }
  const user = { id: crypto.randomUUID(), activeWorkspaceId: 'ws' }
  sqlite.exec(`
    INSERT INTO users (id,email,created_at,updated_at) VALUES ('${user.id}','owner@example.test','now','now');
    INSERT INTO workspaces (id,name,created_at,updated_at) VALUES ('ws','A','now','now'),('ws2','B','now','now');
    INSERT INTO workspace_memberships (id,workspace_id,user_id,role,created_at)
      VALUES ('one','ws','${user.id}','owner','now'),('two','ws2','${user.id}','owner','now');
    INSERT INTO workspace_domains (id,workspace_id,domain,verification_status,created_at)
      VALUES ('dom','ws','wellness.test','verified','now'),('other','ws2','other.test','verified','now'),
             ('extra','ws','extra.test','verified','now');
    INSERT INTO mailboxes (id,workspace_id,domain_id,address,created_at) VALUES
      ('a','ws','dom','${first}','now'),('b','ws','dom','${second}','now'),
      ('c','ws2','other','hello@other.test','now'),('d','ws','extra','hello@extra.test','now');
    INSERT INTO mailbox_access_grants (workspace_id,mailbox_id,user_id,created_at)
      SELECT workspace_id,id,'${user.id}','now' FROM mailboxes WHERE workspace_id IN ('ws','ws2');
    INSERT INTO mailbox_senders SELECT id,workspace_id,address,'correspondence' FROM mailboxes WHERE workspace_id IN ('ws','ws2');
    INSERT INTO workspace_primary_senders VALUES ('ws','a'), ('ws2','c');
    INSERT INTO messages (id,message_id,envelope_to,envelope_from,sender_address,received_at,raw_object_key,mailbox_domain,folder)
      VALUES ('source','<source@example.test>','${second}','client@example.test','client@example.test','now','test.eml','wellness.test','Imbox');
  `)
  const sent: { from: { email: string }, headers?: Record<string, string> }[] = []
  const technical: unknown[] = []
  const env = {
    DB: new ConcurrentD1(true, false, sqlite),
    MAIL_STORE: new MemoryR2(),
    EMAIL: { async send(input: unknown) { technical.push(input); throw new Error('Wrong transport') } },
    CORRESPONDENCE: { async send(input: typeof sent[number]) {
      sent.push(input)
      return { messageId: '<sent-' + sent.length + '@provider.test>' }
    } },
  }
  t.after(() => assert.equal(technical.length, 0))
  function event(id = '', body?: unknown, query?: unknown) {
    return { params: { id }, body, query, context: { accountUser: user, cloudflare: { env } } } as never
  }
  function checkCopy(id: string, address: string, sourceId: string | null) {
    const row = sqlite.prepare('SELECT * FROM messages WHERE id=?').get(id)!
    assert.equal(row.envelope_from, address)
    assert.equal(row.sender_address, address)
    assert.equal(row.mailbox_domain, address.split('@')[1])
    assert.equal(row.reply_source_id, sourceId)
    assert.ok(new TextDecoder().decode(env.MAIL_STORE.objects.get(String(row.raw_object_key))).startsWith('From: Courrier <' + address + '>\r\n'))
  }
  return { sqlite, user, event, env, sent, checkCopy }
}

test('new mail uses the workspace primary; explicitly changing it preserves draft visibility and the sent MIME', async (t) => {
  const { event, sqlite, sent, checkCopy } = fixture(t)
  const options = await list(event())
  assert.equal(options.suggestedId, 'a')
  assert.deepEqual(options.senders.map(row => row.id).sort(), ['a','b','d'])
  const draft = await create(event('', body))
  assert.equal(draft.senderId, 'a')
  const updated = await edit(event(draft.id, { ...body, senderId: 'b' }))
  assert.equal((await getDraft(event(draft.id))).senderId, 'b')
  assert.equal(sqlite.prepare('SELECT mailbox_id FROM outgoing_drafts WHERE id=?').get(draft.id)?.mailbox_id, 'a')
  await assert.rejects(send(event(draft.id, { senderId: 'a', senderAddress: first, updatedAt: draft.updatedAt })), { statusCode: 404 })
  await assert.rejects(send(event(draft.id, { senderId: 'b', senderAddress: second, updatedAt: 'stale' })), { statusCode: 409 })
  const result = await send(event(draft.id, { senderId: 'b', senderAddress: second, updatedAt: updated.updatedAt }))
  assert.deepEqual(sent.map(m => m.from.email), [second])
  checkCopy(result.id, second, null)
})

test('reply prefers the envelope mailbox, never an address from another domain or workspace', async (t) => {
  const { event, sent, checkCopy } = fixture(t)
  const options = await list(event('', null, { replyTo: 'source' }))
  assert.equal(options.suggestedId, 'b')
  assert.deepEqual(options.senders.map(row => row.id), ['a','b'])
  for (const senderId of ['c', 'd']) {
    await assert.rejects(replyDraft(event('source', { textBody: 'Test', senderId })), { statusCode: 403 })
  }
  const draft = await replyDraft(event('source', { textBody: 'Bonjour', senderId: 'b' }))
  await assert.rejects(sendReply(event('source', { senderId: 'a', senderAddress: first, updatedAt: draft.updatedAt })), { statusCode: 409 })
  assert.equal(sent.length, 0)
  const result = await sendReply(event('source', { senderId: 'b', senderAddress: second, updatedAt: draft.updatedAt }))
  assert.equal(sent[0]?.from.email, second)
  assert.equal(sent[0]?.headers?.['In-Reply-To'], '<source@example.test>')
  checkCopy(result.id, second, 'source')
})

test('no implicit fallback when a mailbox may receive but cannot send', async (t) => {
  const { event, sqlite, env, sent } = fixture(t)
  sqlite.exec("DELETE FROM mailbox_senders WHERE mailbox_id='b'")
  assert.equal((await list(event('', null, { replyTo: 'source' }))).suggestedId, null)
  sqlite.exec("DELETE FROM workspace_primary_senders WHERE workspace_id='ws'")
  assert.equal((await list(event())).suggestedId, null)
  await assert.rejects(create(event('', body)), { statusCode: 403 })
  Reflect.deleteProperty(env, 'CORRESPONDENCE')
  assert.deepEqual((await list(event())).senders, [])
  await assert.rejects(create(event('', { ...body, senderId: 'a' })), { statusCode: 403 })
  assert.equal(sent.length, 0)
})

test('a grant in another workspace is not an authorization in the active one', async (t) => {
  const { event, user, sent } = fixture(t)
  await assert.rejects(create(event('', { ...body, senderId: 'c' })), { statusCode: 403 })
  const draft = await create(event('', body))
  user.activeWorkspaceId = 'ws2'
  assert.equal((await list(event())).suggestedId, 'c')
  await assert.rejects(send(event(draft.id, { senderId: 'a', senderAddress: first, updatedAt: draft.updatedAt })), { statusCode: 403 })
  await assert.rejects(send(event(draft.id, { senderId: 'c', senderAddress: 'hello@other.test', updatedAt: draft.updatedAt })), { statusCode: 404 })
  assert.equal(sent.length, 0)
})

test('send checks authorization again, including stale grants, unverified domains and invalid pilot configuration', async (t) => {
  const { sqlite, event, sent } = fixture(t)
  const draft = await create(event('', body))
  const confirmation = { senderId: 'a', senderAddress: first, updatedAt: draft.updatedAt }
  await assert.rejects(send(event(draft.id, { ...confirmation, senderAddress: second })), { statusCode: 409 })
  for (const change of [
    "UPDATE mailbox_access_grants SET status='suspended' WHERE mailbox_id='a'",
    "UPDATE workspace_domains SET verification_status='legacy_unverified' WHERE id='dom'",
    "UPDATE mailboxes SET archived_at='now' WHERE id='a'",
    "UPDATE mailboxes SET deletion_started_at='now' WHERE id='a'",
    "UPDATE mailbox_senders SET transport='pilot' WHERE mailbox_id='a'",
    "UPDATE mailbox_senders SET address='wrong@wellness.test' WHERE mailbox_id='a'",
    "DELETE FROM role_permissions WHERE permission='mail.send'",
    "UPDATE workspace_memberships SET status='suspended'",
    "UPDATE workspaces SET status='suspended' WHERE id='ws'",
  ]) {
    sqlite.exec('SAVEPOINT check_permission')
    sqlite.exec(change)
    await assert.rejects(send(event(draft.id, confirmation)), { statusCode: 403 }, change)
    sqlite.exec('ROLLBACK TO check_permission; RELEASE check_permission')
  }
  assert.equal(sent.length, 0)
})

test('migration preserves an explicitly verified pilot and does not enable any other mailbox', (t) => {
  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())
  db.exec('PRAGMA foreign_keys = ON')
  const migrations = new URL('../migrations/', import.meta.url)
  for (const name of readdirSync(migrations).filter(file => file.endsWith('.sql') && file < '0044').sort()) {
    db.exec(readFileSync(new URL(name, migrations), 'utf8'))
  }
  db.exec(`
    UPDATE workspace_domains SET verification_status='verified' WHERE domain='verbatims.cc';
    INSERT INTO mailboxes (id,workspace_id,domain_id,address,created_at)
      SELECT 'other',workspace_id,domain_id,'another@verbatims.cc','now' FROM mailboxes WHERE address='courrier-test@verbatims.cc';
    INSERT INTO outgoing_drafts (id,mailbox_id,workspace_id,created_at,updated_at)
      SELECT 'draft-'||id,id,workspace_id,'now','now' FROM mailboxes;
  `)
  db.exec(readFileSync(new URL('0044_sender_identities.sql', migrations), 'utf8'))
  assert.deepEqual(db.prepare('SELECT address FROM mailbox_senders').all().map(row => row.address), ['courrier-test@verbatims.cc'])
  assert.equal(db.prepare('SELECT mailbox_id FROM workspace_primary_senders').get()?.mailbox_id, 'legacy-sender-courrier-test-verbatims-cc')
  assert.equal(db.prepare("SELECT sender_mailbox_id FROM outgoing_drafts WHERE mailbox_id='other'").get()?.sender_mailbox_id, null)
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), [])
})

test('an unavailable secondary sender is not exposed through a shared draft', async (t) => {
  const { event, sqlite, sent } = fixture(t)
  const draft = await create(event('', body))
  const updated = await edit(event(draft.id, { ...body, senderId: 'b' }))
  sqlite.exec("DELETE FROM mailbox_access_grants WHERE mailbox_id='b'")
  assert.equal((await getDraft(event(draft.id))).senderId, null)
  await assert.rejects(send(event(draft.id, { senderId: 'b', senderAddress: second, updatedAt: updated.updatedAt })), { statusCode: 403 })
  assert.equal(sent.length, 0)
})

test('unconfirmed sender or uncertain provider acceptance never triggers a silent retry', async (t) => {
  const { event, sqlite, env } = fixture(t)
  const draft = await create(event('', body))
  const confirmation = { senderId: 'a', senderAddress: first, updatedAt: draft.updatedAt }
  let calls = 0
  env.CORRESPONDENCE.send = async () => {
    calls++
    return { messageId: '' }
  }
  await assert.rejects(send(event(draft.id)), { statusCode: 409 })
  assert.equal(calls, 0)
  await assert.rejects(send(event(draft.id, confirmation)), { statusCode: 503 })
  assert.equal(sqlite.prepare('SELECT status FROM outgoing_drafts WHERE id=?').get(draft.id)?.status, 'sending')
  await assert.rejects(send(event(draft.id, confirmation)), { statusCode: 409 })
  assert.equal(calls, 1)
})

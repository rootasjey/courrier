import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import { DatabaseSync } from 'node:sqlite'
import { readFileSync, readdirSync } from 'node:fs'
import { computed } from 'vue'
import { useMailReply } from '../app/composables/useMailReply.ts'
import { ConcurrentD1, MemoryR2 } from './fixtures/inbound-deliveries.ts'

type Request = { params: { id: string, attachmentId?: string }, body?: unknown, query?: unknown }
Object.assign(globalThis, {
  defineEventHandler: (fn: unknown) => fn,
  getRouterParam: (event: Request, key: 'id' | 'attachmentId') => event.params[key],
  getQuery: (event: Request) => event.query ?? {},
  readMultipartFormData: async (event: Request) => event.body,
  readBody: async (event: Request) => event.body,
  createError: (options: { statusMessage: string }) => Object.assign(new Error(options.statusMessage), options),
})
const list = (await import('../server/api/mailboxes/senders.get.ts')).default
const create = (await import('../server/api/outgoing-drafts.post.ts')).default
const edit = (await import('../server/api/outgoing-drafts/[id].patch.ts')).default
const upload = (await import('../server/api/outgoing-drafts/[id]/attachments.post.ts')).default
const remove = (await import('../server/api/outgoing-drafts/[id]/attachments/[attachmentId].delete.ts')).default
const getReply = (await import('../server/api/messages/[id]/draft.get.ts')).default
const getDraft = (await import('../server/api/outgoing-drafts/[id].get.ts')).default
const send = (await import('../server/api/outgoing-drafts/[id]/send.post.ts')).default
const replyDraft = (await import('../server/api/messages/[id]/draft.put.ts')).default
const sendReply = (await import('../server/api/messages/[id]/send.post.ts')).default
const { dispatchOutbox } = await import('../server/utils/dispatch-outbox.ts')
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
  const sent: { from: { email: string }, headers?: Record<string, string>, text: string, attachments?: { filename: string }[] }[] = []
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

async function queuedFixture(t: TestContext) {
  const f = fixture(t)
  f.sqlite.exec(readFileSync(new URL('../scripts/lib/local-outbox.sql', import.meta.url), 'utf8'))
  const events: unknown[] = []
  Object.assign(f.env, { MAIL_OUTBOX: {
    async send(payload: unknown, options: unknown) { events.push([payload, options]) },
  } })
  const draft = await create(f.event('', body))
  const ticket = await send(f.event(draft.id, {
    delayed: true, senderId: 'a', senderAddress: first, revision: draft.revision, attachmentIds: [],
  }))
  assert.ok('jobId' in ticket)
  const id = ticket.jobId
  assert.deepEqual(events, [[{ jobId: id }, { delaySeconds: 10 }]])
  const dispatch = () => dispatchOutbox(f.env as never, id)
  const state = () => f.sqlite.prepare('SELECT state FROM mail_outbox WHERE id=?').get(id)?.state
  const expire = () => f.sqlite.prepare('UPDATE mail_outbox SET due_at=0 WHERE id=?').run(id)
  return { ...f, draft, dispatch, state, expire }
}

test('outbox waits for its deadline; concurrent and replayed jobs deliver just once', async (t) => {
  const { dispatch, state, expire, sent } = await queuedFixture(t)
  assert.ok(Number(await dispatch()) > 0)
  assert.equal(state(), 'pending')
  assert.equal(sent.length, 0)
  expire()
  await Promise.all([dispatch(), dispatch()])
  await dispatch()
  assert.equal(state(), 'sent')
  assert.equal(sent.length, 1)
})

test('outbox rechecks the mailbox grant after the delay and releases denied drafts', async (t) => {
  const { sqlite, draft, dispatch, state, expire, sent } = await queuedFixture(t)
  sqlite.exec("DELETE FROM mailbox_access_grants WHERE mailbox_id='a'")
  expire()
  await dispatch()
  assert.equal(state(), 'failed')
  assert.equal(sent.length, 0)
  assert.equal(sqlite.prepare('SELECT status FROM outgoing_drafts WHERE id=?').get(draft.id)?.status, 'draft')
})

test('outbox does not retry if the provider receipt is uncertain', async (t) => {
  const { dispatch, state, expire, env } = await queuedFixture(t)
  let attempts = 0
  env.CORRESPONDENCE.send = async () => { attempts++; throw new Error('Lost receipt') }
  expire()
  await dispatch()
  await dispatch()
  assert.equal(state(), 'uncertain')
  assert.equal(attempts, 1)
})

test('delayed request never falls back to immediate delivery, even if queueing fails', async (t) => {
  const { sqlite, event, env, sent } = fixture(t)
  const draft = await create(event('', body))
  const payload = { delayed: true, senderId: 'a', senderAddress: first, revision: draft.revision, attachmentIds: [] }
  await assert.rejects(send(event(draft.id, payload)), { statusCode: 503 })
  sqlite.exec(readFileSync(new URL('../scripts/lib/local-outbox.sql', import.meta.url), 'utf8'))
  Object.assign(env, { MAIL_OUTBOX: { async send() { throw new Error('Queue unavailable') } } })
  await assert.rejects(send(event(draft.id, payload)), { statusCode: 503 })
  assert.equal(sqlite.prepare('SELECT state FROM mail_outbox').get()?.state, 'failed')
  assert.equal((await getDraft(event(draft.id))).status, 'draft')
  assert.equal((await getDraft(event(draft.id))).revision, draft.revision)
  const reply = await replyDraft(event('source', { textBody: 'Test', senderId: 'b' }))
  const confirmation = { delayed: true, senderId: 'b', senderAddress: second, revision: reply.revision }
  await assert.rejects(sendReply(event('source', confirmation)), { statusCode: 503 })

  // Both editors can retry the same revision without a reload.
  Object.assign(env, { MAIL_OUTBOX: { async send() {} } })
  assert.ok('jobId' in await send(event(draft.id, payload)))
  assert.ok('jobId' in await sendReply(event('source', confirmation)))
  assert.equal(sent.length, 0)
})

test('trashing a thread during an immediate send leaves the unsent reply retryable', async (t) => {
  const { event, sqlite, sent } = fixture(t)
  const draft = await replyDraft(event('source', { textBody: 'Bonjour', senderId: 'b' }))
  const confirm = () => sendReply(event('source', { senderId: 'b', senderAddress: second, revision: draft.revision }))
  sqlite.exec(`CREATE TRIGGER trash_on_claim AFTER UPDATE OF status ON drafts WHEN NEW.status='sending'
    BEGIN UPDATE messages SET trashed_at='now' WHERE id=NEW.reply_to_message_id; END;`)
  await assert.rejects(confirm(), { statusCode: 409 })
  assert.equal(sent.length, 0)

  sqlite.exec("DROP TRIGGER trash_on_claim; UPDATE messages SET trashed_at=NULL WHERE id='source'")
  assert.equal((await getReply(event('source')))?.status, 'draft')
  await confirm()
  assert.deepEqual(sent.map(mail => mail.text), ['Bonjour'])
})

test('new mail uses the workspace primary; explicitly changing it preserves draft visibility and the sent MIME', async (t) => {
  const { event, sqlite, sent, checkCopy } = fixture(t)
  const options = await list(event())
  assert.equal(options.suggestedId, 'a')
  assert.deepEqual(options.senders.map(row => row.id).sort(), ['a','b','d'])
  const draft = await create(event('', body))
  assert.equal(draft.senderId, 'a')
  const updated = await edit(event(draft.id, { ...body, senderId: 'b', expectedRevision: draft.revision }))
  assert.equal((await getDraft(event(draft.id))).senderId, 'b')
  assert.equal(sqlite.prepare('SELECT mailbox_id FROM outgoing_drafts WHERE id=?').get(draft.id)?.mailbox_id, 'a')
  await assert.rejects(send(event(draft.id, { senderId: 'a', senderAddress: first, revision: draft.revision, attachmentIds: [] })), { statusCode: 404 })
  await assert.rejects(send(event(draft.id, { senderId: 'b', senderAddress: second, revision: 'stale', attachmentIds: [] })), { statusCode: 409 })
  const result = await send(event(draft.id, { senderId: 'b', senderAddress: second, revision: updated.revision, attachmentIds: [] }))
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
  await assert.rejects(sendReply(event('source', { senderId: 'a', senderAddress: first, revision: draft.revision, attachmentIds: [] })), { statusCode: 409 })
  assert.equal(sent.length, 0)
  const result = await sendReply(event('source', { senderId: 'b', senderAddress: second, revision: draft.revision, attachmentIds: [] }))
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
  await assert.rejects(send(event(draft.id, { senderId: 'a', senderAddress: first, revision: draft.revision, attachmentIds: [] })), { statusCode: 403 })
  await assert.rejects(send(event(draft.id, { senderId: 'c', senderAddress: 'hello@other.test', revision: draft.revision, attachmentIds: [] })), { statusCode: 404 })
  assert.equal(sent.length, 0)
})

test('send checks authorization again, including stale grants, unverified domains and invalid pilot configuration', async (t) => {
  const { sqlite, event, sent } = fixture(t)
  const draft = await create(event('', body))
  const confirmation = { senderId: 'a', senderAddress: first, revision: draft.revision, attachmentIds: [] }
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
  const updated = await edit(event(draft.id, { ...body, senderId: 'b', expectedRevision: draft.revision }))
  sqlite.exec("DELETE FROM mailbox_access_grants WHERE mailbox_id='b'")
  assert.equal((await getDraft(event(draft.id))).senderId, null)
  await assert.rejects(send(event(draft.id, { senderId: 'b', senderAddress: second, revision: updated.revision, attachmentIds: [] })), { statusCode: 403 })
  assert.equal(sent.length, 0)
})

test('unconfirmed sender or uncertain provider acceptance never triggers a silent retry', async (t) => {
  const { event, sqlite, env } = fixture(t)
  const draft = await create(event('', body))
  const confirmation = { senderId: 'a', senderAddress: first, revision: draft.revision, attachmentIds: [] }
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

function replyEditor(t: TestContext, event: ReturnType<typeof fixture>['event']) {
  const request = async (url: string, opts: { method?: string, body?: unknown, query?: unknown } = {}) => {
    if (url === '/api/mailboxes/senders') return list(event('', null, opts.query))
    if (url === '/api/messages/source/send') return sendReply(event('source', opts.body))
    assert.equal(url, '/api/messages/source/draft')
    return opts.method === 'PUT' ? replyDraft(event('source', opts.body)) : getReply(event('source'))
  }
  Object.assign(globalThis, { $fetch: request })
  t.after(() => { Reflect.deleteProperty(globalThis, '$fetch') })
  return useMailReply({
    activeMessage: computed(() => ({ id: 'source' })),
    canWrite: computed(() => true),
    translate: key => key,
    afterSend: async () => {},
  })
}

test('a senderless reply survives provisioning, explicit selection and a fresh editor', async (t) => {
  const { event, sqlite, sent } = fixture(t)
  sqlite.exec("DELETE FROM mailbox_senders WHERE mailbox_id IN ('a', 'b')")
  const initial = await replyDraft(event('source', { textBody: 'Bien reçu.', senderId: null }))
  const choices = () => list(event('', null, { replyTo: 'source' }))
  assert.deepEqual((await choices()).senders, [])

  sqlite.exec("INSERT INTO mailbox_senders SELECT id,workspace_id,address,'correspondence' FROM mailboxes WHERE id='b'")
  const ui = replyEditor(t, event)
  await ui.openComposer()
  assert.equal(ui.body.value, 'Bien reçu.')
  assert.deepEqual(ui.senders.value, [{ id: 'b', address: second }])
  assert.equal(ui.senderId.value, '')
  await ui.requestSend()
  assert.equal(ui.sendConfirmOpen.value, false)
  assert.equal((await getReply(event('source'))).revision, initial.revision)

  ui.senderId.value = 'b'
  assert.equal(ui.saving.value, true)
  await ui.minimize()
  const reopened = replyEditor(t, event)
  await reopened.openComposer()
  assert.equal(reopened.sender.value?.address, second)
  assert.equal(reopened.body.value, 'Bien reçu.')
  await reopened.requestSend()
  assert.equal(reopened.sendConfirmOpen.value, true)
  assert.equal(sent.length, 0)
  await reopened.send()
  assert.equal(sent.length, 1)
  assert.equal(sent[0].from.email, second)
  assert.equal(sent[0].text, 'Bien reçu.')
})

test('two editors cannot confirm a concurrent save as their own reply', async (t) => {
  const { event, sent } = fixture(t)
  const left = replyEditor(t, event)
  const right = replyEditor(t, event)
  await Promise.all([left.openComposer(), right.openComposer()])
  left.body.value = 'Original'
  right.body.value = 'Concurrent'
  await Promise.all([left.requestSend(), right.requestSend()])
  const dialogs = [left, right].filter(editor => editor.sendConfirmOpen.value)
  assert.equal(dialogs.length, 1)
  const winner = dialogs[0]!
  const other = winner === left ? right : left
  assert.equal(other.conflict.value, true)
  assert.equal(other.body.value, winner === left ? 'Concurrent' : 'Original')
  await other.send()
  assert.equal(sent.length, 0)
  await winner.send()
  assert.deepEqual(sent.map(message => message.text), [winner.body.value])
  assert.equal((await getReply(event('source'))), null)
  other.closeLocal()
  assert.equal(other.composerOpen.value, false)
  assert.equal((await getReply(event('source'))), null)
})

test('a later edit invalidates confirmation even when the display timestamp is identical', async (t) => {
  const { event, sent, sqlite } = fixture(t)
  const ui = replyEditor(t, event)
  await ui.openComposer()
  ui.body.value = 'Original'
  await ui.requestSend()
  assert.ok(ui.sendConfirmOpen.value)
  const original = (await getReply(event('source')))!
  const concurrent = await replyDraft(event('source', {
    expectedRevision: original.revision, senderId: 'b', textBody: 'Concurrent',
  }))
  assert.notEqual(original.revision, concurrent.revision)
  sqlite.prepare('UPDATE drafts SET updated_at=?').run(original.updatedAt)
  await ui.send()
  assert.equal(sent.length, 0)
  assert.equal(ui.body.value, 'Original')
  assert.equal((await getReply(event('source')))?.textBody, 'Concurrent')
  assert.equal(ui.sendConfirmOpen.value, false)
  assert.equal(ui.conflict.value, true)
  await ui.reloadDraft()
  assert.equal(ui.conflict.value, false)
  assert.equal(ui.body.value, 'Concurrent')
  assert.equal(ui.sendConfirmOpen.value, false)
  assert.equal(sent.length, 0)
  await assert.rejects(replyDraft(event('source', {
    expectedRevision: original.revision, senderId: 'b', textBody: 'Stale',
  })), { statusCode: 409 })
})

test('minimize flushes the latest body and identity before reopening without waiting for autosave', async (t) => {
  const { event } = fixture(t)
  const ui = replyEditor(t, event)
  await ui.openComposer()
  ui.body.value = 'Pas encore enregistré'
  const firstSave = ui.saveDraft()
  ui.body.value = 'Derniers caractères'
  ui.senderId.value = 'a'
  await Promise.all([firstSave, ui.minimize()])
  assert.equal(ui.composerOpen.value, false)
  await ui.openComposer()
  assert.equal(ui.body.value, 'Derniers caractères')
  assert.equal(ui.senderId.value, 'a')
  assert.equal((await getReply(event('source')))?.textBody, 'Derniers caractères')
  ui.body.value = 'Réouverture immédiate'
  await Promise.all([ui.minimize(), ui.openComposer()])
  assert.equal(ui.composerOpen.value, true)
  assert.equal(ui.body.value, 'Réouverture immédiate')
  assert.equal((await getReply(event('source')))?.textBody, ui.body.value)
})

test('a failed save leaves the reply visible and editable on minimize', async (t) => {
  const { event } = fixture(t)
  const ui = replyEditor(t, event)
  await ui.openComposer()
  ui.body.value = 'À garder'
  Object.assign(globalThis, { $fetch: async () => { throw new Error('offline') } })
  await ui.minimize()
  assert.equal(ui.composerOpen.value, true)
  assert.equal(ui.saved.value, false)
  assert.equal(ui.body.value, 'À garder')
  assert.equal(ui.error.value, 'mail.replySaveError')
})

test('standalone mail refuses stale edits, missing or changed attachment sets, then sends only reviewed files', async (t) => {
  const { event, env, sent } = fixture(t)
  const initial = await create(event('', body))
  const id = initial.id
  const draft = await edit(event(id, { ...body, expectedRevision: initial.revision }))
  await assert.rejects(edit(event(id, { ...body, expectedRevision: initial.revision })), { statusCode: 409 })
  const review = { senderId: 'a', senderAddress: first, revision: draft.revision }
  const add = (name: string) => upload(event(id, [
    { name: 'file', filename: name, data: Buffer.from('local fixture'), type: 'text/plain' },
  ]))
  const without = (attachmentId: string) => {
    const source = event(id) as Request
    return remove({ ...source, params: { id, attachmentId } } as never)
  }
  const confirm = (attachmentIds: string[]) => send(event(id, { ...review, attachmentIds }))
  const file = await add('first.txt')
  await assert.rejects(confirm([]), { statusCode: 409 })
  await assert.rejects(send(event(id, review)), { statusCode: 409 })
  assert.deepEqual(await without(file.id), { deleted: true })
  await assert.rejects(confirm([file.id]), { statusCode: 409 })
  const replacement = await add('first.txt')
  await assert.rejects(confirm([file.id]), { statusCode: 409 })
  await assert.rejects(confirm([replacement.id, replacement.id]), { statusCode: 409 })
  assert.equal(sent.length, 0)
  Object.assign(env.MAIL_STORE, { get: async (key: string) => new Response(env.MAIL_STORE.objects.get(key)) })
  await confirm([replacement.id])
  assert.equal(sent.length, 1)
  assert.deepEqual(sent[0]?.attachments?.map(file => file.filename), ['first.txt'])
})

test('after a reply conflict reloading is explicit and leaves the remote version unchanged', async (t) => {
  const { event, sent } = fixture(t)
  const ui = replyEditor(t, event)
  await ui.openComposer()
  ui.body.value = 'Copie locale'
  const remote = await replyDraft(event('source', { textBody: 'Version distante', senderId: 'b' }))
  await ui.minimize()
  assert.equal(ui.conflict.value, true)
  assert.equal(ui.body.value, 'Copie locale')
  await ui.requestSend()
  assert.equal(ui.sendConfirmOpen.value, false)
  const fetch = Reflect.get(globalThis, '$fetch')
  Object.assign(globalThis, { $fetch: async () => { throw new Error('offline') } })
  await ui.reloadDraft()
  assert.equal(ui.body.value, 'Copie locale')
  assert.equal(ui.conflict.value, true)
  Object.assign(globalThis, { $fetch: fetch })
  await ui.reloadDraft()
  assert.equal(ui.body.value, 'Version distante')
  assert.equal(ui.conflict.value, false)
  assert.equal((await getReply(event('source')))?.revision, remote.revision)
  await ui.minimize()
  assert.equal(ui.composerOpen.value, false)
  assert.equal(sent.length, 0)
})

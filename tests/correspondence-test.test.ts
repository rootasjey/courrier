import assert from 'node:assert/strict'
import { readFileSync, readdirSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { test, type TestContext } from 'node:test'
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
const send = (await import('../server/api/outgoing-drafts/[id]/send.post.ts')).default
const replyDraft = (await import('../server/api/messages/[id]/draft.put.ts')).default
const reply = (await import('../server/api/messages/[id]/send.post.ts')).default
const sql = readFileSync(new URL('../scripts/lib/provision-correspondence-test.sql', import.meta.url), 'utf8')
const service = 'hello@courrier.day'
const developer = 'jeremie@corpinot.cc'
const legacy = 'legacy-courrier-workspace'
const outside = 'contact@example.test'
const content = { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Test' }] }] }

function fixture(t: TestContext) {
  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())
  db.exec('PRAGMA foreign_keys = ON')
  const migrations = new URL('../migrations/', import.meta.url)
  for (const name of readdirSync(migrations).filter(file => file.endsWith('.sql')).sort()) {
    db.exec(readFileSync(new URL(name, migrations), 'utf8'))
  }

  const accountUser = { id: crypto.randomUUID(), activeWorkspaceId: 'ws' }
  const uid = accountUser.id
  db.exec(`
    INSERT INTO users (id,email,created_at,updated_at) VALUES ('${uid}','operator@example.test','now','now');
    INSERT INTO platform_admins (user_id,created_at) VALUES ('${uid}','now');
    INSERT INTO workspaces (id,name,created_at,updated_at) VALUES ('ws','Courrier','now','now');
    INSERT INTO workspace_memberships (id,workspace_id,user_id,role,created_at)
      VALUES ('one','ws','${uid}','owner','now'), ('two','${legacy}','${uid}','owner','now');
    INSERT INTO workspace_domains (id,workspace_id,domain,verification_status,created_at)
      VALUES ('a','ws','courrier.day','verified','now'),('b','${legacy}','corpinot.cc','verified','now');
    INSERT INTO mailboxes (id,workspace_id,domain_id,address,created_at) VALUES
      ('one','ws','a','${service}','now'),('two','${legacy}','b','${developer}','now'),
      ('other','ws','a','other@courrier.day','now');
    INSERT INTO mailbox_access_grants (workspace_id,mailbox_id,user_id,created_at)
      SELECT workspace_id,id,'${uid}','now' FROM mailboxes WHERE id IN ('one','two','other');
    INSERT INTO messages (id,message_id,envelope_to,envelope_from,sender_address,received_at,raw_object_key,mailbox_domain,folder)
      VALUES ('source','<source@example.test>','${service}','${developer}','${developer}','now','local.eml','courrier.day','Imbox');
  `)

  // A local stub is the only permitted delivery target. Never contact Cloudflare.
  const sent: { from: { email: string }, to: string | string[] }[] = []
  const unexpected = { async send() { throw new Error('Unexpected transport') } }
  const env = {
    DB: new ConcurrentD1(true, false, db),
    MAIL_STORE: new MemoryR2(),
    ACCOUNT_EMAIL: unexpected, EMAIL: unexpected, CORRESPONDENCE: unexpected,
    CORRESPONDENCE_TEST: { async send(mail: typeof sent[number]) {
      sent.push(mail)
      return { messageId: '<delivery-' + sent.length + '@example.test>' }
    } },
  }
  function event(id = '', body?: unknown, query?: unknown) {
    return { params: { id }, body, query, context: { accountUser, cloudflare: { env } } } as never
  }
  return { db, accountUser, sent, env, event }
}

test('operator provisioning is atomic, repeatable and does not change primary senders', async t => {
  const { db, event, accountUser } = fixture(t)
  const provision = db.prepare(sql)
  assert.deepEqual((await list(event())).senders, [])
  for (const change of [
    "UPDATE workspace_domains SET verification_status='pending' WHERE id='b'",
    "UPDATE mailbox_access_grants SET status='suspended' WHERE mailbox_id='one'",
    "UPDATE workspace_memberships SET role='member' WHERE id='two'",
    "INSERT INTO mailbox_senders VALUES ('one','ws','hello@courrier.day','correspondence')",
    `INSERT INTO users (id,email,created_at,updated_at) VALUES ('extra','extra@example.test','now','now');
     INSERT INTO workspace_memberships (id,workspace_id,user_id,role,created_at) VALUES ('extra','ws','extra','member','now');
     INSERT INTO mailbox_access_grants (workspace_id,mailbox_id,user_id,created_at) VALUES ('ws','one','extra','now')`,
  ]) {
    db.exec('SAVEPOINT beforeChange')
    db.exec(change)
    assert.equal(provision.run().changes, 0)
    db.exec('ROLLBACK TO beforeChange; RELEASE beforeChange')
  }
  assert.equal(provision.run().changes, 2)
  assert.equal(provision.run().changes, 0)

  db.exec("INSERT INTO mailbox_senders VALUES ('other','ws','other@courrier.day','correspondence')")
  assert.deepEqual(await list(event()), { senders: [{ id: 'one', address: service }], primaryId: null, suggestedId: null })
  accountUser.activeWorkspaceId = legacy
  assert.deepEqual((await list(event())).senders, [{ id: 'two', address: developer }])
})

test('the trial sends both ways but refuses other recipients, aliases and copies before locking a draft', async t => {
  const { db, accountUser, event, sent } = fixture(t)
  db.exec(sql)
  for (const [ws, senderId, senderAddress, to] of [['ws','one',service,developer], [legacy,'two',developer,service]]) {
    accountUser.activeWorkspaceId = ws
    const identity = { senderId, senderAddress, attachmentIds: [] }
    for (const fields of [
      { to: outside }, { to: senderAddress }, { to: to + ', ' + outside },
      { to: to.replace('@', '+test@') }, { to, cc: outside }, { to, bcc: outside },
    ]) {
      const draft = await create(event('', { ...fields, content, senderId }))
      await assert.rejects(send(event(draft.id, { ...identity, revision: draft.revision })), { statusCode: 403 })
      assert.equal(db.prepare('SELECT status FROM outgoing_drafts WHERE id=?').get(draft.id)?.status, 'draft')
    }
    const draft = await create(event('', { senderId, to, content }))
    await send(event(draft.id, { ...identity, revision: draft.revision }))
  }
  assert.deepEqual(sent.map(mail => [mail.from.email, mail.to]), [[service,[developer]], [developer,[service]]])
})

test('a late Cci change cannot reach the provider, and an uncertain result is not retried', async t => {
  const { db, event, env, sent } = fixture(t)
  db.exec(sql)
  const draft = await create(event('', { senderId: 'one', to: developer, content }))
  const confirmation = { senderId: 'one', senderAddress: service, revision: draft.revision, attachmentIds: [] }
  const status = () => db.prepare('SELECT status FROM outgoing_drafts WHERE id=?').get(draft.id)?.status
  db.exec(`CREATE TRIGGER add_copy AFTER UPDATE OF status ON outgoing_drafts WHEN NEW.status='sending'
    BEGIN UPDATE outgoing_drafts SET bcc_address='${outside}' WHERE id=NEW.id; END;`)
  await assert.rejects(send(event(draft.id, confirmation)), { statusCode: 403 })
  assert.equal(status(), 'draft')
  assert.equal(sent.length, 0)

  db.exec("DROP TRIGGER add_copy; UPDATE outgoing_drafts SET bcc_address=''")
  let attempts = 0
  env.CORRESPONDENCE_TEST.send = async () => {
    attempts++
    throw new Error('Lost receipt')
  }
  await assert.rejects(send(event(draft.id, confirmation)), { statusCode: 503 })
  assert.equal(status(), 'sending')
  await assert.rejects(send(event(draft.id, confirmation)), { statusCode: 409 })
  assert.equal(attempts, 1)
})

test('replies validate the stored target again after claiming and remain editable on a definite rejection', async t => {
  const { db, event, env, sent } = fixture(t)
  db.exec(sql)
  const draft = await replyDraft(event('source', { textBody: 'Bien reçu.', senderId: 'one' }))
  const confirmation = { senderId: 'one', senderAddress: service, revision: draft.revision }
  const state = () => db.prepare('SELECT status FROM drafts WHERE reply_to_message_id=?').get('source')?.status
  db.exec(`CREATE TRIGGER change_target AFTER UPDATE OF status ON drafts WHEN NEW.status='sending'
    BEGIN UPDATE drafts SET to_address='${outside}' WHERE id=NEW.id; END;`)
  await assert.rejects(reply(event('source', confirmation)), { statusCode: 403 })
  assert.equal(state(), 'draft')
  await assert.rejects(reply(event('source', { ...confirmation, to: developer })), { statusCode: 403 })
  assert.equal(sent.length, 0)

  db.exec(`DROP TRIGGER change_target; UPDATE drafts SET to_address='${developer}'`)
  const original = env.CORRESPONDENCE_TEST.send
  env.CORRESPONDENCE_TEST.send = async () => { throw Object.assign(new Error(), { code: 'E_RECIPIENT_NOT_ALLOWED' }) }
  await assert.rejects(reply(event('source', confirmation)), { statusCode: 502 })
  assert.equal(state(), 'draft')
  env.CORRESPONDENCE_TEST.send = original
  await reply(event('source', confirmation))
  assert.deepEqual(sent.map(mail => [mail.from.email, mail.to]), [[service, developer]])
})

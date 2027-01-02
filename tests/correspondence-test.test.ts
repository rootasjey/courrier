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
  requireUserSession: async () => { throw new Error('Missing local session fixture') },
  readBody: async (event: Request) => event.body,
  createError: (options: { statusMessage: string }) => Object.assign(new Error(options.statusMessage), options),
})
const list = (await import('../server/api/mailboxes/senders.get.ts')).default
const create = (await import('../server/api/outgoing-drafts.post.ts')).default
const reopen = (await import('../server/api/outgoing-drafts/[id].get.ts')).default
const setPrimary = (await import('../server/api/workspace/primary-sender.put.ts')).default
const send = (await import('../server/api/outgoing-drafts/[id]/send.post.ts')).default
const replyDraft = (await import('../server/api/messages/[id]/draft.put.ts')).default
const reply = (await import('../server/api/messages/[id]/send.post.ts')).default
const { dispatchOutbox } = await import('../server/utils/dispatch-outbox.ts')
const sql = readFileSync(new URL('../scripts/lib/provision-correspondence-test.sql', import.meta.url), 'utf8')
const service = 'hello@courrier.day'
const developer = 'jeremie@corpinot.cc'
const legacy = 'legacy-courrier-workspace'
const pilot = { id: 'legacy-sender-courrier-test-verbatims-cc', address: 'courrier-test@verbatims.cc' }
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
  type Mail = {
    from: { email: string }
    to: string | string[]
    cc?: string[]
    bcc?: string[]
    headers?: Record<string, string>
  }
  const sent: Mail[] = []
  const external: Mail[] = []
  const unexpected = { async send() { assert.fail('Unexpected transport') } }
  const env = {
    DB: new ConcurrentD1(true, false, db),
    MAIL_STORE: new MemoryR2(),
    COURRIER_DELIVERY_TEST_OWNER_ID: uid as string | undefined,
    COURRIER_EXTERNAL_RECIPIENTS: undefined as string | undefined,
    COURRIER_ENVIRONMENT: undefined as string | undefined,
    CORRESPONDENCE_EXTERNAL: { async send(mail: Mail) {
      external.push(mail)
      return { messageId: '<external-' + external.length + '@example.test>' }
    } },
    ACCOUNT_EMAIL: unexpected, EMAIL: unexpected, CORRESPONDENCE: unexpected,
    CORRESPONDENCE_TEST: { async send(mail: typeof sent[number]) {
      sent.push(mail)
      return { messageId: '<delivery-' + sent.length + '@example.test>' }
    } },
  }
  function event(id = '', body?: unknown, query?: unknown) {
    return { params: { id }, body, query, context: { accountUser, cloudflare: { env } } } as never
  }
  return { db, accountUser, sent, external, env, event }
}

test('the binding and even both provisioned rows are inert without explicit activation', async t => {
  const { db, env, event, accountUser } = fixture(t)
  env.COURRIER_DELIVERY_TEST_OWNER_ID = undefined
  db.exec("INSERT INTO mailbox_senders VALUES ('one','ws','hello@courrier.day','correspondence')")
  assert.deepEqual((await list(event())).senders, [])
  db.exec("INSERT INTO mailbox_senders VALUES ('two','legacy-courrier-workspace','jeremie@corpinot.cc','correspondence')")
  for (const setting of [undefined, '', 'not-a-uuid', crypto.randomUUID()]) {
    env.COURRIER_DELIVERY_TEST_OWNER_ID = setting
    assert.deepEqual((await list(event())).senders, [])
    await assert.rejects(create(event('', { senderId: 'one', to: developer, content })), { statusCode: 403 })
  }
  env.COURRIER_DELIVERY_TEST_OWNER_ID = accountUser.id
  Reflect.deleteProperty(env, 'CORRESPONDENCE_TEST')
  assert.deepEqual((await list(event())).senders, [])
})

test('while active the trial hides the default pilot, rejects stale confirmations and preserves existing drafts', async t => {
  const { db, env, event, accountUser, sent } = fixture(t)
  accountUser.activeWorkspaceId = legacy
  env.COURRIER_DELIVERY_TEST_OWNER_ID = undefined
  db.exec(`
    UPDATE workspace_domains SET verification_status='verified' WHERE id='legacy-domain-verbatims.cc';
    INSERT INTO mailbox_access_grants (workspace_id,mailbox_id,user_id,created_at)
      VALUES ('${legacy}','${pilot.id}','${accountUser.id}','now');
    INSERT INTO mailbox_senders VALUES ('${pilot.id}','${legacy}','${pilot.address}','pilot');
    INSERT INTO workspace_primary_senders VALUES ('${legacy}','${pilot.id}');
  `)
  db.exec(sql)
  assert.equal((await list(event())).suggestedId, pilot.id)
  const old = await create(event('', { to: outside, content }))
  assert.equal(old.senderId, pilot.id)

  env.COURRIER_DELIVERY_TEST_OWNER_ID = accountUser.id
  assert.deepEqual(await list(event()), {
    senders: [{ id: 'two', address: developer }], primaryId: null, suggestedId: 'two', primaryLocked: true,
  })
  for (const senderId of [undefined, pilot.id]) {
    await assert.rejects(create(event('', { senderId, to: outside, content })), { statusCode: 403 })
  }
  const stale = { senderId: pilot.id, senderAddress: pilot.address, revision: old.revision, attachmentIds: [] }
  await assert.rejects(send(event(old.id, stale)), { statusCode: 403 })
  const draft = await reopen(event(old.id))
  assert.equal(draft.senderId, null)
  assert.equal(draft.status, 'draft')
  assert.equal(draft.revision, old.revision)
  assert.equal(sent.length, 0)

  env.COURRIER_DELIVERY_TEST_OWNER_ID = undefined
  assert.equal((await list(event())).suggestedId, pilot.id)
  assert.equal((await reopen(event(old.id))).senderId, pilot.id)
})

test('a temporary choice cannot overwrite the saved workspace default, even with fresh MFA', async t => {
  const { db, event, accountUser } = fixture(t)
  db.exec(sql)
  db.prepare("INSERT INTO auth_mfa_recovery_codes VALUES ('factor', ?, 'fixture', 'now', NULL)").run(accountUser.id)
  t.mock.method(globalThis, 'requireUserSession', async () => ({
    user: accountUser, activeWorkspaceId: accountUser.activeWorkspaceId,
    secure: { sessionVersion: 1, mfaVerifiedAt: Date.now() },
  }))
  await assert.rejects(setPrimary(event('', { senderId: 'one' })), { statusCode: 409 })
  assert.equal(db.prepare('SELECT count(*) AS n FROM workspace_primary_senders').get()?.n, 0)
})

test('a later grant never extends the trial to a second account', async t => {
  const { db, event, accountUser, sent } = fixture(t)
  db.exec(sql)
  const ownerId = accountUser.id
  const guestId = crypto.randomUUID()
  db.exec(`
    INSERT INTO users (id,email,created_at,updated_at) VALUES ('${guestId}','extra@example.test','now','now');
    INSERT INTO workspace_memberships (id,workspace_id,user_id,role,created_at)
      VALUES ('extra','ws','${guestId}','member','now');
    INSERT INTO mailbox_access_grants (workspace_id,mailbox_id,user_id,created_at)
      VALUES ('ws','one','${guestId}','now');
  `)
  accountUser.id = guestId
  assert.deepEqual((await list(event())).senders, [])
  await assert.rejects(create(event('', { senderId: 'one', to: developer, content })), { statusCode: 403 })
  await assert.rejects(replyDraft(event('source', { textBody: 'Test', senderId: 'one' })), { statusCode: 403 })
  accountUser.id = ownerId
  assert.deepEqual((await list(event())).senders, [])
  db.prepare("UPDATE mailbox_access_grants SET status='suspended' WHERE user_id=?").run(guestId)
  assert.equal((await list(event())).senders.length, 1)
  assert.equal(sent.length, 0)
})

test('both mailboxes, both owner roles and platform rights must stay valid through delivery', async t => {
  const { db, event, sent } = fixture(t)
  db.exec(sql)
  for (const change of [
    "DELETE FROM mailbox_senders WHERE mailbox_id='two'",
    "UPDATE mailbox_access_grants SET status='suspended' WHERE mailbox_id='two'",
    "UPDATE workspace_memberships SET role='admin' WHERE id='one'",
    "UPDATE workspace_memberships SET role='member' WHERE id='two'",
    "UPDATE workspace_domains SET verification_status='suspended' WHERE id='b'",
    "DELETE FROM platform_admins",
  ]) {
    db.exec('SAVEPOINT beforeChange')
    db.exec(change)
    assert.deepEqual((await list(event())).senders, [])
    db.exec('ROLLBACK TO beforeChange; RELEASE beforeChange')
  }
  const draft = await create(event('', { senderId: 'one', to: developer, content }))
  db.exec(`CREATE TRIGGER lose_rights AFTER UPDATE OF status ON outgoing_drafts WHEN NEW.status='sending'
    BEGIN DELETE FROM platform_admins; END;`)
  await assert.rejects(send(event(draft.id, {
    senderId: 'one', senderAddress: service, revision: draft.revision, attachmentIds: [],
  })), { statusCode: 403 })
  assert.equal(sent.length, 0)
  assert.equal(db.prepare('SELECT status FROM outgoing_drafts WHERE id=?').get(draft.id)?.status, 'draft')
})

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
  assert.deepEqual(await list(event()), {
    senders: [{ id: 'one', address: service }], primaryId: null, suggestedId: 'one', primaryLocked: true,
  })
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
  await assert.rejects(send(event(draft.id, confirmation)), { statusCode: 409 })
  confirmation.revision = (await reopen(event(draft.id))).revision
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
  await assert.rejects(reply(event('source', confirmation)), { statusCode: 409 })
  confirmation.revision = String(db.prepare('SELECT revision FROM drafts').get()?.revision)
  const original = env.CORRESPONDENCE_TEST.send
  env.CORRESPONDENCE_TEST.send = async () => { throw Object.assign(new Error(), { code: 'E_RECIPIENT_NOT_ALLOWED' }) }
  await assert.rejects(reply(event('source', confirmation)), { statusCode: 502 })
  assert.equal(state(), 'draft')
  env.CORRESPONDENCE_TEST.send = original
  await reply(event('source', confirmation))
  assert.deepEqual(sent.map(mail => [mail.from.email, mail.to]), [[service, developer]])
})

test('only an explicit Worker opt-in permits external recipients, never a request flag or a preview', async t => {
  const { db, env, accountUser, event, sent, external } = fixture(t)
  db.exec(sql)
  const draft = await create(event('', { senderId: 'one', to: outside, content }))
  const confirmation = {
    senderId: 'one', senderAddress: service, revision: draft.revision, attachmentIds: [],
    COURRIER_EXTERNAL_RECIPIENTS: 'enabled', external: true,
  }
  await assert.rejects(send(event(draft.id, confirmation)), { statusCode: 403 })
  for (const setting of ['', 'false', 'true', 'ENABLED']) {
    env.COURRIER_EXTERNAL_RECIPIENTS = setting
    assert.deepEqual((await list(event())).senders, [])
  }
  env.COURRIER_EXTERNAL_RECIPIENTS = 'enabled'
  env.COURRIER_ENVIRONMENT = 'preview'
  assert.deepEqual((await list(event())).senders, [])
  env.COURRIER_ENVIRONMENT = undefined
  for (const owner of [undefined, '', crypto.randomUUID()]) {
    env.COURRIER_DELIVERY_TEST_OWNER_ID = owner
    await assert.rejects(send(event(draft.id, confirmation)), { statusCode: 403 })
  }
  env.COURRIER_DELIVERY_TEST_OWNER_ID = accountUser.id
  Reflect.deleteProperty(env, 'CORRESPONDENCE_EXTERNAL')
  assert.deepEqual((await list(event())).senders, [])
  await assert.rejects(send(event(draft.id, confirmation)), { statusCode: 403 })
  assert.equal((await reopen(event(draft.id))).status, 'draft')
  assert.equal(sent.length + external.length, 0)
})

test('both owner mailboxes can write and reply externally only in their own workspace', async t => {
  const { db, env, event, accountUser, sent, external } = fixture(t)
  db.exec(sql)
  db.exec("INSERT INTO mailbox_senders VALUES ('other','ws','other@courrier.day','correspondence')")
  env.COURRIER_EXTERNAL_RECIPIENTS = 'enabled'
  const cc = 'team+copy@example.test'
  const bcc = 'private@example.test'
  for (const [ws, senderId, senderAddress, wrong] of [
    ['ws', 'one', service, 'two'], [legacy, 'two', developer, 'one'],
  ] as const) {
    accountUser.activeWorkspaceId = ws
    assert.deepEqual(await list(event()), {
      senders: [{ id: senderId, address: senderAddress }], primaryId: null, suggestedId: senderId, primaryLocked: true,
    })
    for (const id of [wrong, 'other', pilot.id]) {
      await assert.rejects(create(event('', { senderId: id, to: outside, content })), { statusCode: 403 })
    }
    const draft = await create(event('', { senderId, to: outside, cc, bcc, content }))
    const confirmation = { senderId, senderAddress, revision: draft.revision, attachmentIds: [] }
    await assert.rejects(send(event(draft.id, { ...confirmation, senderAddress: 'other@courrier.day' })), { statusCode: 409 })
    await send(event(draft.id, { ...confirmation, to: 'ignored@example.test' }))
    const mail = external.at(-1)!
    assert.equal(mail.from.email, senderAddress)
    assert.deepEqual(mail.to, [outside])
    assert.deepEqual(mail.cc, [cc])
    assert.deepEqual(mail.bcc, [bcc])

    db.prepare('UPDATE messages SET envelope_from=?, sender_address=?, envelope_to=?, mailbox_domain=? WHERE id=?')
      .run(outside, outside, senderAddress, senderAddress.split('@')[1], 'source')
    const response = await replyDraft(event('source', { textBody: 'Test', senderId }))
    await reply(event('source', { senderId, senderAddress, revision: response.revision, to: 'ignored@example.test' }))
    const answer = external.at(-1)!
    assert.equal(answer.from.email, senderAddress)
    assert.equal(answer.to, outside)
    assert.equal(answer.headers?.['In-Reply-To'], '<source@example.test>')
  }
  assert.equal(sent.length, 0)
  assert.equal(external.length, 4)
})

test('opening recipients does not allow a different reply target or a last-second blind copy', async t => {
  const { db, env, event, sent, external } = fixture(t)
  db.exec(sql)
  env.COURRIER_EXTERNAL_RECIPIENTS = 'enabled'
  const identity = { senderId: 'one', senderAddress: service }
  const draft = await create(event('', { senderId: 'one', to: outside, content }))
  const response = await replyDraft(event('source', { textBody: 'Test', senderId: 'one' }))
  db.exec(`
    CREATE TRIGGER add_copy AFTER UPDATE OF status ON outgoing_drafts WHEN NEW.status='sending'
      BEGIN UPDATE outgoing_drafts SET bcc_address='late@example.test' WHERE id=NEW.id; END;
    CREATE TRIGGER change_target AFTER UPDATE OF status ON drafts WHEN NEW.status='sending'
      BEGIN UPDATE drafts SET to_address='late@example.test' WHERE id=NEW.id; END;
  `)
  await assert.rejects(send(event(draft.id, { ...identity, attachmentIds: [], revision: draft.revision })), { statusCode: 403 })
  await assert.rejects(reply(event('source', { ...identity, revision: response.revision })), { statusCode: 403 })
  assert.equal((await reopen(event(draft.id))).status, 'draft')
  assert.equal(db.prepare('SELECT status FROM drafts').get()?.status, 'draft')
  db.exec('DROP TRIGGER change_target; DROP TRIGGER add_copy')
  await assert.rejects(send(event(draft.id, { ...identity, attachmentIds: [], revision: draft.revision })), { statusCode: 409 })
  await assert.rejects(reply(event('source', { ...identity, revision: response.revision })), { statusCode: 403 })
  assert.equal(sent.length + external.length, 0)
})

test('an external draft cannot leave after the owner loses access, the envelope changes, or the test resumes', async t => {
  const { db, env, event, sent, external } = fixture(t)
  db.exec(sql)
  db.exec(readFileSync(new URL('../scripts/lib/local-outbox.sql', import.meta.url), 'utf8'))
  Object.assign(env, { MAIL_OUTBOX: { async send() {} } })
  for (const change of ['copy', 'grant', 'rollback']) {
    env.COURRIER_EXTERNAL_RECIPIENTS = 'enabled'
    const draft = await create(event('', { senderId: 'one', to: outside, content }))
    const ticket = await send(event(draft.id, {
      senderId: 'one', senderAddress: service, attachmentIds: [], revision: draft.revision, delayed: true,
    }))
    assert.ok('jobId' in ticket)
    if (change === 'copy') db.prepare("UPDATE outgoing_drafts SET cc_address='late@example.test' WHERE id=?").run(draft.id)
    if (change === 'grant') db.exec("UPDATE mailbox_access_grants SET status='suspended' WHERE mailbox_id='two'")
    if (change === 'rollback') env.COURRIER_EXTERNAL_RECIPIENTS = undefined
    db.exec('UPDATE mail_outbox SET due_at=0')
    await dispatchOutbox(env as never, ticket.jobId)
    assert.equal(db.prepare('SELECT state FROM mail_outbox WHERE id=?').get(ticket.jobId)?.state, 'failed')
    db.exec("UPDATE mailbox_access_grants SET status='active' WHERE mailbox_id='two'")
    assert.equal((await reopen(event(draft.id))).status, 'draft')
  }
  assert.equal(sent.length + external.length, 0)
})

test('external delivery preserves recipient validation and the limit across To, Cc and Bcc', async t => {
  const { db, env, event, sent, external } = fixture(t)
  db.exec(sql)
  env.COURRIER_EXTERNAL_RECIPIENTS = 'enabled'
  const many = Array.from({ length: 50 }, (_, i) => 'local' + i + '@example.test').join(',')
  for (const fields of [{ to: outside, bcc: 'invalid' }, { to: many, cc: outside }, { to: 'a\u0000b@example.test' }]) {
    const draft = await create(event('', { ...fields, senderId: 'one', content }))
    await assert.rejects(send(event(draft.id, {
      senderId: 'one', senderAddress: service, revision: draft.revision, attachmentIds: [],
    })), { statusCode: 400 })
    assert.equal((await reopen(event(draft.id))).status, 'draft')
  }
  assert.equal(sent.length + external.length, 0)
})

test('an external refusal unlocks the draft, a missing receipt never retries or switches providers', async t => {
  const { db, env, event, sent } = fixture(t)
  db.exec(sql)
  env.COURRIER_EXTERNAL_RECIPIENTS = 'enabled'
  const draft = await create(event('', { senderId: 'one', to: outside, content }))
  const confirm = () => send(event(draft.id, {
    senderId: 'one', senderAddress: service, revision: draft.revision, attachmentIds: [],
  }))
  let attempts = 0
  env.CORRESPONDENCE_EXTERNAL.send = async () => {
    attempts++
    if (attempts === 1) throw Object.assign(new Error(), { code: 'E_RECIPIENT_NOT_ALLOWED' })
    throw new Error('Missing receipt')
  }
  await assert.rejects(confirm(), { statusCode: 502 })
  assert.equal((await reopen(event(draft.id))).status, 'draft')
  await assert.rejects(confirm(), { statusCode: 503 })
  await assert.rejects(confirm(), { statusCode: 409 })
  assert.equal(attempts, 2)
  assert.equal(sent.length, 0)
})

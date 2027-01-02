import assert from 'node:assert/strict'
import { readFileSync, readdirSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { test, type TestContext } from 'node:test'
import { handleIncomingEmail } from '../server/utils/email-handler.ts'
import { storeIncomingEmail, type MailStorageBindings } from '../server/utils/mail-store.ts'
import { getThreadGrouping, threadDeliveryColumns, type ThreadableMessage } from '../server/utils/threading.ts'
import { ConcurrentD1, MemoryR2 } from './fixtures/inbound-deliveries.ts'

const local = 'courrier-test@verbatims.cc'
const other = 'other@verbatims.cc'
const remote = 'jules@example.net'
const parent = '<outbound@example.org>'
const auth = 'Authentication-Results: mx.cloudflare.net; spf=pass smtp.mailfrom=bounce.example.net;\r\n\tdkim=pass header.d=example.net; dmarc=pass (p=reject) header.from=example.net'

function mime(id: string, {
  from = remote, authResult = auth, link = 'In-Reply-To: ' + parent, subject = 'Re: Confirmation',
} = {}) {
  return [
    authResult, 'From: ' + from, 'To: ' + local, 'Subject: ' + subject,
    'Message-ID: <' + id + '@example.net>', link, 'Content-Type: text/plain; charset=utf-8',
  ].filter(Boolean).join('\r\n') + '\r\n\r\nBien reçu.'
}

function fixture(t: TestContext) {
  const sqlite = new DatabaseSync(':memory:')
  t.after(() => sqlite.close())
  const migrations = new URL('../migrations/', import.meta.url)
  for (const name of readdirSync(migrations).filter(file => file.endsWith('.sql')).sort()) {
    sqlite.exec(readFileSync(new URL(name, migrations), 'utf8'))
  }
  sqlite.exec(`
    UPDATE workspace_domains SET verification_status='verified' WHERE id='legacy-domain-verbatims.cc';
    INSERT INTO mailboxes (id,workspace_id,domain_id,address,created_at)
      VALUES ('other','legacy-courrier-workspace','legacy-domain-verbatims.cc','${other}','now');
    INSERT INTO messages (id,message_id,envelope_from,envelope_to,sender_address,subject,received_at,
      raw_object_key,mailbox_domain,folder,is_outgoing,screener_state)
      VALUES ('sent','${parent}','${local}','${remote}','${local}','Confirmation','2025-01-01T10:00:00Z',
        'sent.eml','verbatims.cc','Imbox',1,'cleared');
  `)
  const env = { DB: new ConcurrentD1(true, false, sqlite), MAIL_STORE: new MemoryR2() } as unknown as MailStorageBindings

  async function receive(raw: string, to = local) {
    let rejected = false
    await handleIncomingEmail({
      from: 'return@bounce.example.net', to, raw: new Response(raw).body!,
      setReject() { rejected = true },
      async forward() { assert.fail('Unexpected forwarding') },
    }, env)
    return rejected
  }
  function rows() {
    return sqlite.prepare(`
      SELECT id, ${threadDeliveryColumns}, mailbox_domain, folder, in_reply_to, references_header
      FROM messages
    `).all() as ThreadableMessage[]
  }
  const folder = (id: string) => sqlite.prepare('SELECT folder FROM messages WHERE rfc_message_id=?')
    .get('<' + id + '@example.net>')?.folder
  function state(id: string) {
    const row = sqlite.prepare('SELECT folder, is_set_aside, is_reply_later FROM messages WHERE rfc_message_id=?')
      .get('<' + id + '@example.net>')
    assert.ok(row)
    return [row.folder, row.is_set_aside, row.is_reply_later]
  }
  return { sqlite, receive, rows, folder, state, env }
}

test('verified reply joins its outbound thread, without admitting the next independent message', async t => {
  const { sqlite, receive, rows, folder } = fixture(t)
  const raw = mime('reply', { from: 'Jules <Jules@Example.NET>', subject: 'Nouveau titre' })
  await receive(raw)
  await receive(raw)
  await receive(mime('unrelated', { link: '' }))

  assert.equal(folder('reply'), 'Imbox')
  assert.equal(folder('unrelated'), 'Screener')
  assert.equal(sqlite.prepare('SELECT count(*) AS n FROM sender_rules').get()?.n, 0)
  const messages = rows()
  assert.equal(messages.length, 3)
  const grouped = getThreadGrouping(messages).threadIds
  const reply = messages.find(row => row.rfc_message_id === '<reply@example.net>')!
  assert.equal(grouped.get(reply.id), grouped.get('sent'))
})

test('only the nearest parent, exact recipient and actual delivery mailbox qualify', async t => {
  const { sqlite, receive, folder } = fixture(t)
  sqlite.prepare('UPDATE messages SET envelope_to=?, folder=? WHERE id=?')
    .run('other@example.net, ' + remote + ', third@example.org', 'Paper Trail', 'sent')
  await receive(mime('last-ref', { link: 'References: <older@example.org> ' + parent }))
  assert.equal(folder('last-ref'), 'Paper Trail')
  await receive(mime('wrong-box'), other)
  await receive(mime('suffix', { from: 'notjules@example.net' }))
  await receive(mime('unrelated-parent', { link: 'In-Reply-To: <other@example.org>\r\nReferences: ' + parent }))
  await receive(mime('old-ref', { link: 'References: ' + parent + ' <different@example.org>' }))
  await receive(mime('bad-refs', { link: 'References: invalid ' + parent }))
  await receive(mime('duplicate-refs', { link: 'References: ' + parent + ' <other@example.org> ' + parent }))
  await receive(mime('ambiguous', { link: 'In-Reply-To: ' + parent + '\r\nIn-Reply-To: <other@example.org>' }))
  for (const name of ['wrong-box', 'suffix', 'unrelated-parent', 'old-ref', 'bad-refs', 'duplicate-refs', 'ambiguous']) {
    assert.equal(folder(name), 'Screener')
  }
  sqlite.exec("UPDATE messages SET trashed_at='now' WHERE id='sent'")
  await receive(mime('trashed'))
  assert.equal(folder('trashed'), 'Screener')
  sqlite.exec("UPDATE messages SET trashed_at=NULL, is_outgoing=0 WHERE id='sent'")
  await receive(mime('not-outbound'))
  assert.equal(folder('not-outbound'), 'Screener')
})

test('only the first MX result counts, including folded fields, nested comments and quoted properties', async t => {
  const { receive, folder } = fixture(t)
  for (const [id, authResult] of [
    ['minimal', 'Authentication-Results: mx.cloudflare.net; dmarc=pass header.from=example.net'],
    ['signed', auth.replace('spf=pass', 'spf=none')],
    ['folded', auth + '\r\nAuthentication-Results: mx.cloudflare.net; dmarc=fail'],
    ['quoted', 'Authentication-Results: mx.cloudflare.net; dkim=pass reason="a; b"; DMARC=pass (a (b)) header.from="EXAMPLE.NET"'],
  ] as const) {
    await receive(mime(id, { authResult }))
    assert.equal(folder(id), 'Imbox')
  }
})

test('unverified or ambiguous From and authentication results stay in the Screener', async t => {
  const { receive, folder, env } = fixture(t)
  const cases = [
    { authResult: '' },
    { authResult: auth.replace('dmarc=pass', 'dmarc=fail') + '\r\n' + auth },
    { authResult: 'Authentication-Results: other.test; dmarc=pass\r\n' + auth },
    { authResult: 'Authentication-Results: mx.cloudflare.net; dkim=pass; spf=pass' },
    { authResult: 'Authentication-Results: mx.cloudflare.net; dkim=pass header.from=example.net; dmarc=pass' },
    { authResult: 'Authentication-Results: mx.cloudflare.net; dmarc=pass (header.from=example.net)' },
    { authResult: auth + ' header.from=example.net' },
    { authResult: 'Authentication-Results: mx.cloudflare.net; dmarc=fail (x; dmarc=pass)' },
    { authResult: 'Authentication-Results: mx.cloudflare.net; dkim=pass reason="x; dmarc=pass"' },
    { authResult: 'Authentication-Results: mx.cloudflare.net; dmarc=pass; dmarc=fail' },
    { authResult: 'Authentication-Results: mx.cloudflare.net; dmarc=pass (unclosed' },
    { authResult: auth.replace('header.from=example.net', 'header.from=other.example') },
    { from: remote + '\r\nFrom: other@example.net' },
    { from: remote + ', other@example.net' },
  ]
  for (const [i, options] of cases.entries()) {
    await receive(mime('case-' + i, options))
    assert.equal(folder('case-' + i), 'Screener', 'case ' + i)
  }
  await storeIncomingEmail(new TextEncoder().encode(mime('imported')).buffer, { from: remote, to: local }, env)
  assert.equal(folder('imported'), 'Screener')
})

for (const mode of ['set_aside', 'reply_later'] as const) {
  test(mode + ': only a verified participant inherits priority, otherwise apply the rule or screen', async t => {
    const { sqlite, receive, state } = fixture(t)
    const source = mode === 'set_aside' ? 'Imbox' : 'Paper Trail'
    const priority = mode === 'set_aside' ? [source, 1, 0] : [source, 0, 1]
    sqlite.prepare("UPDATE messages SET is_" + mode + "=1, folder=? WHERE id='sent'").run(source)

    await receive(mime('unverified', { authResult: '' }))
    await receive(mime('mismatch', { from: 'someone@example.net' }))
    await receive(mime('sibling'), other)
    await receive(mime('ancestor', { link: 'In-Reply-To: <missing@example.net>\r\nReferences: ' + parent }))
    await receive(mime('no-domain', { authResult: 'Authentication-Results: mx.cloudflare.net; dmarc=pass' }))
    for (const id of ['unverified', 'mismatch', 'sibling', 'ancestor', 'no-domain']) {
      assert.deepEqual(state(id), ['Screener', 0, 0], id)
    }

    sqlite.prepare("INSERT INTO sender_rules(mailbox_domain,sender_address,folder,created_at,updated_at) VALUES ('verbatims.cc',?,'The Feed','now','now')").run(remote)
    await receive(mime('ruled', { authResult: auth.replace('dmarc=pass', 'dmarc=fail') }))
    assert.deepEqual(state('ruled'), ['The Feed', 0, 0])
    await receive(mime('verified'))
    assert.deepEqual(state('verified'), priority)

    // The participant follows up on their own incoming message, not our sent copy.
    const link = 'References: ' + parent + ' <verified@example.net>'
    await receive(mime('followup', { link }))
    await receive(mime('stranger', { link, from: 'someone@example.net' }))
    await receive(mime('unverified-followup', { link, authResult: '' }))
    assert.deepEqual(state('followup'), priority)
    assert.deepEqual(state('stranger'), ['Screener', 0, 0])
    assert.deepEqual(state('unverified-followup'), ['The Feed', 0, 0])
  })
}

test('the classification uses the state of the sent copy at insert time', async t => {
  const { sqlite, receive, state, env } = fixture(t)
  sqlite.exec("UPDATE messages SET is_set_aside=1 WHERE id='sent'")
  const put = env.MAIL_STORE.put.bind(env.MAIL_STORE)
  t.mock.method(env.MAIL_STORE, 'put', async (key: string, value: ArrayBuffer) => {
    sqlite.exec("UPDATE messages SET trashed_at='now' WHERE id='sent'")
    return put(key, value)
  })
  await receive(mime('late-trash'))
  assert.deepEqual(state('late-trash'), ['Screener', 0, 0])
})

test('explicit classification and blocking still take priority', async t => {
  const { sqlite, receive, folder } = fixture(t)
  sqlite.prepare("INSERT INTO sender_rules(mailbox_domain,sender_address,folder,created_at,updated_at) VALUES ('verbatims.cc',?,'The Feed','now','now')").run(remote)
  await receive(mime('ruled'))
  assert.equal(folder('ruled'), 'The Feed')
  sqlite.prepare("INSERT INTO blocked_senders(mailbox_domain,sender_address,created_at) VALUES ('verbatims.cc',?,'now')").run(remote)
  assert.equal(await receive(mime('blocked')), true)
  assert.equal(folder('blocked'), undefined)
})

test('full thread excludes screened replies and their links until explicitly classified', async t => {
  const { sqlite, receive, env } = fixture(t)
  const user = { id: crypto.randomUUID(), activeWorkspaceId: 'legacy-courrier-workspace' }
  sqlite.exec(`
    INSERT INTO users (id,email,created_at,updated_at) VALUES ('${user.id}','owner@example.test','now','now');
    INSERT INTO workspace_memberships (id,workspace_id,user_id,role,created_at)
      VALUES ('member','${user.activeWorkspaceId}','${user.id}','owner','now');
    INSERT INTO mailbox_access_grants (workspace_id,mailbox_id,user_id,created_at)
      SELECT workspace_id,id,'${user.id}','now' FROM mailboxes WHERE address='${local}';
  `)
  Object.assign(globalThis, {
    defineEventHandler: (handler: unknown) => handler,
    getQuery: (event: { query: unknown }) => event.query,
    getRouterParam: (event: { params: Record<string, string> }, key: string) => event.params[key],
    readBody: async (event: { body: unknown }) => event.body,
  })
  const messages = (await import('../server/api/messages.get.ts')).default
  const classify = (await import('../server/api/messages/[id]/folder.patch.ts')).default
  const context = { accountUser: user, cloudflare: { env } }
  const list = (query = {}) => messages({ context, query } as never)
  const read = (threadId: string, fullThread = 'true') => list({ threadId, includeBody: 'true', fullThread })

  await receive(mime('good', { subject: 'Verified' }))
  await receive(mime('pending', { subject: 'Held', authResult: '' }))
  await receive(mime('hidden', { subject: 'Other mailbox', authResult: '' }), other)
  // An accepted reply to the held message must not bridge it to the original.
  await receive(mime('child', { subject: 'Separate', link: 'In-Reply-To: <pending@example.net>' }))
  sqlite.exec("UPDATE messages SET folder = 'Imbox' WHERE subject = 'Separate'")
  const index = await list()
  const original = index.find(item => item.id === 'sent')!
  const held = index.find(item => item.subject === 'Held')!
  assert.equal(held.folder, 'Screener')
  assert.equal(index.length, 4)
  assert.deepEqual(index.filter(item => item.conversationId === original.conversationId)
    .map(item => item.subject).sort(), ['Confirmation', 'Verified'])
  assert.deepEqual((await read(held.threadId)).map(item => item.subject), ['Held'])

  for (const status of ['cleared', 'blocked', 'pending']) {
    sqlite.prepare('UPDATE messages SET screener_state=? WHERE id=?').run(status, held.id)
    assert.deepEqual((await read(original.threadId)).map(item => item.subject).sort(), ['Confirmation', 'Verified'])
  }

  await classify({ context, params: { id: held.id }, body: { folder: 'Paper Trail' } } as never)
  assert.deepEqual((await read(original.threadId, 'false')).map(item => item.subject).sort(), ['Confirmation', 'Verified'])
  const full = await read(original.threadId, '1')
  assert.deepEqual(full.map(item => item.subject).sort(), ['Confirmation', 'Held', 'Separate', 'Verified'])
  assert.equal(full.find(item => item.id === held.id)?.body?.trim(), 'Bien reçu.')
  assert.equal(sqlite.prepare('SELECT count(*) AS n FROM sender_rules').get()?.n, 0)
})

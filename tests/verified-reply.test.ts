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
      VALUES ('sent','${parent}','${local}','${remote}','${local}','Confirmation','now',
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
  return { sqlite, receive, rows, folder, env }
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
    ['minimal', 'Authentication-Results: mx.cloudflare.net; spf=pass; dkim=pass; dmarc=pass'],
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

test('the classification uses the state of the sent copy at insert time', async t => {
  const { sqlite, receive, folder, env } = fixture(t)
  const put = env.MAIL_STORE.put.bind(env.MAIL_STORE)
  t.mock.method(env.MAIL_STORE, 'put', async (key: string, value: ArrayBuffer) => {
    sqlite.exec("UPDATE messages SET trashed_at='now' WHERE id='sent'")
    return put(key, value)
  })
  await receive(mime('late-trash'))
  assert.equal(folder('late-trash'), 'Screener')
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

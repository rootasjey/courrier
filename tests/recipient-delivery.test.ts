import assert from 'node:assert/strict'
import { test } from 'node:test'
import { handleIncomingEmail } from '../server/utils/email-handler.ts'
import { ConcurrentD1, MemoryR2, makeBindings, makeMessage, rawEmail, storeVerifiedReply } from './fixtures/inbound-deliveries.ts'
import { getThreadGrouping, threadDeliveryColumns, type ThreadableMessage } from '../server/utils/threading.ts'
import { storeIncomingEmail } from '../server/utils/mail-store.ts'
import { createHash } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { readFileSync, readdirSync } from 'node:fs'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createMailboxExportManifest, type MailboxExportMessage, type MailboxExportAttachment } from '../server/utils/mailbox-export.ts'
import { createZipStream } from '../server/utils/zip-stream.ts'
import { inspectArchive, buildRestoreSql } from '../scripts/restore-mailbox.mjs'

for (const [label, address] of [
  ['même domaine', 'info@verbatims.cc'],
  ['autre espace', 'hello@second.example'],
] as const) {
  test(`deux boîtes, même MIME et même Message-ID : livraisons concurrentes distinctes (${label})`, async () => {
    const db = new ConcurrentD1()
    const r2 = new MemoryR2()
    const env = makeBindings(db, r2)
    const copies: string[] = []
    const receive = (to: string, body = 'Même pièce jointe') => {
      const msg = makeMessage(rawEmail(body), async () => { copies.push(to) })
      return handleIncomingEmail({ ...msg, to }, env)
    }
    const original = 'courrier-test@verbatims.cc'

    try {
      await Promise.all([receive(original), receive(address)])
      assert.deepEqual(db.counts(), { messages: 2, attachments: 2 })
      const rows = db.deliveries()
      assert.equal(new Set(rows.map(row => row.id)).size, 2)
      assert.equal(new Set(rows.map(row => row.raw_object_key)).size, 2)
      for (const { id, raw_object_key } of rows) {
        assert.ok(r2.objects.has(raw_object_key))
        assert.ok(r2.objects.has(`messages/${id}/attachments/0`))
      }
      await Promise.all([receive(original), receive(address.toUpperCase(), 'Autre MIME, même identifiant')])
      assert.deepEqual(db.counts(), { messages: 2, attachments: 2 })
      assert.equal(r2.objects.size, 4)
      assert.deepEqual(copies.sort(), label === 'même domaine' ? [original, address].sort() : [original])
    } finally {
      db.close()
    }
  })
}

test('sans en-tête Message-ID, le même original reste indépendant par destinataire', async () => {
  const db = new ConcurrentD1(true, false)
  const r2 = new MemoryR2()
  const env = makeBindings(db, r2)
  const source = rawEmail('Sans ID').replace(/^Message-ID: .*\r\n/m, '')
  try {
    for (const to of ['hello@second.example', 'info@verbatims.cc', 'HELLO@SECOND.EXAMPLE']) {
      const msg = makeMessage(source, async () => undefined)
      await handleIncomingEmail({ ...msg, to }, env)
    }
    assert.deepEqual(db.counts(), { messages: 2, attachments: 2 })
    assert.equal(r2.objects.size, 4)
  } finally {
    db.close()
  }
})

const first = 'courrier-test@verbatims.cc'
const second = 'info@verbatims.cc'
const rfcId = '<same-message@example.net>'

function receive(db: ConcurrentD1, r2: MemoryR2, to: string, raw: string) {
  return storeIncomingEmail(
    new TextEncoder().encode(raw).buffer,
    { from: 'jules@example.net', to },
    makeBindings(db, r2),
  )
}

test('la migration conserve les anciennes lignes, leur index de recherche et les pièces jointes', async () => {
  const sqlite = new DatabaseSync(':memory:')
  try {
    applyMigrations(sqlite, false)
    sqlite.prepare(`
      INSERT INTO messages (id, message_id, envelope_from, envelope_to, subject, received_at, raw_object_key)
      VALUES ('old', ?, 'sender@example.net', ?, 'historique', datetime('now'), 'old.eml')
    `).run(rfcId, first)
    sqlite.exec("INSERT INTO attachments (id, message_id, filename, mime_type, size_bytes, object_key) VALUES ('old-0','old','test','text/plain',1,'old-0.txt')")
    sqlite.prepare(`
      INSERT INTO messages (id, message_id, envelope_from, envelope_to, received_at, raw_object_key,
        mailbox_domain, is_outgoing, in_reply_to)
      VALUES ('sent', '<sent@example.org>', ?, 'sender@example.net', datetime('now'), 'sent.eml',
        'verbatims.cc', 1, ?)
    `).run(second, rfcId)
    sqlite.exec("UPDATE messages SET mailbox_domain = 'verbatims.cc' WHERE id = 'old'")
    const before = sqlite.prepare("SELECT rowid, * FROM messages WHERE id = 'old'").get()
    sqlite.exec(migration)
    const after = sqlite.prepare("SELECT rowid, * FROM messages WHERE id = 'old'").get()
    assert.deepEqual({ ...after }, { ...before, rfc_message_id: null, reply_source_id: null })
    const sent = sqlite.prepare("SELECT reply_source_id FROM messages WHERE id = 'sent'")
    assert.equal(sent.get()?.reply_source_id, 'old')
    assert.equal(sqlite.prepare("SELECT count(*) AS n FROM messages_search WHERE messages_search MATCH 'historique'").get()?.n, 1)
    assert.equal(sqlite.prepare("SELECT message_id FROM attachments WHERE id='old-0'").get()?.message_id, 'old')
    assert.deepEqual(sqlite.prepare('PRAGMA foreign_key_check').all(), [])

    const insert = sqlite.prepare(`
      INSERT INTO messages (id, message_id, rfc_message_id, envelope_from, envelope_to, received_at, raw_object_key)
      VALUES (?, ?, ?, 'sender@example.net', ?, datetime('now'), 'second.eml')
    `)
    assert.throws(() => insert.run('new', 'new', rfcId, first.toUpperCase()), /UNIQUE/)
    assert.equal(insert.run('new', 'new', rfcId, second).changes, 1)
    sqlite.exec("DELETE FROM messages WHERE id = 'old'")
    assert.equal(sent.get()?.reply_source_id, null)
    assert.equal(sqlite.prepare("SELECT count(*) AS n FROM messages WHERE id = 'new'").get()?.n, 1)
  } finally {
    sqlite.close()
  }
})

test('une nouvelle livraison ne remplace ni la copie historique ni ses objets', async () => {
  const db = new ConcurrentD1(true, false)
  const r2 = new MemoryR2()
  const raw = rawEmail('Conserver la copie')
  const old = createHash('sha256').update(raw).digest('hex')
  const key = `messages/${old}/original.eml`

  try {
    db.sqlite.prepare(`
      INSERT INTO messages (id, message_id, envelope_from, envelope_to, received_at, raw_object_key, mailbox_domain, folder)
      VALUES (?, ?, 'sender@example.net', ?, datetime('now'), ?, 'verbatims.cc', 'Imbox')
    `).run(old, rfcId, first, key)
    await r2.put(key, raw)
    const original = r2.objects.get(key)
    const retry = await receive(db, r2, first.toUpperCase(), raw)
    assert.deepEqual(retry, { id: old, duplicate: true })
    const other = await receive(db, r2, second, raw)
    assert.notEqual(other.id, old)
    assert.equal(other.duplicate, false)
    assert.equal(r2.objects.get(key), original)
    assert.ok(r2.objects.has(`messages/${other.id}/original.eml`))
    assert.equal(db.counts().messages, 2)
  } finally {
    db.close()
  }
})

test('les réponses et les changements de statut suivent uniquement leur boîte', async () => {
  const db = new ConcurrentD1(true, false)
  const r2 = new MemoryR2()
  const raw = rawEmail('Deux fils').replace('Subject:', 'References: <absent@example.org>\r\nSubject:')
  const reply = rawEmail('Réponse').replace('Message-ID: ' + rfcId, 'Message-ID: <next@example.org>\r\nIn-Reply-To: ' + rfcId)
  try {
    const a = await receive(db, r2, first, raw)
    const b = await receive(db, r2, second, raw)
    db.sqlite.exec("UPDATE messages SET folder = 'Imbox'")
    db.sqlite.prepare("UPDATE messages SET is_set_aside=1 WHERE id=?").run(a.id)
    const aReply = await storeVerifiedReply(reply, first, makeBindings(db, r2))
    const bReply = await storeVerifiedReply(reply, second, makeBindings(db, r2))
    assert.equal(db.sqlite.prepare("SELECT is_set_aside FROM messages WHERE id=?").get(aReply.id)?.is_set_aside, 1)
    assert.equal(db.sqlite.prepare("SELECT is_set_aside FROM messages WHERE id=?").get(bReply.id)?.is_set_aside, 0)
    db.sqlite.exec("UPDATE messages SET folder = 'Imbox'")
    const rows = db.sqlite.prepare(`
      SELECT id, ${threadDeliveryColumns}, mailbox_domain, folder, in_reply_to, references_header
      FROM messages ORDER BY rowid DESC
    `).all() as ThreadableMessage[]
    const { threadIds } = getThreadGrouping(rows)
    assert.notEqual(threadIds.get(a.id), threadIds.get(b.id))
    assert.equal(threadIds.get(a.id), threadIds.get(aReply.id))
    assert.equal(threadIds.get(b.id), threadIds.get(bReply.id))
    const outgoing = {
      ...rows[0]!, id: 'out', message_id: '<out@example.org>', rfc_message_id: null,
      in_reply_to: rfcId, thread_mailbox: first, is_outgoing: 1, reply_source_id: a.id,
    }
    const sent = getThreadGrouping([outgoing, ...rows]).threadIds
    assert.equal(sent.get(a.id), sent.get('out'))
    assert.notEqual(sent.get(b.id), sent.get('out'))
  } finally {
    db.close()
  }
})

const migrations = new URL('../migrations/', import.meta.url)
const migration = readFileSync(new URL('0043_mailbox_deliveries.sql', migrations), 'utf8')

function applyMigrations(sqlite: DatabaseSync, current = true) {
  for (const file of readdirSync(migrations).filter(file => file.endsWith('.sql')).sort()) {
    if (!current && file.startsWith('0043_')) break
    sqlite.exec(readFileSync(new URL(file, migrations), 'utf8'))
  }
}

test('export et restauration locale de deux copies du même original et de leurs pièces jointes', async () => {
  const db = new ConcurrentD1(true, false)
  const r2 = new MemoryR2()
  const restored = new DatabaseSync(':memory:')
  const temp = await mkdtemp(join(tmpdir(), 'courrier-recipient-'))
  const path = join(temp, 'archive.zip')

  try {
    const raw = rawEmail('Résistant à la restauration')
    const a = await receive(db, r2, first, raw)
    const b = await receive(db, r2, second, raw)
    const messages = db.sqlite.prepare(`
      SELECT *, 1 AS is_read, 'cleared' AS screener_state FROM messages
    `).all() as MailboxExportMessage[]
    const attachments = db.sqlite.prepare('SELECT * FROM attachments').all() as MailboxExportAttachment[]
    const manifest = createMailboxExportManifest({
      messages, attachments, senderRules: [], blockedSenders: [], senderRuleChanges: [],
      senderRuleChangeMessages: [], senderRuleChangeMerges: [], drafts: [], threadMerges: [], threadMergeMembers: [],
    })
    async function writeZip() {
      async function* entries() {
        yield { name: 'README.txt', body: new Uint8Array([0x41]) }
        yield { name: 'manifest.json', body: new TextEncoder().encode(JSON.stringify(manifest)) }
        for (const m of messages) {
          yield { name: `messages/${m.id}.eml`, body: r2.objects.get(String(m.raw_object_key))! }
        }
      }
      await writeFile(path, new Uint8Array(await new Response(createZipStream(entries(), new Date())).arrayBuffer()))
    }
    await writeZip()
    const inspected = await inspectArchive(path)
    try {
      applyMigrations(restored)
      restored.exec(buildRestoreSql(inspected.manifest, inspected.parsedMessages))
      assert.deepEqual(restored.prepare('PRAGMA foreign_key_check').all(), [])
      assert.deepEqual(restored.prepare('SELECT id FROM messages WHERE rfc_message_id=? ORDER BY id').all(rfcId)
        .map(row => row.id), [a.id, b.id].sort())
      assert.equal(restored.prepare('SELECT COUNT(DISTINCT object_key) AS n FROM attachments').get()?.n, 2)
      assert.equal(inspected.summary.messages, 2)
      assert.equal(inspected.summary.attachments, 2)
    } finally {
      await rm(inspected.temporaryDirectory, { recursive: true, force: true })
    }

    Object.assign(manifest.messages[1]!, { envelope_to: 'unrelated@verbatims.cc' })
    await writeZip()
    await assert.rejects(inspectArchive(path), /Empreinte SHA-256 incorrecte/)
    Object.assign(manifest.messages[1]!, { envelope_to: first.toUpperCase() })
    await writeZip()
    await assert.rejects(inspectArchive(path), /Livraison en double/)
  } finally {
    restored.close()
    db.close()
    await rm(temp, { recursive: true, force: true })
  }
})

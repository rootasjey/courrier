import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { handleIncomingEmail } from '../server/utils/email-handler.ts'
import type { MailStorageBindings } from '../server/utils/mail-store.ts'

type BoundStatement = {
  sql: string
  values: unknown[]
  first<T>(): Promise<T | null>
}

class ConcurrentD1 {
  private readonly sqlite = new DatabaseSync(':memory:')
  private readonly reportsChanges: boolean
  private readonly waitForConcurrentSelects: boolean

  constructor(reportsChanges = true, waitForConcurrentSelects = true) {
    this.reportsChanges = reportsChanges
    this.waitForConcurrentSelects = waitForConcurrentSelects
    this.sqlite.exec(`
      PRAGMA foreign_keys = ON;
      CREATE TABLE workspaces (
        id TEXT PRIMARY KEY,
        status TEXT NOT NULL
      );
      CREATE TABLE workspace_domains (
        id TEXT PRIMARY KEY,
        workspace_id TEXT NOT NULL,
        domain TEXT NOT NULL,
        verification_status TEXT NOT NULL
      );
      CREATE TABLE mailboxes (
        id TEXT PRIMARY KEY,
        workspace_id TEXT NOT NULL,
        domain_id TEXT NOT NULL,
        address TEXT NOT NULL,
        status TEXT NOT NULL
      );
      INSERT INTO workspaces VALUES ('legacy-courrier-workspace', 'active');
      INSERT INTO workspace_domains VALUES ('domain-test', 'legacy-courrier-workspace', 'verbatims.cc', 'verified');
      INSERT INTO mailboxes VALUES ('mailbox-test', 'legacy-courrier-workspace', 'domain-test', 'courrier-test@verbatims.cc', 'active');
      INSERT INTO workspaces VALUES ('workspace-second', 'active');
      INSERT INTO workspace_domains VALUES ('domain-second', 'workspace-second', 'second.example', 'verified');
      INSERT INTO mailboxes VALUES ('mailbox-second', 'workspace-second', 'domain-second', 'hello@second.example', 'active');
      ALTER TABLE mailboxes ADD COLUMN archived_at TEXT;
      ALTER TABLE mailboxes ADD COLUMN deletion_started_at TEXT;
      CREATE TABLE messages (
        id TEXT PRIMARY KEY,
        message_id TEXT NOT NULL UNIQUE,
        is_outgoing INTEGER NOT NULL DEFAULT 0,
        envelope_from TEXT NOT NULL,
        envelope_to TEXT NOT NULL,
        sender_name TEXT NOT NULL DEFAULT '',
        sender_address TEXT NOT NULL DEFAULT '',
        subject TEXT NOT NULL DEFAULT '(sans objet)',
        sent_at TEXT,
        received_at TEXT NOT NULL,
        in_reply_to TEXT,
        references_header TEXT,
        text_body TEXT NOT NULL DEFAULT '',
        raw_object_key TEXT NOT NULL,
        mailbox_domain TEXT NOT NULL,
        folder TEXT NOT NULL,
        is_set_aside INTEGER NOT NULL DEFAULT 0,
        is_reply_later INTEGER NOT NULL DEFAULT 0,
        trashed_at TEXT
      );
      CREATE TABLE sender_rules (
        mailbox_domain TEXT NOT NULL,
        sender_address TEXT NOT NULL,
        folder TEXT NOT NULL,
        PRIMARY KEY (mailbox_domain, sender_address)
      );
      CREATE TABLE attachments (
        id TEXT PRIMARY KEY,
        message_id TEXT NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
        filename TEXT NOT NULL,
        mime_type TEXT NOT NULL,
        size_bytes INTEGER NOT NULL,
        object_key TEXT NOT NULL UNIQUE,
        content_id TEXT,
        disposition TEXT,
        search_text TEXT NOT NULL DEFAULT '',
        search_status TEXT NOT NULL DEFAULT 'pending'
      );
      CREATE TABLE legacy_forward_deliveries (
        message_id TEXT PRIMARY KEY NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
        destination TEXT NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('processing', 'forwarded', 'failed')),
        attempt_count INTEGER NOT NULL DEFAULT 1,
        claimed_at TEXT,
        forwarded_at TEXT,
        last_error TEXT,
        delivery_method TEXT NOT NULL DEFAULT 'email_forward',
        claim_token TEXT,
        created_at TEXT NOT NULL
      );
    `)
  }
  private initialSelects = 0
  private releaseInitialSelects!: () => void
  private readonly initialSelectBarrier = new Promise<void>((resolve) => {
    this.releaseInitialSelects = resolve
  })

  prepare(sql: string) {
    const statement = {
      sql,
      values: [] as unknown[],
      bind(...values: unknown[]) {
        statement.values = values
        return statement
      },
      async first<T>() {
        if (sql.includes('SELECT id FROM messages WHERE message_id = ?')) {
          thisD1.initialSelects += 1
          if (thisD1.waitForConcurrentSelects && thisD1.initialSelects <= 2) {
            if (thisD1.initialSelects === 2) thisD1.releaseInitialSelects()
            await thisD1.initialSelectBarrier
          }
        }
        return thisD1.sqlite.prepare(sql).get(...statement.values as never[]) as T | undefined ?? null
      },
      async run() {
        const result = thisD1.sqlite.prepare(sql).run(...statement.values as never[])
        return { success: true, meta: { changes: Number(result.changes) } }
      },
    }
    const thisD1 = this
    return statement as unknown as D1PreparedStatement
  }

  async batch(statements: D1PreparedStatement[]) {
    this.sqlite.exec('BEGIN IMMEDIATE')
    try {
      const results = statements.map((statement) => {
        const bound = statement as unknown as BoundStatement
        const result = this.sqlite.prepare(bound.sql).run(...bound.values as never[])
        return {
          success: true,
          meta: this.reportsChanges ? { changes: Number(result.changes) } : {},
        }
      })
      this.sqlite.exec('COMMIT')
      return results as D1Result[]
    } catch (error) {
      this.sqlite.exec('ROLLBACK')
      throw error
    }
  }

  counts() {
    return {
      messages: Number(this.sqlite.prepare('SELECT COUNT(*) AS count FROM messages').get()?.count),
      attachments: Number(this.sqlite.prepare('SELECT COUNT(*) AS count FROM attachments').get()?.count),
    }
  }

  close() {
    this.sqlite.close()
  }
}

class MemoryR2 {
  readonly objects = new Map<string, Uint8Array>()

  async put(key: string, value: ArrayBuffer | ArrayBufferView | string) {
    const bytes = typeof value === 'string'
      ? new TextEncoder().encode(value)
      : value instanceof ArrayBuffer
        ? new Uint8Array(value)
        : new Uint8Array(value.buffer, value.byteOffset, value.byteLength)
    this.objects.set(key, bytes)
  }

  async delete(key: string) {
    this.objects.delete(key)
  }
}

function rawEmail(body: string) {
  return [
    'From: Jules Exemple <jules@example.net>',
    'To: courrier-test@verbatims.cc',
    'Message-ID: <same-message@example.net>',
    'Subject: Test de doublon concurrent',
    'MIME-Version: 1.0',
    'Content-Type: multipart/mixed; boundary="courrier-boundary"',
    '',
    '--courrier-boundary',
    'Content-Type: text/plain; charset=utf-8',
    '',
    body,
    '--courrier-boundary',
    'Content-Type: text/plain; name="note.txt"',
    'Content-Disposition: attachment; filename="note.txt"',
    'Content-Transfer-Encoding: base64',
    '',
    'YXR0YWNobWVudCBjb250ZW50',
    '--courrier-boundary--',
    '',
  ].join('\r\n')
}

function makeMessage(source: string, forward: (destination: string) => Promise<unknown>) {
  return {
    from: 'jules@example.net',
    to: 'courrier-test@verbatims.cc',
    raw: new Response(source).body!,
    forward,
  }
}

function makeBindings(db: ConcurrentD1, r2: MemoryR2): MailStorageBindings {
  return {
    DB: db as unknown as D1Database,
    MAIL_STORE: r2 as unknown as R2Bucket,
    COURRIER_LEGACY_FORWARD_TO: 'hey-test@example.org',
  }
}

test('deux livraisons simultanées identiques ne stockent et ne relaient qu’une fois', async () => {
  const db = new ConcurrentD1()
  const r2 = new MemoryR2()
  const forwardedTo: string[] = []
  const bindings = makeBindings(db, r2)
  const source = rawEmail('Même contenu reçu en double.')

  try {
    await Promise.all([
      handleIncomingEmail(makeMessage(source, async destination => { forwardedTo.push(destination) }), bindings),
      handleIncomingEmail(makeMessage(source, async destination => { forwardedTo.push(destination) }), bindings),
    ])

    assert.deepEqual(db.counts(), { messages: 1, attachments: 1 })
    assert.equal(r2.objects.size, 2)
    assert.deepEqual(forwardedTo, ['hey-test@example.org'])
  } finally {
    db.close()
  }
})

test('une insertion est relayée même si D1 omet la métadonnée changes du batch', async () => {
  const db = new ConcurrentD1(false, false)
  const r2 = new MemoryR2()
  const forwardedTo: string[] = []
  const bindings = makeBindings(db, r2)

  try {
    await handleIncomingEmail(
      makeMessage(rawEmail('Relais avec métadonnée D1 absente.'), async destination => { forwardedTo.push(destination) }),
      bindings,
    )

    assert.deepEqual(db.counts(), { messages: 1, attachments: 1 })
    assert.deepEqual(forwardedTo, ['hey-test@example.org'])
  } finally {
    db.close()
  }
})

test('deux livraisons simultanées avec le même Message-ID nettoient les objets du perdant', async () => {
  const db = new ConcurrentD1()
  const r2 = new MemoryR2()
  const forwardedTo: string[] = []
  const bindings = makeBindings(db, r2)

  try {
    await Promise.all([
      handleIncomingEmail(makeMessage(rawEmail('Version A.'), async destination => { forwardedTo.push(destination) }), bindings),
      handleIncomingEmail(makeMessage(rawEmail('Version B.'), async destination => { forwardedTo.push(destination) }), bindings),
    ])

    assert.deepEqual(db.counts(), { messages: 1, attachments: 1 })
    assert.equal(r2.objects.size, 2)
    assert.deepEqual(forwardedTo, ['hey-test@example.org'])
  } finally {
    db.close()
  }
})

test('une autre boîte reçoit le message dans Courrier sans copie ni ligne de reprise historique', async () => {
  const db = new ConcurrentD1(true, false)
  const r2 = new MemoryR2()
  const forwarded: string[] = []
  const env = makeBindings(db, r2)

  try {
    // The MIME To header belongs to the old workspace. Only the envelope matters.
    const msg = makeMessage(rawEmail('Second espace'), async address => { forwarded.push(address) })
    await handleIncomingEmail({ ...msg, to: 'hello@second.example' }, env)

    assert.deepEqual(db.counts(), { messages: 1, attachments: 1 })
    assert.deepEqual(forwarded, [])
    const claims = await env.DB.prepare('SELECT count(*) AS n FROM legacy_forward_deliveries').bind().first<{ n: number }>()
    assert.equal(claims?.n, 0)
  } finally {
    db.close()
  }
})

test('le relais de secours ne reçoit rien pour un autre espace, même si R2 échoue', async () => {
  const db = new ConcurrentD1(true, false)
  const env = makeBindings(db, new MemoryR2())
  const forwarded: string[] = []
  env.MAIL_STORE.put = async () => { throw new Error('R2 unavailable') }

  try {
    const msg = makeMessage(rawEmail('Seconde boîte'), async address => { forwarded.push(address) })
    await assert.rejects(handleIncomingEmail({ ...msg, to: 'hello@second.example' }, env), /R2 unavailable/)
    assert.equal(forwarded.length, 0)
  } finally {
    db.close()
  }
})

test('sans autorisation vérifiable, pas de copie de secours pour une boîte historique', async () => {
  const db = new ConcurrentD1(true, false)
  const env = makeBindings(db, new MemoryR2())
  const forwarded: string[] = []
  const deliver = () => handleIncomingEmail(
    makeMessage(rawEmail('Contrôle'), async address => { forwarded.push(address) }),
    env,
  )

  try {
    Reflect.deleteProperty(env, 'MAIL_STORE')
    await deliver()
    assert.deepEqual(forwarded, ['hey-test@example.org'])

    await env.DB.prepare("UPDATE mailboxes SET archived_at = '2026-01-01'").bind().run()
    await assert.rejects(deliver(), /unavailable/)
    await env.DB.prepare("UPDATE mailboxes SET archived_at = NULL, status = 'suspended'").bind().run()
    await assert.rejects(deliver(), /unavailable/)
    await env.DB.prepare("UPDATE mailboxes SET status = 'active'").bind().run()
    await env.DB.prepare("UPDATE workspace_domains SET verification_status = 'suspended'").bind().run()
    await assert.rejects(deliver(), /unavailable/)
    await env.DB.prepare("UPDATE workspace_domains SET verification_status = 'verified'").bind().run()
    await env.DB.prepare("UPDATE workspaces SET status = 'suspended'").bind().run()
    await assert.rejects(deliver(), /unavailable/)
    Reflect.deleteProperty(env, 'DB')
    await assert.rejects(deliver(), /unavailable/)
    assert.equal(forwarded.length, 1)
  } finally {
    db.close()
  }
})

test('une suspension pendant le stockage empêche le transfert, y compris en mode dégradé', async () => {
  for (const storageFails of [false, true]) {
    const db = new ConcurrentD1(true, false)
    const env = makeBindings(db, new MemoryR2())
    const forwarded: string[] = []
    const msg = makeMessage(rawEmail('Suspension'), async address => { forwarded.push(address) })

    try {
      const delivery = handleIncomingEmail(msg, env, async () => {
        await env.DB.prepare("UPDATE workspaces SET status = 'suspended'").bind().run()
        if (storageFails) throw new Error('R2 unavailable')
        return { id: 'stored-before-suspension', duplicate: false }
      })

      if (storageFails) await assert.rejects(delivery, /R2 unavailable/)
      else await delivery
      assert.equal(forwarded.length, 0)
    } finally {
      db.close()
    }
  }
})

test('le transfert historique reste désactivé si la vérification D1 échoue', async () => {
  const db = new ConcurrentD1(true, false)
  const env = makeBindings(db, new MemoryR2())
  const forwarded: string[] = []
  db.close()

  const msg = makeMessage(rawEmail('Panne'), async address => { forwarded.push(address) })
  await handleIncomingEmail(msg, env, async (_raw, _envelope, _env, _parsed, destination) => {
    assert.equal(destination, undefined)
    return { id: 'storage-recovered', duplicate: false }
  })
  assert.equal(forwarded.length, 0)
})

test('un message stocké sans ligne de transfert ne part jamais hors suivi', async () => {
  const db = new ConcurrentD1(true, false)
  const env = makeBindings(db, new MemoryR2())
  const sent: string[] = []
  try {
    // Simulate a skipped conditional insert with the mailbox active again after the batch.
    await env.DB.prepare(`
      CREATE TRIGGER skip_claim BEFORE INSERT ON legacy_forward_deliveries
      BEGIN SELECT RAISE(IGNORE); END
    `).bind().run()
    const msg = makeMessage(rawEmail('Sans suivi'), async address => { sent.push(address) })
    await handleIncomingEmail(msg, env)
    assert.equal(db.counts().messages, 1)
    assert.deepEqual(sent, [])
  } finally {
    db.close()
  }
})

test('la panne de D1 après stockage ne remet pas en cause la réception', async () => {
  const db = new ConcurrentD1(true, false)
  const env = makeBindings(db, new MemoryR2())
  const sent: string[] = []
  const msg = makeMessage(rawEmail('Stockage confirmé'), async address => { sent.push(address) })

  await handleIncomingEmail(msg, env, async () => {
    db.close()
    return { id: 'stored', duplicate: false, forwardingAttempt: 'claimed', forwardingClaimToken: 'test-claim' }
  })
  assert.deepEqual(sent, [])
})

test('sans métadonnées D1, une panne transitoire du suivi ne déclenche jamais le secours', async () => {
  const db = new ConcurrentD1(false, false)
  const env = makeBindings(db, new MemoryR2())
  const sent: string[] = []
  const prepare = db.prepare.bind(db)
  let fault = 'SELECT 1 AS claimed'
  db.prepare = (sql: string) => {
    if (fault && sql.includes(fault)) {
      fault = ''
      throw new Error('D1 indisponible uniquement pour le suivi')
    }
    return prepare(sql)
  }
  const receive = () => handleIncomingEmail(
    makeMessage(rawEmail('Sans métadonnées'), async address => { sent.push(address) }),
    env,
  )

  try {
    await receive()
    assert.equal(fault, '')
    assert.deepEqual(sent, [])
    fault = 'UPDATE legacy_forward_deliveries'
    await receive()
    assert.equal(fault, '')
    assert.equal(db.counts().messages, 1)
    assert.deepEqual(sent, [])
  } finally {
    db.close()
  }
})

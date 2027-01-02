import { readFileSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { parseIncomingEmail, storeIncomingEmail, type MailStorageBindings } from '../../server/utils/mail-store.ts'
import { verifiedReplyParent } from '../../server/utils/verified-reply.ts'

// Model the MX-to-storage handoff for the existing example.net fixtures.
export async function storeVerifiedReply(raw: string, to: string, env: MailStorageBindings) {
  const auth = 'Authentication-Results: mx.cloudflare.net; dmarc=pass header.from=example.net'
  const bytes = new TextEncoder().encode(auth + '\r\n' + raw).buffer
  const parsed = await parseIncomingEmail(bytes)
  const parent = verifiedReplyParent(parsed)
  if (!parent || !parsed.from?.address) throw new Error('Expected an authenticated example.net reply')

  return storeIncomingEmail(bytes, { from: parsed.from.address, to, verifiedReplyParent: parent }, env, parsed)
}

type BoundStatement = {
  sql: string
  values: unknown[]
  first<T>(): Promise<T | null>
}

export class ConcurrentD1 {
  readonly sqlite: DatabaseSync
  private readonly reportsChanges: boolean
  private readonly waitForConcurrentSelects: boolean

  constructor(reportsChanges = true, waitForConcurrentSelects = true, database?: DatabaseSync) {
    this.reportsChanges = reportsChanges
    this.waitForConcurrentSelects = waitForConcurrentSelects
    this.sqlite = database ?? new DatabaseSync(':memory:')
    if (database) return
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
      INSERT INTO mailboxes VALUES ('second-in-domain', 'legacy-courrier-workspace', 'domain-test', 'info@verbatims.cc', 'active');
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
    this.sqlite.exec(readFileSync(new URL('../../migrations/0043_mailbox_deliveries.sql', import.meta.url), 'utf8'))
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
        if (sql.includes('coalesce(rfc_message_id, message_id) = ?')) {
          thisD1.initialSelects += 1
          if (thisD1.waitForConcurrentSelects && thisD1.initialSelects <= 2) {
            if (thisD1.initialSelects === 2) thisD1.releaseInitialSelects()
            await thisD1.initialSelectBarrier
          }
        }
        return thisD1.sqlite.prepare(sql).get(...statement.values as never[]) as T | undefined ?? null
      },
      async all<T>() {
        const results = thisD1.sqlite.prepare(sql).all(...statement.values as never[]) as T[]
        return { success: true, results, meta: { changes: 0 } }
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

  deliveries() {
    return this.sqlite.prepare(`
      SELECT id, envelope_to, raw_object_key FROM messages ORDER BY envelope_to
    `).all() as { id: string, envelope_to: string, raw_object_key: string }[]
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

export class MemoryR2 {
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

export function rawEmail(body: string) {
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

export function makeMessage(source: string, forward: (destination: string) => Promise<unknown>) {
  return {
    from: 'jules@example.net',
    to: 'courrier-test@verbatims.cc',
    raw: new Response(source).body!,
    forward,
  }
}

export function makeBindings(db: ConcurrentD1, r2: MemoryR2): MailStorageBindings {
  return {
    DB: db as unknown as D1Database,
    MAIL_STORE: r2 as unknown as R2Bucket,
    COURRIER_LEGACY_FORWARD_TO: 'hey-test@example.org',
  }
}

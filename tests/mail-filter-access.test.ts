import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { registerHooks } from 'node:module'
import { test } from 'node:test'
import type { LocationQuery } from 'vue-router'
import { buildInboxReturnQuery, buildThreadRouteQuery } from '../app/utils/mail-filter-routing.ts'

const authStub = new URL('./fixtures/accessible-mailbox-auth.mjs', import.meta.url).href

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === '../../utils/account-auth'
      && context.parentURL?.endsWith('/mailboxes/accessible.get.ts')) {
      return { url: authStub, shortCircuit: true }
    }
    return nextResolve(specifier)
  },
})

Object.assign(globalThis, {
  defineEventHandler: (handler: (event: unknown) => unknown) => handler,
  setResponseHeader: (event: { responseHeaders?: Record<string, string> }, name: string, value: string) => {
    event.responseHeaders ??= {}
    event.responseHeaders[name] = value
  },
  createError: (options: { statusCode: number, statusMessage: string }) => Object.assign(new Error(options.statusMessage), options),
})

const accessibleMailboxesHandler = (await import('../server/api/mailboxes/accessible.get.ts')).default

type MailboxOption = { address: string, domain: string }
type TestUser = { id: string, activeWorkspaceId: string }

function makeDatabase() {
  const sqlite = new DatabaseSync(':memory:')
  sqlite.exec(`
    CREATE TABLE workspaces (id TEXT PRIMARY KEY, status TEXT NOT NULL);
    CREATE TABLE workspace_domains (
      id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, domain TEXT NOT NULL, verification_status TEXT NOT NULL
    );
    CREATE TABLE mailboxes (
      id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, domain_id TEXT NOT NULL, address TEXT NOT NULL, status TEXT NOT NULL
    );
    CREATE TABLE mailbox_access_grants (
      mailbox_id TEXT NOT NULL, workspace_id TEXT NOT NULL, user_id TEXT NOT NULL, status TEXT NOT NULL
    );
    INSERT INTO workspaces VALUES ('workspace-a', 'active'), ('workspace-b', 'active'), ('workspace-inactive', 'inactive');
    INSERT INTO workspace_domains VALUES
      ('alpha', 'workspace-a', 'alpha.test', 'verified'),
      ('beta', 'workspace-a', 'beta.test', 'legacy_unverified'),
      ('pending', 'workspace-a', 'pending.test', 'pending'),
      ('foreign', 'workspace-b', 'foreign.test', 'verified'),
      ('inactive', 'workspace-inactive', 'inactive.test', 'verified');
    INSERT INTO mailboxes VALUES
      ('a1', 'workspace-a', 'alpha', 'first@alpha.test', 'active'),
      ('a2', 'workspace-a', 'alpha', 'second@alpha.test', 'active'),
      ('a-hidden', 'workspace-a', 'alpha', 'hidden@alpha.test', 'active'),
      ('b1', 'workspace-a', 'beta', 'team@beta.test', 'active'),
      ('pending1', 'workspace-a', 'pending', 'pending@pending.test', 'active'),
      ('archived1', 'workspace-a', 'alpha', 'archived@alpha.test', 'suspended'),
      ('foreign1', 'workspace-b', 'foreign', 'foreign@foreign.test', 'active'),
      ('inactive1', 'workspace-inactive', 'inactive', 'inactive@inactive.test', 'active');
    INSERT INTO mailbox_access_grants VALUES
      ('a1', 'workspace-a', 'user-one', 'active'),
      ('b1', 'workspace-a', 'user-one', 'active'),
      ('a2', 'workspace-a', 'user-two', 'active'),
      ('a-hidden', 'workspace-a', 'user-one', 'revoked'),
      ('pending1', 'workspace-a', 'user-one', 'active'),
      ('archived1', 'workspace-a', 'user-one', 'active'),
      ('foreign1', 'workspace-b', 'user-one', 'active'),
      ('inactive1', 'workspace-inactive', 'user-one', 'active');
  `)

  const db = {
    prepare(query: string) {
      let values: unknown[] = []
      return {
        bind(...bound: unknown[]) { values = bound; return this },
        async all<T>() { return { results: sqlite.prepare(query).all(...values as never[]) as T[] } },
      }
    },
  }
  return { sqlite, db }
}

async function getOptions(user: TestUser, db: ReturnType<typeof makeDatabase>['db']) {
  const event = {
    context: { user, cloudflare: { env: { DB: db } } },
    responseHeaders: {} as Record<string, string>,
  }
  const result = await accessibleMailboxesHandler(event as never) as { mailboxes: MailboxOption[] }
  return { result, event }
}

test('accessible filter options exclude ungranted, revoked, inactive and pending mailboxes for each user', async () => {
  const { sqlite, db } = makeDatabase()
  try {
    const firstUser = await getOptions({ id: 'user-one', activeWorkspaceId: 'workspace-a' }, db)
    const secondUser = await getOptions({ id: 'user-two', activeWorkspaceId: 'workspace-a' }, db)

    assert.deepEqual(firstUser.result.mailboxes.map(mailbox => ({ ...mailbox })), [
      { address: 'first@alpha.test', domain: 'alpha.test' },
      { address: 'team@beta.test', domain: 'beta.test' },
    ])
    assert.deepEqual(secondUser.result.mailboxes.map(mailbox => ({ ...mailbox })), [
      { address: 'second@alpha.test', domain: 'alpha.test' },
    ])
    assert.equal(firstUser.event.responseHeaders['Cache-Control'], 'private, no-store')
  } finally {
    sqlite.close()
  }
})

test('thread navigation preserves both inbox filters and removes only thread state on return', () => {
  const inboxQuery: LocationQuery = {
    mailboxScope: 'domain:alpha.test',
    recipient: 'first@alpha.test',
    q: 'invoice',
  }
  const threadQuery = buildThreadRouteQuery(inboxQuery, 'message-1')
  assert.equal(threadQuery.mailboxScope, 'domain:alpha.test')
  assert.equal(threadQuery.recipient, 'first@alpha.test')
  assert.equal(threadQuery.q, 'invoice')
  assert.equal(threadQuery.message, 'message-1')

  const stackQuery = buildThreadRouteQuery(inboxQuery, 'message-2', { returnToInbox: true })
  assert.equal(stackQuery.returnToInbox, '1')
  assert.deepEqual(buildInboxReturnQuery({ ...stackQuery, fullThread: '1', readTogether: ['message-2'] }), inboxQuery)
})

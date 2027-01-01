import assert from 'node:assert/strict'
import { readFileSync, readdirSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { test, type TestContext } from 'node:test'
import { createWorkspaceInvitation } from '../server/utils/workspace-invitations.ts'
import { ConcurrentD1 } from './fixtures/inbound-deliveries.ts'

type Notice = { from: { email: string, name: string }, to: string, subject: string, text: string, html: string }

const origin = 'https://courrier.example'
const recipient = 'invitee@example.test'
const owner = { id: 'owner', displayName: 'Owner', email: 'owner@example.test', sessionVersion: 1 }
const sender = { email: 'hello@courrier.day', name: 'Courrier' }

Object.assign(globalThis, {
  defineEventHandler: (fn: unknown) => fn,
  readBody: async () => ({ email: owner.email }),
  getRequestHeader: (_event: unknown, key: string) => key === 'origin' ? origin : '192.0.2.1',
  getRequestURL: () => new URL(origin),
  setResponseHeader: () => {},
  getCookie: (event: { locale: string }) => event.locale,
  createError: (options: { statusMessage: string }) => Object.assign(new Error(options.statusMessage), options),
})
const reset = (await import('../server/api/auth/password-reset.post.ts')).default

function fixture(t: TestContext) {
  const sqlite = new DatabaseSync(':memory:')
  t.after(() => sqlite.close())
  sqlite.exec('PRAGMA foreign_keys = ON')
  const migrations = new URL('../migrations/', import.meta.url)
  for (const file of readdirSync(migrations).filter(file => file.endsWith('.sql')).sort()) {
    sqlite.exec(readFileSync(new URL(file, migrations), 'utf8'))
  }
  sqlite.exec(`
    INSERT INTO users (id,email,created_at,updated_at) VALUES ('owner','owner@example.test','now','now');
    INSERT INTO password_credentials VALUES ('owner','unused','now','now');
    INSERT INTO workspaces (id,name,created_at,updated_at) VALUES ('ws','Studio & Co','now','now');
    INSERT INTO workspace_memberships (id,workspace_id,user_id,role,created_at) VALUES ('member','ws','owner','owner','now');
  `)

  const notices: Notice[] = []
  const pilot: unknown[] = []
  const env = {
    DB: new ConcurrentD1(true, false, sqlite),
    COURRIER_PUBLIC_ORIGIN: origin,
    ACCOUNT_EMAIL: { async send(mail: Notice) { notices.push(mail) } },
    EMAIL: { async send(mail: unknown) { pilot.push(mail) } },
  }
  t.after(() => assert.equal(pilot.length, 0, 'notifications must not use the pilot'))
  const event = { context: { cloudflare: { env } }, locale: 'fr' }
  const invite = (role: 'admin' | 'member' | 'viewer') =>
    createWorkspaceInvitation(event as never, owner, 'ws', recipient, role, { requireWorkspaceManager: true })

  return { event, env, invite, notices, sqlite }
}

for (const [role, description] of [
  ['admin', 'avec les droits d’administration'],
  ['member', 'comme membre'],
  ['viewer', 'en lecture seule'],
] as const) {
  test(`French ${role} invitations use the dedicated sender and describe the role in both formats`, async (t) => {
    const { invite, notices } = fixture(t)
    await invite(role)
    assert.equal(notices.length, 1)
    const [mail] = notices
    assert.deepEqual(mail.from, sender)
    assert.equal(mail.to, recipient)
    assert.equal(mail.subject, 'Invitation à rejoindre Studio & Co sur Courrier')
    assert.ok(mail.text.includes(`Rejoins l’espace « Studio & Co » sur Courrier ${description}.`))
    assert.ok(mail.html.includes(`Rejoins l’espace « Studio &amp; Co » sur Courrier ${description}.`))
    const link = mail.text.match(/https:\/\/courrier\.example\/invitation\/[\w-]{43}/u)?.[0]
    assert.ok(link && mail.html.includes(`href="${link}"`))
    for (const format of [mail.html, mail.text]) {
      assert.match(format, /ne donne pas automatiquement accès aux boîtes mail/u)
      assert.doesNotMatch(format, /verbatims\.cc|en tant que administrateur/u)
    }
  })
}

test('password resets use the same account sender and preserve both localized reset links', async (t) => {
  const { event, notices } = fixture(t)
  for (const locale of ['fr', 'en']) {
    event.locale = locale
    await reset(event as never)
    assert.equal(notices.length, 1)
    const mail = notices.pop()!
    assert.deepEqual(mail.from, sender)
    assert.equal(mail.to, owner.email)
    assert.equal(mail.subject, locale === 'fr' ? 'Réinitialise ton mot de passe Courrier' : 'Reset your Courrier password')
    const link = mail.text.match(/https:\/\/courrier\.example\/password-reset#[\w-]{43}/u)?.[0]
    assert.ok(link && mail.html.includes(`href="${link}"`))
  }
})

test('without ACCOUNT_EMAIL neither operation falls back to the pilot or creates a token', async (t) => {
  const { event, env, invite, sqlite } = fixture(t)
  Reflect.deleteProperty(env, 'ACCOUNT_EMAIL')
  await assert.rejects(invite('admin'), { statusCode: 503 })
  await assert.rejects(reset(event as never), { statusCode: 503 })
  assert.equal(sqlite.prepare('SELECT count(*) AS n FROM workspace_invitations').get()?.n, 0)
  assert.equal(sqlite.prepare('SELECT count(*) AS n FROM auth_password_reset_tokens').get()?.n, 0)
})

test('rejected account mail revokes the invitation and removes the reset token without retrying via EMAIL', async (t) => {
  const { event, env, invite, sqlite } = fixture(t)
  const errors = t.mock.method(console, 'error', () => {})
  let attempts = 0
  env.ACCOUNT_EMAIL.send = async () => {
    attempts++
    throw new Error('Rejected by the simulated provider')
  }

  await assert.rejects(invite('admin'), { statusCode: 502 })
  assert.ok(sqlite.prepare('SELECT revoked_at FROM workspace_invitations WHERE email = ?').get(recipient)?.revoked_at)
  const response = await reset(event as never)
  assert.match(response.message, /Si un compte actif/u)
  assert.equal(sqlite.prepare('SELECT count(*) AS n FROM auth_password_reset_tokens').get()?.n, 0)
  assert.equal(attempts, 2)
  assert.equal(errors.mock.callCount(), 2)
})

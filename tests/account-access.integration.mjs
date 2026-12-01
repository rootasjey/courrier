import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { Hash } from '@adonisjs/hash'
import { Scrypt } from '@adonisjs/hash/drivers/scrypt'
import { protectedApiRoutes } from '../scripts/lib/protected-api-routes.mjs'
import { runAuthenticationChecks } from './account-access/authentication.mjs'
import { runMailboxScopeChecks } from './account-access/mailbox-scope.mjs'
import { runAdministrationChecks } from './account-access/administration.mjs'
import { runMfaChecks } from './account-access/mfa.mjs'
import { runInvitationAndLifecycleChecks } from './account-access/invitations.mjs'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const temporaryDirectory = await mkdtemp(path.join(os.tmpdir(), 'courrier-auth-test-'))
const emailTemporaryDirectory = await mkdtemp(path.join('/tmp', 'courrier-email-test-'))
const sessionPassword = 'local-auth-check-only-secret-32-chars-min'
const sessionName = 'courrier-auth-check-session'
const base = `http://127.0.0.1:${await getAvailablePort()}`
const resetToken = 'B'.repeat(43)
const expiredResetToken = 'C'.repeat(43)
const serverLogs = []
let server

function rememberLog(chunk) {
  serverLogs.push(String(chunk))
  while (serverLogs.join('').length > 6000) serverLogs.shift()
}

function run(command, args) {
  const result = spawnSync(command, args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
  if (result.status !== 0) {
    throw new Error(`${path.basename(command)} ${args.join(' ')} failed:\n${result.stdout}\n${result.stderr}`)
  }
}

async function getAvailablePort() {
  const listener = net.createServer()
  await new Promise((resolve, reject) => {
    listener.once('error', reject)
    listener.listen(0, '127.0.0.1', resolve)
  })
  const address = listener.address()
  if (!address || typeof address === 'string') throw new Error('Could not allocate a local test port.')
  await new Promise((resolve, reject) => listener.close(error => error ? reject(error) : resolve()))
  return address.port
}

function sql(value) {
  return `'${String(value).replaceAll("'", "''")}'`
}

async function seedDatabase(configPath, persistPath) {
  const hasher = new Hash(new Scrypt({}))
  const now = new Date().toISOString()
  const later = new Date(Date.now() + 86_400_000).toISOString()
  const invitationToken = 'A'.repeat(43)
  const invitationHash = createHash('sha256').update(invitationToken).digest('hex')
  const resetTokenHash = createHash('sha256').update(resetToken).digest('hex')
  const expiredResetTokenHash = createHash('sha256').update(expiredResetToken).digest('hex')
  const users = [
    ['00000000-0000-4000-8000-000000000101', 'admin@example.test', 'Local Admin', 'local-test-admin-password-001'],
    ['00000000-0000-4000-8000-000000000102', 'member@example.test', 'Local Member', 'local-test-member-password-001'],
    ['00000000-0000-4000-8000-000000000103', 'viewer@example.test', 'Local Viewer', 'local-test-viewer-password-001'],
    ['00000000-0000-4000-8000-000000000104', 'workspace-admin@example.test', 'Workspace Admin', 'local-test-workspace-admin-password-001'],
    ['00000000-0000-4000-8000-000000000107', 'platform-only-admin@example.test', 'Platform Only Admin', 'local-test-platform-only-admin-password-001'],
  ]
  const statements = []

  for (const [id, email, name, password] of users) {
    const passwordHash = await hasher.make(password)
    statements.push(
      `INSERT INTO users (id,email,display_name,status,session_version,created_at,updated_at) VALUES (${sql(id)},${sql(email)},${sql(name)},'active',1,${sql(now)},${sql(now)});`,
      `INSERT INTO password_credentials (user_id,password_hash,created_at,updated_at) VALUES (${sql(id)},${sql(passwordHash)},${sql(now)},${sql(now)});`,
    )
  }

  statements.push(
    `INSERT INTO workspaces (id,name,status,created_at,updated_at) VALUES ('workspace-one','Workspace One','active',${sql(now)},${sql(now)}),('workspace-two','Workspace Two','active',${sql(now)},${sql(now)});`,
    `INSERT INTO workspace_domains (id,workspace_id,domain,verification_status,created_at) VALUES ('domain-alpha','workspace-one','alpha.test','verified',${sql(now)}),('domain-beta','workspace-two','beta.test','verified',${sql(now)}),('domain-pending','workspace-one','pending.test','pending',${sql(now)}),('domain-expired','workspace-one','expired.test','pending',${sql(now)});`,
    `INSERT INTO mailboxes (id,workspace_id,domain_id,address,status,created_at) VALUES ('mailbox-a1','workspace-one','domain-alpha','inbox@alpha.test','active',${sql(now)}),('mailbox-a2','workspace-one','domain-alpha','hidden@alpha.test','active',${sql(now)}),('mailbox-b1','workspace-two','domain-beta','other@beta.test','active',${sql(now)});`,
    `INSERT INTO workspace_memberships (id,workspace_id,user_id,role,status,created_at) VALUES ('membership-admin','workspace-one','00000000-0000-4000-8000-000000000101','owner','active',${sql(now)}),('membership-member-one','workspace-one','00000000-0000-4000-8000-000000000102','member','active',${sql(now)}),('membership-member-two','workspace-two','00000000-0000-4000-8000-000000000102','member','active',${sql(later)}),('00000000-0000-4000-8000-000000000201','workspace-one','00000000-0000-4000-8000-000000000103','viewer','active',${sql(now)}),('membership-workspace-admin','workspace-two','00000000-0000-4000-8000-000000000104','admin','active',${sql(now)});`,
    `INSERT INTO users (id,email,display_name,status,session_version,created_at,updated_at) VALUES ('00000000-0000-4000-8000-000000000105','pending@example.test','Pending Account','pending',1,${sql(now)},${sql(now)}),('00000000-0000-4000-8000-000000000106','suspended-admin@example.test','Suspended Admin','suspended',1,${sql(now)},${sql(now)});`,
    `INSERT INTO platform_admins (user_id,created_at,created_by_user_id) VALUES ('00000000-0000-4000-8000-000000000101',${sql(now)},NULL),('00000000-0000-4000-8000-000000000106',${sql(now)},'00000000-0000-4000-8000-000000000101'),('00000000-0000-4000-8000-000000000107',${sql(now)},'00000000-0000-4000-8000-000000000101');`,
    `INSERT INTO domain_verification_challenges (domain_id,verification_token,expires_at,created_by_user_id,created_at) VALUES ('domain-expired','expired-domain-verification-token',datetime('now','-1 hour'),'00000000-0000-4000-8000-000000000101',${sql(now)});`,
    `INSERT INTO mailbox_access_grants (workspace_id,mailbox_id,user_id,status,created_at) VALUES ('workspace-one','mailbox-a1','00000000-0000-4000-8000-000000000101','active',${sql(now)}),('workspace-one','mailbox-a2','00000000-0000-4000-8000-000000000101','active',${sql(now)}),('workspace-one','mailbox-a1','00000000-0000-4000-8000-000000000102','active',${sql(now)}),('workspace-one','mailbox-a1','00000000-0000-4000-8000-000000000103','active',${sql(now)});`,
    `INSERT INTO messages (id,message_id,envelope_from,envelope_to,sender_name,sender_address,subject,received_at,text_body,raw_object_key,mailbox_domain,folder) VALUES ('message-a1','<message-a1@alpha.test>','sender@external.test','inbox@alpha.test','Allowed Sender','sender@external.test','Allowed mailbox',${sql(now)},'visible','messages/a1.eml','alpha.test','Imbox'),('message-a2','<message-a2@alpha.test>','sender@external.test','hidden@alpha.test','Hidden Sender','sender@external.test','Hidden mailbox',${sql(now)},'hiddenneedle','messages/a2.eml','alpha.test','Imbox'),('message-b1','<message-b1@beta.test>','sender@external.test','other@beta.test','Other Sender','sender@external.test','Other workspace',${sql(now)},'workspace B','messages/b1.eml','beta.test','Imbox');`,
    `INSERT INTO mailboxes (id,workspace_id,domain_id,address,status,created_at,archived_at,status_before_archive) VALUES ('mailbox-archived','workspace-one','domain-alpha','archived@alpha.test','suspended',${sql(now)},${sql(now)},'active');`,
    `INSERT INTO mailbox_access_grants (workspace_id,mailbox_id,user_id,status,created_at) VALUES ('workspace-one','mailbox-archived','00000000-0000-4000-8000-000000000101','active',${sql(now)}),('workspace-one','mailbox-archived','00000000-0000-4000-8000-000000000102','active',${sql(now)});`,
    `INSERT INTO messages (id,message_id,envelope_from,envelope_to,sender_name,sender_address,subject,received_at,text_body,raw_object_key,mailbox_domain,folder) VALUES ('message-archived','<message-archived@alpha.test>','sender@external.test','archived@alpha.test','Archived Sender','sender@external.test','Archived mailbox content',${sql(now)},'preserved but hidden','messages/archived.eml','alpha.test','Imbox');`,
    `INSERT INTO sender_rules (mailbox_domain,sender_address,folder,created_at,updated_at) VALUES ('alpha.test','sender@external.test','The Feed',${sql(now)},${sql(now)});`,
    `INSERT INTO thread_subject_overrides (mailbox_domain,thread_id,subject,updated_at) VALUES ('alpha.test','message-a1','Domain-wide private title',${sql(now)});`,
    `INSERT INTO attachments (id,message_id,filename,mime_type,size_bytes,object_key) VALUES ('attachment-a2','message-a2','hidden.txt','text/plain',6,'attachments/a2.txt'),('attachment-b1','message-b1','other.txt','text/plain',5,'attachments/b1.txt');`,
    `INSERT INTO outgoing_drafts (id,workspace_id,mailbox_id,to_address,subject,text_body,html_body,status,created_at,updated_at) VALUES ('draft-a1','workspace-one','mailbox-a1','recipient@example.test','Allowed draft','Visible draft','<p>Visible draft</p>','draft',${sql(now)},${sql(now)}),('draft-a2','workspace-one','mailbox-a2','recipient@example.test','Hidden draft','Hidden draft','<p>Hidden draft</p>','draft',${sql(now)},${sql(now)}),('draft-b1','workspace-two','mailbox-b1','recipient@example.test','Other workspace draft','Other workspace draft','<p>Other workspace draft</p>','draft',${sql(now)},${sql(now)});`,
    `INSERT INTO outgoing_draft_attachments (id,draft_id,filename,mime_type,size_bytes,object_key,content_id,disposition,created_at) VALUES ('draft-attachment-a2','draft-a2','hidden.png','image/png',12,'draft-attachments/a2.png','hidden-image','inline',${sql(now)});`,
    `INSERT INTO workspace_invitations (id,workspace_id,email,role,token_hash,expires_at,created_by_user_id,created_at) VALUES ('invitation-local','workspace-one','new.member@example.test','member',${sql(invitationHash)},${sql(later)},'00000000-0000-4000-8000-000000000101',${sql(now)});`,
    `INSERT INTO auth_password_reset_tokens (id,user_id,token_hash,created_at,expires_at) VALUES ('reset-local','00000000-0000-4000-8000-000000000102',${sql(resetTokenHash)},${sql(now)},${sql(later)}),('reset-expired','00000000-0000-4000-8000-000000000103',${sql(expiredResetTokenHash)},${sql(now)},datetime('now','-1 hour'));`,
  )

  const seedPath = path.join(temporaryDirectory, 'seed.sql')
  await writeFile(seedPath, `${statements.join('\n')}\n`)
  run(process.execPath, [
    path.join(root, 'node_modules/wrangler/bin/wrangler.js'),
    'd1', 'execute', 'DB', '--local', '--persist-to', persistPath,
    '--config', configPath, '--file', seedPath,
  ])
}

async function seedRawMessages(configPath, persistPath) {
  const messages = [
    ['messages/a1.eml', 'Subject: Visible message\r\n\r\nVISIBLE_EXPORT_FIXTURE'],
    ['messages/a2.eml', 'Subject: Hidden mailbox message\r\n\r\nHIDDEN_MAILBOX_EXPORT_FIXTURE'],
    ['messages/b1.eml', 'Subject: Other workspace message\r\n\r\nOTHER_WORKSPACE_EXPORT_FIXTURE'],
  ]
  const wranglerPath = path.join(root, 'node_modules/wrangler/bin/wrangler.js')

  for (const [key, contents] of messages) {
    const filePath = path.join(temporaryDirectory, path.basename(key))
    await writeFile(filePath, contents)
    run(process.execPath, [
      wranglerPath,
      'r2', 'object', 'put', `courrier-auth-test/${key}`,
      '--local', '--persist-to', persistPath,
      '--config', configPath, '--file', filePath,
    ])
  }
}

async function waitForServer() {
  const deadline = Date.now() + 90_000
  while (Date.now() < deadline) {
    if (server.exitCode !== null) throw new Error(`Nuxt exited early.\n${serverLogs.join('')}`)
    try {
      const response = await fetch(`${base}/api/account/session`, {
        signal: AbortSignal.timeout(2_000),
      })
      if (response.status === 401) return
    } catch {}
    await new Promise(resolve => setTimeout(resolve, 400))
  }
  throw new Error(`Nuxt did not become ready.\n${serverLogs.join('')}`)
}

async function request(route, { method = 'GET', cookie = '', body, withOrigin = true, origin = base, readBody = true, headers: extraHeaders = {} } = {}) {
  const headers = { ...extraHeaders }
  if (cookie) headers.cookie = cookie
  if (withOrigin) headers.origin = origin
  if (body !== undefined) headers['content-type'] = 'application/json'
  const response = await fetch(new URL(route, base), {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(30_000),
  })
  const text = readBody ? await response.text() : ''
  let data
  try { data = text ? JSON.parse(text) : null } catch { data = text }
  const setCookies = response.headers.getSetCookie?.() || []
  const cookieHeader = setCookies.map(value => value.split(';', 1)[0]).filter(Boolean).join('; ')
  return { response, data, cookie: cookieHeader || cookie, setCookies }
}

let checkCount = 0
async function check(label, action) {
  await action()
  checkCount++
  console.log(`PASS ${checkCount}: ${label}`)
}

async function stopServer() {
  if (!server) return
  if (server.exitCode === null) {
    server.kill('SIGINT')
    await Promise.race([
      new Promise(resolve => server.once('exit', resolve)),
      new Promise(resolve => setTimeout(resolve, 5000)),
    ])
    if (server.exitCode === null) {
      // Nuxt's Cloudflare dev runtime may leave a workerd child behind. Run the
      // test server in its own process group so the fallback also closes its
      // inherited stdout/stderr pipes and the test process can exit cleanly.
      try {
        if (process.platform !== 'win32' && server.pid) process.kill(-server.pid, 'SIGKILL')
        else server.kill('SIGKILL')
      } catch {}
      await Promise.race([
        new Promise(resolve => server.once('exit', resolve)),
        new Promise(resolve => setTimeout(resolve, 5000)),
      ])
    }
  }
  server.stdout?.destroy()
  server.stderr?.destroy()
}

try {
  const persistPath = path.join(temporaryDirectory, 'state')
  const configPath = path.join(temporaryDirectory, 'wrangler.jsonc')
  const nuxtLayerPath = path.join(temporaryDirectory, 'nuxt.config.ts')
  const envPath = path.join(temporaryDirectory, '.env')
  await writeFile(configPath, JSON.stringify({
    name: 'courrier-auth-test',
    compatibility_date: '2026-09-28',
    main: path.join(root, '.output/server/index.mjs'),
    d1_databases: [{
      binding: 'DB',
      database_name: 'courrier-auth-test',
      database_id: '00000000-0000-4000-8000-000000000001',
      migrations_dir: path.join(root, 'migrations'),
    }],
    r2_buckets: [{ binding: 'MAIL_STORE', bucket_name: 'courrier-auth-test' }],
    send_email: [{ name: 'EMAIL', allowed_sender_addresses: ['courrier-test@verbatims.cc'] }],
  }, null, 2))
  const isolatedBuildDirectory = path.join(root, '.nuxt-auth-test')
  await writeFile(nuxtLayerPath, `export default defineNuxtConfig({\n  buildDir: ${JSON.stringify(isolatedBuildDirectory)},\n  nitro: { cloudflareDev: {\n    configPath: ${JSON.stringify(configPath)},\n    persistDir: ${JSON.stringify(path.join(persistPath, 'v3'))},\n    silent: true,\n  } },\n})\n`)
  await writeFile(envPath, `NUXT_SESSION_PASSWORD=${sessionPassword}\nNUXT_SESSION_NAME=${sessionName}\n`)

  run(process.execPath, [
    path.join(root, 'node_modules/wrangler/bin/wrangler.js'),
    'd1', 'migrations', 'apply', 'DB', '--local', '--persist-to', persistPath,
    '--config', configPath,
  ])
  await seedDatabase(configPath, persistPath)
  await seedRawMessages(configPath, persistPath)

  server = spawn(process.execPath, [
    path.join(root, 'node_modules/@nuxt/cli/bin/nuxi.mjs'),
    'dev', '--no-fork', `--extends=${nuxtLayerPath}`, `--dotenv=${envPath}`,
    '--host', '127.0.0.1', '--port', new URL(base).port,
  ], {
    cwd: root,
    env: {
      ...process.env,
      TMPDIR: emailTemporaryDirectory,
      NUXT_SESSION_PASSWORD: sessionPassword,
      NUXT_SESSION_NAME: sessionName,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
    detached: process.platform !== 'win32',
  })
  server.stdout.on('data', rememberLog)
  server.stderr.on('data', rememberLog)
  await waitForServer()

  const context = {
    assert, check, createHash, path, process, request, root, run, temporaryDirectory,
    persistPath, configPath, protectedApiRoutes, resetToken, expiredResetToken,
    sessionName, writeFile, serverLogs, sql,
    state: { memberCookie: '', viewerCookie: '', adminCookie: '' },
  }
  await runAuthenticationChecks(context)
  await runMailboxScopeChecks(context)
  await runAdministrationChecks(context)
  await runMfaChecks(context)
  await runInvitationAndLifecycleChecks(context)
  console.log(`Completed ${checkCount} local auth/authorization integration checks.`)
} catch (error) {
  console.error(error)
  if (serverLogs.length) console.error(serverLogs.join(''))
  process.exitCode = 1
} finally {
  await stopServer()
  await rm(path.join(root, '.nuxt-auth-test'), { recursive: true, force: true })
  await rm(emailTemporaryDirectory, { recursive: true, force: true })
  await rm(temporaryDirectory, { recursive: true, force: true })
}

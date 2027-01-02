import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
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
let browserProcess
let browserServer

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

function buildCurrentApp() {
  const npmCli = process.env.npm_execpath
  if (npmCli) run(process.execPath, [npmCli, 'run', 'build'])
  else run(process.platform === 'win32' ? 'npm.cmd' : 'npm', ['run', 'build'])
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
    `DELETE FROM mailboxes WHERE id = 'legacy-sender-courrier-test-verbatims-cc';`,
    `INSERT INTO workspaces (id,name,status,created_at,updated_at) VALUES ('workspace-one','Workspace One','active',${sql(now)},${sql(now)}),('workspace-two','Workspace Two','active',${sql(now)},${sql(now)});`,
    `INSERT INTO workspace_domains (id,workspace_id,domain,verification_status,created_at) VALUES ('domain-alpha','workspace-one','alpha.test','verified',${sql(now)}),('domain-beta','workspace-two','beta.test','verified',${sql(now)}),('domain-sender','workspace-one','sender.test','verified',${sql(now)}),('domain-pending','workspace-one','pending.test','pending',${sql(now)}),('domain-expired','workspace-one','expired.test','pending',${sql(now)});`,
    `INSERT INTO mailboxes (id,workspace_id,domain_id,address,status,created_at) VALUES ('mailbox-a1','workspace-one','domain-alpha','inbox@alpha.test','active',${sql(now)}),('mailbox-a2','workspace-one','domain-alpha','hidden@alpha.test','active',${sql(now)}),('mailbox-b1','workspace-two','domain-beta','other@beta.test','active',${sql(now)}),('mailbox-sender','workspace-one','domain-alpha','other@alpha.test','active',${sql(now)});`,
    `INSERT INTO mailbox_senders (mailbox_id,workspace_id,address,transport)
       SELECT id,workspace_id,address,'correspondence' FROM mailboxes WHERE id IN ('mailbox-a1','mailbox-a2','mailbox-b1','mailbox-sender');`,
    `INSERT INTO workspace_primary_senders (workspace_id,mailbox_id) VALUES ('workspace-one','mailbox-sender'),('workspace-two','mailbox-b1');`,
    `INSERT INTO workspace_memberships (id,workspace_id,user_id,role,status,created_at) VALUES ('membership-admin','workspace-one','00000000-0000-4000-8000-000000000101','owner','active',${sql(now)}),('membership-member-one','workspace-one','00000000-0000-4000-8000-000000000102','member','active',${sql(now)}),('membership-member-two','workspace-two','00000000-0000-4000-8000-000000000102','member','active',${sql(later)}),('00000000-0000-4000-8000-000000000201','workspace-one','00000000-0000-4000-8000-000000000103','viewer','active',${sql(now)}),('membership-workspace-admin','workspace-two','00000000-0000-4000-8000-000000000104','admin','active',${sql(now)});`,
    `INSERT INTO users (id,email,display_name,status,session_version,created_at,updated_at) VALUES ('00000000-0000-4000-8000-000000000105','pending@example.test','Pending Account','pending',1,${sql(now)},${sql(now)}),('00000000-0000-4000-8000-000000000106','suspended-admin@example.test','Suspended Admin','suspended',1,${sql(now)},${sql(now)});`,
    `INSERT INTO platform_admins (user_id,created_at,created_by_user_id) VALUES ('00000000-0000-4000-8000-000000000101',${sql(now)},NULL),('00000000-0000-4000-8000-000000000106',${sql(now)},'00000000-0000-4000-8000-000000000101'),('00000000-0000-4000-8000-000000000107',${sql(now)},'00000000-0000-4000-8000-000000000101');`,
    `INSERT INTO domain_verification_challenges (domain_id,verification_token,expires_at,created_by_user_id,created_at) VALUES ('domain-expired','expired-domain-verification-token',datetime('now','-1 hour'),'00000000-0000-4000-8000-000000000101',${sql(now)});`,
    `INSERT INTO mailbox_access_grants (workspace_id,mailbox_id,user_id,status,created_at) VALUES ('workspace-one','mailbox-a1','00000000-0000-4000-8000-000000000101','active',${sql(now)}),('workspace-one','mailbox-a2','00000000-0000-4000-8000-000000000101','active',${sql(now)}),('workspace-one','mailbox-a1','00000000-0000-4000-8000-000000000102','active',${sql(now)}),('workspace-one','mailbox-a1','00000000-0000-4000-8000-000000000103','active',${sql(now)}),('workspace-one','mailbox-sender','00000000-0000-4000-8000-000000000101','active',${sql(now)}),('workspace-one','mailbox-sender','00000000-0000-4000-8000-000000000102','active',${sql(now)});`,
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

  statements.push(`UPDATE outgoing_drafts SET content_json = ${sql(JSON.stringify({
    type: 'doc',
    content: [
      { type: 'paragraph', content: [{ type: 'text', text: 'Local draft fixture with ' }, { type: 'text', text: 'a project link', marks: [{ type: 'link', attrs: { href: 'https://example.test/project' } }] }] },
      { type: 'bulletList', content: [{ type: 'listItem', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Read only preview' }] }] }] },
    ],
  }))} WHERE id = 'draft-a1';`)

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

async function checkMailWriteUiInChromium(memberCookie, viewerCookie, configPath, persistPath, envPath) {
  const browserNames = process.env.COURRIER_TEST_BROWSER
    ? [process.env.COURRIER_TEST_BROWSER]
    : process.platform === 'win32'
      ? ['chromium', 'chrome', 'msedge']
      : ['chromium', 'chromium-browser', 'google-chrome', 'google-chrome-stable']

  let browserPath = ''

  for (const browserName of browserNames) {
    if (path.isAbsolute(browserName)) {
      browserPath = browserName
      break
    }

    const locator = process.platform === 'win32' ? 'where' : 'which'
    browserPath = spawnSync(locator, [browserName], { encoding: 'utf8' }).stdout.trim().split(/\r?\n/u)[0] || ''
    if (browserPath) break
  }

  if (!browserPath) {
    return 'No Chromium-based browser found (set COURRIER_TEST_BROWSER to its executable path).'
  }

  const browserBase = `http://127.0.0.1:${await getAvailablePort()}`
  browserServer = spawn(process.execPath, [
    path.join(root, 'node_modules/wrangler/bin/wrangler.js'),
    'dev', '--local', '--config', configPath, '--ip', '127.0.0.1', '--port', new URL(browserBase).port,
    '--persist-to', persistPath, '--env-file', envPath,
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
  browserServer.stdout.on('data', rememberLog)
  browserServer.stderr.on('data', rememberLog)

  const serverDeadline = Date.now() + 60_000

  while (Date.now() < serverDeadline) {
    if (browserServer.exitCode !== null) throw new Error(`Local browser worker exited early.\n${serverLogs.join('')}`)

    try {
      const response = await fetch(`${browserBase}/api/account/session`, { signal: AbortSignal.timeout(2_000) })
      if (response.status === 401) break
    } catch {}

    await new Promise(resolve => setTimeout(resolve, 250))
  }

  if (Date.now() >= serverDeadline) throw new Error(`Local browser worker did not become ready.\n${serverLogs.join('')}`)

  const profile = path.join(temporaryDirectory, 'chromium-profile')
  browserProcess = spawn(browserPath, [
    '--headless=new', '--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage', '--ignore-certificate-errors',
    '--remote-debugging-port=0', `--user-data-dir=${profile}`, 'about:blank',
  ], { stdio: 'ignore' })

  let activePort
  const activePortPath = path.join(profile, 'DevToolsActivePort')
  const deadline = Date.now() + 15_000

  while (Date.now() < deadline) {
    if (browserProcess.exitCode !== null) throw new Error('Chromium exited before exposing its DevTools port.')
    try {
      activePort = (await readFile(activePortPath, 'utf8')).trim().split('\n')[0]
      if (activePort) break
    } catch {}
    await new Promise(resolve => setTimeout(resolve, 100))
  }

  if (!activePort) throw new Error('Chromium did not expose its DevTools port.')

  const targetResponse = await fetch(`http://127.0.0.1:${activePort}/json/new?about:blank`, { method: 'PUT' })
  assert.equal(targetResponse.status, 200)

  const target = await targetResponse.json()
  let socket = new WebSocket(target.webSocketDebuggerUrl)

  await new Promise((resolve, reject) => {
    socket.addEventListener('open', resolve, { once: true })
    socket.addEventListener('error', reject, { once: true })
  })

  let commandId = 0
  const pending = new Map()
  const requestLog = []
  let activeCookie = ''

  function attachSocket(targetSocket) {
    targetSocket.addEventListener('message', (event) => {
      const message = JSON.parse(event.data)

      if (message.method === 'Network.requestWillBeSent') {
        requestLog.push({ url: message.params.request.url, method: message.params.request.method })
      }

      if (!message.id) return

      const resolve = pending.get(message.id)
      if (resolve) {
        pending.delete(message.id)
        if (message.error) resolve.reject(new Error(message.error.message))
        else resolve.resolve(message.result)
      }
    })
  }

  attachSocket(socket)

  function cdp(method, params = {}) {
    const id = ++commandId
    return new Promise((resolve, reject) => {
      pending.set(id, { resolve, reject })
      socket.send(JSON.stringify({ id, method, params }))
    })
  }

  async function evaluate(expression) {
    const result = await cdp('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true })
    if (result.exceptionDetails) throw new Error(result.exceptionDetails.text || 'Chromium script evaluation failed.')
    return result.result.value
  }

  async function clickSelector(selector) {
    await evaluate(`document.querySelector(${JSON.stringify(selector)})?.scrollIntoView({ block: 'center', inline: 'center' })`)
    const point = await evaluate(`(() => { const element = document.querySelector(${JSON.stringify(selector)}); if (!element) return null; const rect = element.getBoundingClientRect(); return { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 } })()`)
    assert.ok(point, `Expected clickable element ${selector}.`)

    await cdp('Input.dispatchMouseEvent', { type: 'mousePressed', x: point.x, y: point.y, button: 'left', clickCount: 1 })
    await cdp('Input.dispatchMouseEvent', { type: 'mouseReleased', x: point.x, y: point.y, button: 'left', clickCount: 1 })
  }

  async function clickAndWait(selector, condition, label) {
    const deadline = Date.now() + 12_000

    while (Date.now() < deadline) {
      await clickSelector(selector)
      const attemptDeadline = Date.now() + 900

      while (Date.now() < attemptDeadline) {
        if (await evaluate(condition)) return
        await new Promise(resolve => setTimeout(resolve, 100))
      }
    }
    throw new Error(`Clicking ${selector} did not open ${label}.`)
  }

  async function waitFor(expression, label) {
    const until = Date.now() + 20_000
    while (Date.now() < until) {
      if (browserProcess.exitCode !== null) throw new Error(`Chromium exited while waiting for ${label}.`)
      const value = await evaluate(expression)
      if (value) return value
      await new Promise(resolve => setTimeout(resolve, 100))
    }

    const state = await evaluate("JSON.stringify({ url: location.href, paletteLaunchers: document.querySelectorAll('.palette-launch').length, palette: Boolean(document.querySelector('.command-palette')), body: document.body.innerText.slice(0, 300) })")
    throw new Error(`Timed out waiting for ${label}. Browser state: ${state}`)
  }

  async function setSession(cookie) {
    activeCookie = cookie
    const separator = cookie.indexOf('=')
    assert.ok(separator > 0, 'Expected an authenticated session cookie.')

    const name = cookie.slice(0, separator)
    const value = cookie.slice(separator + 1)
    await cdp('Network.setCookie', { name, value, url: browserBase, path: '/', httpOnly: true, sameSite: 'Lax' })
  }

  async function switchToFreshTab() {
    const response = await fetch(`http://127.0.0.1:${activePort}/json/new?about:blank`, { method: 'PUT' })
    assert.equal(response.status, 200)

    const newTarget = await response.json()
    socket.close()
    socket = new WebSocket(newTarget.webSocketDebuggerUrl)

    await new Promise((resolve, reject) => {
      socket.addEventListener('open', resolve, { once: true })
      socket.addEventListener('error', reject, { once: true })
    })

    attachSocket(socket)

    await cdp('Page.enable')
    await cdp('Runtime.enable')
    await cdp('Network.enable')
  }

  async function navigate(route) {
    const currentPath = await evaluate('location.pathname')

    if (await evaluate("location.href === 'about:blank'")) {
      await cdp('Page.navigate', { url: new URL(route, browserBase).href })
    } else if (currentPath === route) {
      await switchToFreshTab()
      if (activeCookie) await setSession(activeCookie)
      await cdp('Page.navigate', { url: new URL(route, browserBase).href })
    } else {
      await switchToFreshTab()
      if (activeCookie) await setSession(activeCookie)
      await cdp('Page.navigate', { url: new URL(route, browserBase).href })
    }

    await waitFor(`location.pathname === ${JSON.stringify(route)}`, `${route} navigation`)
    await waitFor("document.readyState === 'complete'", `${route} page load`)
    await waitFor("document.querySelector('main.mail-page')", `${route} mail view`)
  }

  try {
    await cdp('Page.enable')
    await cdp('Runtime.enable')
    await cdp('Network.enable')

    await setSession(viewerCookie)
    await navigate('/mail/inbox')
    assert.equal(await evaluate("Boolean(document.querySelector('.compose-button'))"), false)

    await waitFor("document.querySelector('.palette-launch')", 'viewer palette launcher')
    await clickAndWait('.palette-launch', "Boolean(document.querySelector('.command-palette'))", 'viewer command palette')
    const viewerPalette = await evaluate("Array.from(document.querySelectorAll('.command-palette-option')).map(option => option.innerText).join('\\n')")

    assert.doesNotMatch(viewerPalette, /Nouveau message|New message/u)
    assert.equal(await evaluate("Array.from(document.querySelectorAll('.command-palette-option kbd')).some(key => key.textContent.trim() === 'C')"), false)

    await clickSelector('.command-palette-escape')
    await waitFor("!document.querySelector('.command-palette')", 'viewer command palette close')

    await navigate('/mail/drafts')
    requestLog.length = 0
    await waitFor("document.querySelector('.draft-open')", 'viewer draft row')
    await clickSelector('.draft-open')
    await waitFor("document.querySelector('.dialog-content.draft-read-only-card .draft-read-only-content-shell')", 'viewer read-only draft')

    assert.equal(await evaluate("Boolean(document.querySelector('.compose-window'))"), false)
    assert.equal(await evaluate("Boolean(document.querySelector('.dialog-content.draft-read-only-card [contenteditable], .dialog-content.draft-read-only-card input, .dialog-content.draft-read-only-card textarea'))"), false)

    const readOnlyDraftBody = await evaluate("document.querySelector('.draft-read-only-content-shell')?.innerText || ''")
    assert.match(readOnlyDraftBody, /a project link/u)
    assert.match(readOnlyDraftBody, /https:\/\/example\.test\/project/u)
    assert.ok(requestLog.some(item => item.url.endsWith('/api/outgoing-drafts/draft-a1') && item.method === 'GET'))
    assert.ok(requestLog.every(item => ['GET', 'HEAD', 'OPTIONS'].includes(item.method)), `Viewer draft view issued a mutation: ${JSON.stringify(requestLog)}`)

    await navigate('/mail/inbox')
    await waitFor("document.querySelector('.mailbox-thread-subject')", 'viewer message row')
    await clickSelector('.mailbox-thread-subject')
    await waitFor("document.querySelector('.thread-action-footer')", 'viewer message reader')
    const viewerActions = await evaluate("document.querySelector('.thread-action-footer')?.innerText || ''")
    assert.doesNotMatch(viewerActions, /Répondre|Reply|Transférer|Forward/u)

    await cdp('Input.dispatchKeyEvent', { type: 'keyDown', key: 'r', code: 'KeyR', windowsVirtualKeyCode: 82 })
    await cdp('Input.dispatchKeyEvent', { type: 'keyUp', key: 'r', code: 'KeyR', windowsVirtualKeyCode: 82 })
    assert.equal(await evaluate("Boolean(document.querySelector('.reply-composer'))"), false)
    console.log('PASS browser viewer flow: no compose option or C hint, R does not open reply, draft opens without editable controls or mutations.')

    await setSession(memberCookie)
    await navigate('/mail/inbox')
    assert.equal(await evaluate("Boolean(document.querySelector('.compose-button'))"), true)
    requestLog.length = 0

    await clickSelector('.compose-button')
    await waitFor("document.querySelector('.compose-window')", 'member compose button')
    await waitFor("document.querySelector('.compose-subject-input')", 'member composer subject field')
    assert.equal(await evaluate("Boolean(document.querySelector('.compose-subject-input'))"), true)
    await waitFor("document.querySelector('.compose-window .mail-sender select')?.value === 'mailbox-sender'", 'workspace default sender')
    assert.deepEqual(await evaluate("Array.from(document.querySelectorAll('.compose-window .mail-sender option:not(:disabled)')).map(o => o.textContent.trim())"), ['other@alpha.test', 'inbox@alpha.test'])
    assert.ok(!requestLog.some(item => /\/send(?:\?|$)/u.test(item.url)), 'Opening the composer must not send email.')

    await navigate('/mail/inbox')
    await waitFor("document.querySelector('.palette-launch')", 'member palette launcher')
    await clickAndWait('.palette-launch', "Boolean(document.querySelector('.command-palette'))", 'member command palette')

    const memberComposeOption = await evaluate("Array.from(document.querySelectorAll('.command-palette-option')).find(option => /Nouveau message|New message/.test(option.innerText))?.innerText || ''")
    assert.ok(memberComposeOption, 'Member palette should expose compose.')
    assert.match(memberComposeOption, /\bC\b/u)

    const composePoint = await evaluate("(() => { const element = Array.from(document.querySelectorAll('.command-palette-option')).find(option => /Nouveau message|New message/.test(option.innerText)); if (!element) return null; const rect = element.getBoundingClientRect(); return { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 } })()")
    assert.ok(composePoint, 'Member palette compose option should be visible.')

    await cdp('Input.dispatchMouseEvent', { type: 'mousePressed', x: composePoint.x, y: composePoint.y, button: 'left', clickCount: 1 })
    await cdp('Input.dispatchMouseEvent', { type: 'mouseReleased', x: composePoint.x, y: composePoint.y, button: 'left', clickCount: 1 })
    await waitFor("document.querySelector('.compose-window')", 'member palette compose action')
    assert.ok(!requestLog.some(item => /\/send(?:\?|$)/u.test(item.url)), 'Palette composition must not send email.')

    await navigate('/mail/inbox')
    await waitFor("document.querySelector('.mailbox-thread-subject')", 'member message row')
    await clickSelector('.mailbox-thread-subject')
    await waitFor("document.querySelector('.thread-action-footer')", 'member message reader')

    const memberActions = await evaluate("document.querySelector('.thread-action-footer')?.innerText || ''")
    assert.match(memberActions, /Répondre|Reply/u)
    assert.match(memberActions, /Transférer|Forward/u)

    await cdp('Input.dispatchKeyEvent', { type: 'keyDown', key: 'r', code: 'KeyR', windowsVirtualKeyCode: 82 })
    await cdp('Input.dispatchKeyEvent', { type: 'keyUp', key: 'r', code: 'KeyR', windowsVirtualKeyCode: 82 })
    await waitFor("document.querySelector('.reply-composer textarea')", 'member reply action')
    await waitFor("document.querySelector('.reply-composer .mail-sender select')?.value === 'mailbox-a1'", 'reply uses the receiving mailbox')
    assert.ok(!requestLog.some(item => /\/send(?:\?|$)/u.test(item.url)), 'Opening a reply must not send email.')

    // Type and minimize in one turn, before the 650 ms debounce fires.
    await evaluate(`(() => {
      const field = document.querySelector('.reply-composer textarea')
      field.value = 'Derniers caractères'
      field.dispatchEvent(new Event('input', { bubbles: true }))
      document.querySelector('.reply-secondary').click()
    })()`)
    await waitFor("!document.querySelector('.reply-composer')", 'save before minimizing reply')
    await evaluate(`Array.from(document.querySelectorAll('.thread-action-footer button'))
      .find(button => /Répondre|Reply/.test(button.innerText)).click()`)
    await waitFor("document.querySelector('.reply-composer textarea')?.value === 'Derniers caractères'", 'text retained on fast reopen')
    assert.equal(await evaluate("document.querySelector('.reply-composer .mail-sender select')?.value"), 'mailbox-a1')
    console.log('PASS browser: minimizing before autosave preserves the reply and sender.')
    await clickSelector('.reply-secondary')
    await waitFor("!document.querySelector('.reply-composer')", 'close saved reply')
    const forwardButton = await evaluate("(() => { const element = Array.from(document.querySelectorAll('.thread-action-footer button')).find(button => /Transférer|Forward/.test(button.innerText)); if (!element) return null; const rect = element.getBoundingClientRect(); return { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 } })()")
    assert.ok(forwardButton, 'Member reader should expose the forward button.')

    await cdp('Input.dispatchMouseEvent', { type: 'mousePressed', x: forwardButton.x, y: forwardButton.y, button: 'left', clickCount: 1 })
    await cdp('Input.dispatchMouseEvent', { type: 'mouseReleased', x: forwardButton.x, y: forwardButton.y, button: 'left', clickCount: 1 })
    await waitFor("document.querySelector('.compose-window')", 'member forward action')
    assert.ok(!requestLog.some(item => /\/send(?:\?|$)/u.test(item.url)), 'Opening a forward must not send email.')

    console.log('PASS browser member flow: compose button, palette C action, reply, and forward are available without sending.')
  } finally {
    socket.close()
    if (browserProcess && browserProcess.exitCode === null) {
      browserProcess.kill('SIGTERM')
      await Promise.race([
        new Promise(resolve => browserProcess.once('exit', resolve)),
        new Promise(resolve => setTimeout(resolve, 5000)),
      ])
      if (browserProcess.exitCode === null) browserProcess.kill('SIGKILL')
    }
  }
}

let checkCount = 0
async function check(label, action) {
  const skipped = await action()
  if (typeof skipped === 'string') {
    console.log(`SKIP: ${label} — ${skipped}`)
    return
  }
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

async function stopChildServer(child) {
  if (!child || child.exitCode !== null) return
  child.kill('SIGINT')

  await Promise.race([
    new Promise(resolve => child.once('exit', resolve)),
    new Promise(resolve => setTimeout(resolve, 5000)),
  ])

  if (child.exitCode === null) {
    try {
      if (process.platform !== 'win32' && child.pid) process.kill(-child.pid, 'SIGKILL')
      else child.kill('SIGKILL')
    } catch {}

    await Promise.race([
      new Promise(resolve => child.once('exit', resolve)),
      new Promise(resolve => setTimeout(resolve, 5000)),
    ])
  }

  child.stdout?.destroy()
  child.stderr?.destroy()
}

try {
  console.log('Building the current app for the local authentication integration test.')
  buildCurrentApp()

  await check('the delivery test is restricted in both directions and absent from previews', async () => {
    const config = JSON.parse(await readFile(path.join(root, '.output/server/wrangler.json'), 'utf8'))
    const pair = ['hello@courrier.day', 'jeremie@corpinot.cc']
    const testBinding = config.send_email.filter(binding => binding.name === 'CORRESPONDENCE_TEST')
    assert.deepEqual(testBinding, [{
      name: 'CORRESPONDENCE_TEST',
      allowed_sender_addresses: pair,
      allowed_destination_addresses: pair,
      remote: false,
    }])
    assert.deepEqual(config.send_email.filter(binding => binding.name === 'CORRESPONDENCE_EXTERNAL'), [{
      name: 'CORRESPONDENCE_EXTERNAL',
      allowed_sender_addresses: pair,
      remote: false,
    }])
    assert.equal(config.vars?.COURRIER_EXTERNAL_RECIPIENTS, undefined)
    assert.equal(config.previews.vars?.COURRIER_EXTERNAL_RECIPIENTS, undefined)
    assert.ok(!config.send_email.some(binding => binding.name === 'CORRESPONDENCE'))
    assert.equal(config.vars?.COURRIER_DELIVERY_TEST_OWNER_ID, undefined)
    assert.equal(config.previews.vars?.COURRIER_DELIVERY_TEST_OWNER_ID, undefined)
    assert.deepEqual(config.previews.send_email.map(binding => binding.name).sort(), ['ACCOUNT_EMAIL', 'EMAIL'])
  })

  await check('the built Worker isolates account mail from the pilot and restricts both preview recipients', async () => {
    const config = JSON.parse(await readFile(path.join(root, '.output/server/wrangler.json'), 'utf8'))
    for (const [name, sender] of [['ACCOUNT_EMAIL', 'hello@courrier.day'], ['EMAIL', 'courrier-test@verbatims.cc']]) {
      const live = config.send_email.find(binding => binding.name === name)
      const preview = config.previews.send_email.find(binding => binding.name === name)
      assert.deepEqual(live.allowed_sender_addresses, [sender])
      assert.deepEqual(preview.allowed_sender_addresses, [sender])
      assert.deepEqual(preview.allowed_destination_addresses, ['jc@codingbox.fr'])
    }
  })

  const persistPath = path.join(temporaryDirectory, 'state')
  const configPath = path.join(temporaryDirectory, 'wrangler.jsonc')
  const nuxtLayerPath = path.join(temporaryDirectory, 'nuxt.config.ts')
  const envPath = path.join(temporaryDirectory, '.env')

  await writeFile(configPath, JSON.stringify({
    name: 'courrier-auth-test',
    compatibility_date: '2026-09-28',
    main: path.join(root, '.output/server/index.mjs'),
    assets: { directory: path.join(root, '.output/public'), binding: 'ASSETS' },
    d1_databases: [{
      binding: 'DB',
      database_name: 'courrier-auth-test',
      database_id: '00000000-0000-4000-8000-000000000001',
      migrations_dir: path.join(root, 'migrations'),
    }],
    r2_buckets: [{ binding: 'MAIL_STORE', bucket_name: 'courrier-auth-test' }],
    // Local simulator only. No successful send is made through these bindings.
    send_email: [
      { name: 'EMAIL', allowed_sender_addresses: ['courrier-test@verbatims.cc'] },
      { name: 'ACCOUNT_EMAIL', allowed_sender_addresses: ['hello@courrier.day'] },
      { name: 'CORRESPONDENCE', allowed_sender_addresses: ['inbox@alpha.test', 'other@alpha.test', 'other@beta.test'], destination_address: 'local@example.test' },
    ],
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
    persistPath, configPath, envPath, protectedApiRoutes, resetToken, expiredResetToken,
    sessionName, writeFile, serverLogs, sql, checkMailWriteUiInChromium,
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
  await stopChildServer(browserServer)

  await rm(path.join(root, '.nuxt-auth-test'), { recursive: true, force: true })
  await rm(emailTemporaryDirectory, { recursive: true, force: true })
  await rm(temporaryDirectory, { recursive: true, force: true })
}

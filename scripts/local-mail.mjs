import { execFileSync, spawn } from 'node:child_process'
import { randomBytes, randomUUID } from 'node:crypto'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { Hash } from '@adonisjs/hash'
import { Scrypt } from '@adonisjs/hash/drivers/scrypt'

const root = fileURLToPath(new URL('../', import.meta.url))
const wrangler = path.join(root, 'node_modules/wrangler/bin/wrangler.js')
const check = process.argv.includes('--check')
const external = process.argv.includes('--external')
const from = external ? 'hello@courrier.day' : process.env.COURRIER_LOCAL_FROM || 'jeremie@corpinot.test'
const second = 'jeremie@corpinot.cc'
const recipient = 'contact@example.test'
const credentials = { email: 'demo@example.test', password: 'courrier-demo-local' }
if (!/^[a-z0-9._+-]+@[a-z0-9-]+(?:\.[a-z0-9-]+)+$/u.test(from) || from.endsWith('@secondary.test')) {
  throw new Error('COURRIER_LOCAL_FROM doit être une adresse simple en minuscules.')
}

const folder = await mkdtemp(path.join(tmpdir(), 'courrier-simulation-'))
const config = path.join(folder, 'wrangler.jsonc')
const envFile = path.join(folder, '.dev.vars')
const local = ['--local', '--config', config, '--persist-to', path.join(folder, 'data')]
const env = {
  ...process.env,
  TMPDIR: folder,
  WRANGLER_SEND_METRICS: 'false',
  CLOUDFLARE_LOAD_DEV_VARS_FROM_DOT_ENV: 'false',
}
let server

async function localPort() {
  const listener = createServer()
  await new Promise((resolve, reject) => {
    listener.once('error', reject)
    listener.listen(0, '127.0.0.1', resolve)
  })
  const { port } = listener.address()
  await new Promise(resolve => listener.close(resolve))
  return port
}

async function prepare() {
  const userId = randomUUID()
  // Start from an empty configuration, not the project's production/preview bindings.
  await writeFile(config, JSON.stringify({
    name: 'courrier-simulation',
    main: path.join(root, '.output/server/index.mjs'),
    compatibility_date: '2026-09-28',
    compatibility_flags: ['nodejs_compat'],
    assets: { directory: path.join(root, '.output/public'), binding: 'ASSETS' },
    d1_databases: [{
      binding: 'DB', database_name: 'courrier-simulation',
      database_id: '00000000-0000-4000-8000-000000000008',
      migrations_dir: path.join(root, 'migrations'),
    }],
    r2_buckets: [{ binding: 'MAIL_STORE', bucket_name: 'courrier-simulation' }],
    vars: external ? {
      COURRIER_DELIVERY_TEST_OWNER_ID: userId,
      COURRIER_EXTERNAL_RECIPIENTS: 'enabled',
    } : undefined,
    queues: external ? undefined : {
      producers: [{ binding: 'MAIL_OUTBOX', queue: 'courrier-local-outbox' }],
      consumers: [{ queue: 'courrier-local-outbox', max_batch_size: 1, max_batch_timeout: 1 }],
    },
    send_email: external ? [
      { name: 'CORRESPONDENCE_TEST', allowed_sender_addresses: [from, second], allowed_destination_addresses: [from, second], remote: false },
      { name: 'CORRESPONDENCE_EXTERNAL', allowed_sender_addresses: [from, second], remote: false },
    ] : [{
      name: 'CORRESPONDENCE',
      allowed_sender_addresses: [from],
      allowed_destination_addresses: [recipient],
      remote: false,
    }],
  }))
  const secret = randomBytes(36).toString('hex')
  await writeFile(envFile, `NUXT_SESSION_PASSWORD=${secret}\nNUXT_SESSION_NAME=courrier-local-${randomUUID()}\n`, { mode: 0o600 })

  const hash = await new Hash(new Scrypt({})).make(credentials.password)
  const domain = from.split('@')[1]
  const now = new Date().toISOString()
  const seed = path.join(folder, 'fixtures.sql')
  await writeFile(seed, `
    INSERT INTO users (id,email,display_name,created_at,updated_at)
      VALUES ('${userId}','${credentials.email}','Simulation locale','${now}','${now}');
    INSERT INTO password_credentials (user_id,password_hash,created_at,updated_at)
      VALUES ('${userId}','${hash}','${now}','${now}');
    INSERT INTO workspaces (id,name,created_at,updated_at) VALUES
      ('demo-one','${domain} · Simulation','${now}','${now}'),
      ('demo-two','Autre espace · Simulation','${now}','${now}');
    INSERT INTO workspace_memberships (id,workspace_id,user_id,role,created_at) VALUES
      ('owner','demo-one','${userId}','owner','${now}'),
      ('member','demo-two','${userId}','member','${now}');
    INSERT INTO workspace_domains (id,workspace_id,domain,verification_status,created_at) VALUES
      ('domain-one','demo-one','${domain}','verified','${now}'),
      ('domain-two','demo-two','secondary.test','verified','${now}');
    INSERT INTO mailboxes (id,workspace_id,domain_id,address,created_at) VALUES
      ('box-one','demo-one','domain-one','${from}','${now}'),
      ('box-two','demo-two','domain-two','hello@secondary.test','${now}');
    INSERT INTO mailbox_access_grants (workspace_id,mailbox_id,user_id,created_at) VALUES
      ('demo-one','box-one','${userId}','${now}'),('demo-two','box-two','${userId}','${now}');
    ${external ? `
      UPDATE workspaces SET name='Courrier' WHERE id='demo-one';
      INSERT INTO platform_admins (user_id,created_at) VALUES ('${userId}','${now}');
      INSERT INTO workspace_memberships (id,workspace_id,user_id,role,created_at)
        VALUES ('other-owner','legacy-courrier-workspace','${userId}','owner','${new Date(Date.now() + 1000).toISOString()}');
      INSERT INTO workspace_domains (id,workspace_id,domain,verification_status,created_at)
        VALUES ('legacy-test','legacy-courrier-workspace','corpinot.cc','verified','${now}');
      INSERT INTO mailboxes (id,workspace_id,domain_id,address,created_at)
        VALUES ('box-legacy','legacy-courrier-workspace','legacy-test','${second}','${now}');
      INSERT INTO mailbox_access_grants (workspace_id,mailbox_id,user_id,created_at)
        VALUES ('legacy-courrier-workspace','box-legacy','${userId}','${now}');
    ` : `
      INSERT INTO mailbox_senders (mailbox_id,workspace_id,address,transport)
        VALUES ('box-one','demo-one','${from}','correspondence');
      INSERT INTO workspace_primary_senders (workspace_id,mailbox_id) VALUES ('demo-one','box-one');
    `}

    INSERT INTO messages (id,message_id,envelope_from,envelope_to,sender_name,sender_address,
      subject,received_at,text_body,raw_object_key,mailbox_domain,folder,screener_state)
    VALUES ('test-reception','<courrier-local@example.test>','${recipient}','${from}',
      'Courrier · Simulation','${recipient}','Test de réception · Simulation locale','${now}',
      'Bonjour Jérémie, ceci est un message fictif. Tu peux reprendre la réponse « Bien reçu. » sans envoyer de véritable e-mail.',
      'messages/local.eml','${domain}','Imbox','cleared');
    INSERT INTO drafts (id,reply_to_message_id,mailbox_domain,to_address,subject,text_body,
      created_at,updated_at,sender_mailbox_id,revision)
    VALUES ('draft-local','test-reception','${domain}','${recipient}',
      'Re: Test de réception · Simulation locale','Bien reçu.','${now}','${now}',NULL,'initial');
  `)
  for (const command of [
    ['migrations', 'apply', 'DB'],
    ['execute', 'DB', '--file', seed],
    ['execute', 'DB', '--file', path.join(root, 'scripts/lib', external ? 'provision-correspondence-test.sql' : 'local-outbox.sql')],
  ]) {
    execFileSync(process.execPath, [wrangler, 'd1', ...command, ...local], {
      cwd: folder, env, stdio: ['ignore', 'pipe', 'inherit'],
    })
  }
}

async function start() {
  const port = await localPort()
  const base = `http://127.0.0.1:${port}`
  server = spawn(process.execPath, [
    wrangler, 'dev', ...local, '--ip', '127.0.0.1', '--port', String(port),
    '--inspector-port', '0',
  ], { cwd: folder, env, stdio: ['ignore', 'inherit', 'inherit'] })

  for (let attempt = 0; attempt < 120; attempt++) {
    if (server.exitCode !== null || server.signalCode) throw new Error('Arrêt du Worker local.')
    const response = await fetch(`${base}/api/account/session`, {
      redirect: 'error', signal: AbortSignal.timeout(1500),
    }).catch(() => null)
    if (response?.status === 401) return base
    if (response && response.status >= 500) throw new Error(`Worker local : ${response.status}`)
    await delay(250)
  }
  throw new Error('Worker local indisponible.')
}

try {
  await prepare()
  const base = await start()
  if (check) {
    const { checkLocalMail } = await import('../tests/local-mail.integration.mjs')
    await checkLocalMail({ base, from, recipient, credentials, external })
  } else {
    console.log(`\nSimulation uniquement : ${base}/login\n${credentials.email} / ${credentials.password}`)
    if (external) console.log('Mode externe simulé, sans file : utilise uniquement des adresses fictives en .test.')
    console.log(`Destinataire fictif : ${recipient}. Ctrl+C pour arrêter et effacer la simulation.`)
    await new Promise(resolve => {
      process.once('SIGINT', resolve)
      process.once('SIGTERM', resolve)
      server.once('exit', resolve)
    })
  }
} finally {
  if (server && server.exitCode === null && !server.signalCode) {
    await new Promise(resolve => {
      server.once('exit', resolve)
      server.kill('SIGTERM')
    })
  }
  await rm(folder, { recursive: true, force: true })
}

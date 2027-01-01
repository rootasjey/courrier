import assert from 'node:assert/strict'
import { test } from 'node:test'
import { handleIncomingEmail } from '../server/utils/email-handler.ts'
import { ConcurrentD1, MemoryR2, makeBindings, makeMessage, rawEmail } from './fixtures/inbound-deliveries.ts'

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

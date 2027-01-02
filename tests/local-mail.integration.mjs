import assert from 'node:assert/strict'
import { setTimeout as delay } from 'node:timers/promises'

// Called only by scripts/local-mail.mjs with its freshly seeded Wrangler instance.
export async function checkLocalMail({ base, from, recipient, credentials, external }) {
  assert.match(base, /^http:\/\/127\.0\.0\.1:\d+$/u)
  assert.equal(recipient, 'contact@example.test')
  let cookie = ''

  async function request(route, method = 'GET', body, status = 200) {
    const headers = { origin: base, cookie }
    const form = body instanceof FormData
    if (body && !form) headers['content-type'] = 'application/json'
    const response = await fetch(base + route, {
      method, headers, body: form ? body : JSON.stringify(body), redirect: 'error',
      signal: AbortSignal.timeout(10_000),
    })
    const data = await response.json()
    assert.equal(response.status, status, `${method} ${route}: ${response.status} ${data?.statusMessage || ''}`)
    const session = response.headers.getSetCookie().find(value => value.startsWith('courrier-local-'))
    if (session) cookie = session.split(';')[0]
    return data
  }

  const explorer = '/cdn-cgi/local/explorer/api/local/email/sending'
  async function deliveries() {
    const response = await fetch(base + explorer, { redirect: 'error' })
    assert.equal(response.status, 200)
    return (await response.json()).result
  }

  const path = '/api/messages/test-reception'
  const choices = '/api/mailboxes/senders'
  const switchTo = workspaceId => request('/api/account/workspaces/active', 'PATCH', { workspaceId })
  const senderId = 'box-one'
  const identity = { senderId, senderAddress: from }

  assert.deepEqual(await deliveries(), [])
  await request('/api/auth/login', 'POST', credentials)
  const options = await request(choices)
  assert.deepEqual(options.senders, [{ id: senderId, address: from }])
  assert.equal(options.suggestedId, senderId)
  assert.equal((await request(choices + '?replyTo=test-reception')).suggestedId, senderId)

  const original = await request(path + '/draft')
  assert.equal(original.senderId, null)
  assert.equal(original.textBody, 'Bien reçu.')
  await request(path + '/send', 'POST', { ...identity, revision: original.revision }, 409)
  assert.equal((await request(path + '/draft')).revision, original.revision)
  const draft = await request(path + '/draft', 'PUT', {
    textBody: original.textBody, expectedRevision: original.revision, senderId,
  })

  await switchTo('demo-two')
  assert.deepEqual((await request(choices)).senders, [])
  await request(choices + '?replyTo=test-reception', 'GET', undefined, 404)
  await request('/api/outgoing-drafts', 'POST', { senderId, to: recipient }, 403)
  await switchTo('demo-one')
  const reopened = await request(path + '/draft')
  assert.equal(reopened.senderId, senderId)
  assert.equal(reopened.revision, draft.revision)
  assert.equal(reopened.textBody, original.textBody)
  assert.deepEqual(await deliveries(), [])
  console.log('PASS: sender selection, explicit save and workspace isolation')

  if (external) {
    assert.equal((await request('/api/account/session')).undoSend, false)
    assert.equal(options.primaryLocked, true)
    const reply = await request(path + '/send', 'POST', { ...identity, revision: reopened.revision })
    const thread = await request('/api/messages')
    assert.equal(thread.find(mail => mail.id === reply.id).threadId, 'test-reception')

    await switchTo('legacy-courrier-workspace')
    const second = { senderId: 'box-legacy', senderAddress: 'jeremie@corpinot.cc' }
    assert.deepEqual((await request(choices)).senders, [{ id: second.senderId, address: second.senderAddress }])
    await request('/api/outgoing-drafts', 'POST', { senderId, to: recipient }, 403)
    const outgoing = await request('/api/outgoing-drafts', 'POST', {
      senderId: second.senderId, to: 'client@example.test', cc: 'copy@example.test', bcc: 'private@example.test',
      subject: 'Test local externe',
      content: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Test' }] }] },
    })
    const send = '/api/outgoing-drafts/' + outgoing.id + '/send'
    const confirmation = { ...second, revision: outgoing.revision, attachmentIds: [] }
    await request(send, 'POST', { ...confirmation, senderAddress: from }, 409)
    await request(send, 'POST', confirmation)
    const sent = await deliveries()
    assert.equal(sent.length, 2)
    const answer = sent.find(mail => mail.subject.startsWith('Re:'))
    assert.equal(answer.from, `"Courrier" <${from}>`)
    assert.deepEqual(answer.to, [recipient])
    assert.equal(answer.headers['In-Reply-To'], '<courrier-local@example.test>')
    const fresh = sent.find(mail => mail.subject === 'Test local externe')
    assert.equal(fresh.from, `"Courrier" <${second.senderAddress}>`)
    assert.deepEqual(fresh.to, ['client@example.test'])
    assert.deepEqual(fresh.cc, ['copy@example.test'])
    assert.deepEqual(fresh.bcc, ['private@example.test'])
    console.log('PASS: owner-only external simulation, one reply and one new message with Cc/Bcc')
    return
  }

  const review = { ...identity, revision: reopened.revision, delayed: true }
  await request(path + '/send', 'POST', { ...review, senderAddress: 'hello@secondary.test' }, 409)
  const first = await request(path + '/send', 'POST', review)
  assert.ok(first.jobId)
  const statusUrl = ticket => '/api/outbox/' + ticket.jobId
  await request(path + '/send', 'POST', review, 409)
  await switchTo('demo-two')
  await request(statusUrl(first), 'GET', undefined, 404)
  await request(statusUrl(first), 'DELETE', undefined, 404)
  await switchTo('demo-one')
  assert.equal((await request(statusUrl(first), 'DELETE')).state, 'cancelled')
  const restored = await request(path + '/draft')
  assert.equal(restored.textBody, original.textBody)
  assert.equal(restored.senderId, senderId)
  assert.equal(restored.revision, first.jobId)
  await request(path + '/send', 'POST', review, 409)

  const outgoing = await request('/api/outgoing-drafts', 'POST', {
    to: recipient,
    subject: 'Nouveau message local',
    content: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Bonjour' }] }] },
  })
  assert.equal(outgoing.senderId, senderId)
  const url = '/api/outgoing-drafts/' + outgoing.id
  const contents = 'Simulation'
  const form = new FormData()
  form.append('file', new Blob([contents], { type: 'text/plain' }), 'preuve.txt')
  const attachment = await request(url + '/attachments', 'POST', form)
  const loaded = await request(url)
  assert.equal(loaded.senderId, senderId)
  assert.equal(loaded.attachments[0].id, attachment.id)
  const initialSend = await request(url + '/send', 'POST', {
    ...identity, revision: loaded.revision, delayed: true, attachmentIds: [attachment.id],
  })
  await request(url + '/attachments/' + attachment.id, 'DELETE', undefined, 409)
  assert.equal((await request(statusUrl(initialSend), 'DELETE')).state, 'cancelled')
  const savedAgain = await request(url)
  assert.equal(savedAgain.status, 'draft')
  assert.equal(savedAgain.attachments[0].id, attachment.id)
  assert.equal(savedAgain.to, recipient)
  assert.equal(savedAgain.subject, loaded.subject)
  assert.deepEqual(savedAgain.content, loaded.content)
  assert.deepEqual(await deliveries(), [])
  console.log('PASS: cancellation restores both drafts and preserves attachments')

  const started = Date.now()
  const pendingReply = await request(path + '/send', 'POST', { ...review, revision: restored.revision })
  const pendingMessage = await request(url + '/send', 'POST', {
    ...identity, revision: savedAgain.revision, delayed: true, attachmentIds: [attachment.id],
  })
  assert.ok(pendingReply.dueAt >= started + 10_000)
  // The client is idle. No callback or polling request triggers delivery.
  await delay(7000)
  assert.deepEqual(await deliveries(), [])
  await delay(4700)
  for (let attempt = 0; attempt < 20 && (await deliveries()).length < 2; attempt++) await delay(250)
  const replyState = await request(statusUrl(pendingReply))
  const messageState = await request(statusUrl(pendingMessage))
  assert.equal(replyState.state, 'sent')
  assert.equal(messageState.state, 'sent')
  await request(statusUrl(pendingReply), 'DELETE', undefined, 409)
  const reply = replyState.result
  const message = messageState.result

  const sent = await deliveries()
  assert.equal(sent.length, 2)
  for (const mail of sent) {
    assert.equal(mail.from, `"Courrier" <${from}>`)
    assert.deepEqual(mail.to, [recipient])
  }
  const response = sent.find(mail => mail.subject.startsWith('Re:'))
  assert.ok(Date.parse(response.sentAt) >= pendingReply.dueAt)
  assert.equal(response.headers['In-Reply-To'], '<courrier-local@example.test>')
  assert.equal(response.headers.References, '<courrier-local@example.test>')
  const fresh = sent.find(mail => mail.subject === 'Nouveau message local')
  assert.ok(Date.parse(fresh.sentAt) >= pendingMessage.dueAt)
  assert.equal(fresh.subject, 'Nouveau message local')
  assert.equal(fresh.attachments[0].filename, 'preuve.txt')
  // The simulator measures the builder's base64 string, not the original bytes.
  assert.equal(fresh.attachments[0].size, Buffer.from(contents).toString('base64').length)
  const archive = await request('/api/messages')
  const saved = archive.find(mail => mail.id === message.id)
  assert.equal(saved.mailboxAddress, from)
  assert.equal(archive.find(mail => mail.id === reply.id).threadId, 'test-reception')
  const file = saved.attachments[0]
  assert.equal(file.sizeBytes, Buffer.byteLength(contents))
  const download = await fetch(base + '/api/attachments/' + encodeURIComponent(file.id), {
    headers: { cookie }, redirect: 'error',
  })
  assert.equal(download.status, 200)
  assert.equal(await download.text(), contents)
  console.log('PASS: two simulated deliveries, reply threading, attachment, no duplicates')
}

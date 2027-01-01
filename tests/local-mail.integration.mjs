import assert from 'node:assert/strict'

// Called only by scripts/local-mail.mjs with its freshly seeded Wrangler instance.
export async function checkLocalMail({ base, from, recipient, credentials }) {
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

  const review = { ...identity, revision: reopened.revision }
  await request(path + '/send', 'POST', { ...review, senderAddress: 'hello@secondary.test' }, 409)
  const reply = await request(path + '/send', 'POST', review)
  await request(path + '/send', 'POST', review, 404)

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
  const message = await request(url + '/send', 'POST', {
    ...identity, revision: loaded.revision, attachmentIds: [attachment.id],
  })

  const sent = await deliveries()
  assert.equal(sent.length, 2)
  for (const mail of sent) {
    assert.equal(mail.from, `"Courrier" <${from}>`)
    assert.deepEqual(mail.to, [recipient])
  }
  const response = sent.find(mail => mail.messageId === reply.messageId)
  assert.equal(response.headers['In-Reply-To'], '<courrier-local@example.test>')
  assert.equal(response.headers.References, '<courrier-local@example.test>')
  const fresh = sent.find(mail => mail.messageId === message.messageId)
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

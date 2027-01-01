
export async function runMailboxScopeChecks(context) {
  const {
    assert,
    check,
    path,
    request,
    root,
    persistPath,
    configPath,
    protectedApiRoutes,
    checkMailWriteUiInChromium,
    envPath,
  } = context

  const { state } = context

  await check('member sees only explicitly granted mailbox messages and drafts', async () => {
    const messages = await request('/api/messages', { cookie: state.memberCookie })
    assert.equal(messages.response.status, 200, JSON.stringify(messages.data))
    assert.deepEqual(messages.data.map(value => value.id), ['message-a1'])

    const drafts = await request('/api/outgoing-drafts', { cookie: state.memberCookie })
    assert.equal(drafts.response.status, 200, JSON.stringify(drafts.data))
    assert.deepEqual(drafts.data.map(value => value.id), ['draft-a1'])
  })

  await check('member with mail.write can create a draft without sending it', async () => {
    const created = await request('/api/outgoing-drafts', {
      method: 'POST',
      cookie: state.memberCookie,
      body: { to: 'recipient@example.test', subject: 'Local draft permission check' },
    })

    assert.equal(created.response.status, 200, JSON.stringify(created.data))
    assert.equal(created.data.status, 'draft')
    assert.equal(created.data.subject, 'Local draft permission check')

    assert.deepEqual((await request(`/api/outgoing-drafts/${encodeURIComponent(created.data.id)}`, {
      method: 'DELETE', cookie: state.memberCookie,
    })).data, { deleted: true })
  })

  await check('workspace senders respect grants, default, reply envelope and explicit draft choice', async () => {
    const cookie = state.memberCookie
    const get = await request('/api/mailboxes/senders', { cookie })
    assert.equal(get.response.status, 200, JSON.stringify(get.data))
    assert.equal(get.data.suggestedId, 'mailbox-sender')
    assert.deepEqual(get.data.senders.map(row => row.address), ['other@alpha.test', 'inbox@alpha.test'])
    assert.equal((await request('/api/mailboxes/senders?replyTo=message-a1', { cookie })).data.suggestedId, 'mailbox-a1')
    assert.equal((await request('/api/mailboxes/senders?replyTo=message-b1', { cookie })).response.status, 404)
    assert.equal((await request('/api/workspace/primary-sender', { method: 'PUT', cookie, body: { senderId: 'mailbox-a1' } })).response.status, 403)

    const create = await request('/api/outgoing-drafts', { method: 'POST', cookie, body: { subject: 'Test' } })
    assert.equal(create.data.senderId, 'mailbox-sender')
    const draftUrl = '/api/outgoing-drafts/' + create.data.id
    const body = { expectedRevision: create.data.revision, subject: 'Test', to: '', content: { type: 'doc', content: [] }, senderId: 'mailbox-a1' }
    assert.equal((await request(draftUrl, { method: 'PATCH', cookie, body })).response.status, 200)
    assert.equal((await request(draftUrl, { cookie })).data.senderId, 'mailbox-a1')
    for (const senderId of ['mailbox-b1', 'mailbox-a2', 'courrier-test@verbatims.cc']) {
      assert.equal((await request('/api/outgoing-drafts', { method: 'POST', cookie, body: { senderId } })).response.status, 403)
      assert.equal((await request(draftUrl, { method: 'PATCH', cookie, body: { ...body, senderId } })).response.status, 403)
      assert.equal((await request('/api/messages/message-a1/draft', { method: 'PUT', cookie, body: { textBody: 'Test', senderId } })).response.status, 403)
    }
    await request(draftUrl, { method: 'DELETE', cookie })
  })

  await check('simultaneous reply saves cannot take another editor’s revision or overwrite a newer draft', async () => {
    const cookie = state.memberCookie
    const route = '/api/messages/message-a1/draft'
    const save = (textBody, expectedRevision = null) => request(route, {
      method: 'PUT', cookie, body: { textBody, senderId: 'mailbox-a1', expectedRevision },
    })
    const initial = await save('Version 1')
    assert.equal(initial.response.status, 200, JSON.stringify(initial.data))
    const [left, right] = await Promise.all([save('A', initial.data.revision), save('B', initial.data.revision)])
    assert.deepEqual([left.response.status, right.response.status].sort(), [200, 409])
    const winner = left.response.status === 200 ? left : right
    assert.notEqual(winner.data.revision, initial.data.revision)
    assert.equal(winner.data.textBody, winner === left ? 'A' : 'B')
    const latest = (await request(route, { cookie })).data
    assert.equal(latest.revision, winner.data.revision)
    assert.equal(latest.textBody, winner.data.textBody)
    assert.equal((await save('Unexpected new insert')).response.status, 409)
  })

  await check('mail export contains only messages from explicitly granted mailboxes', async () => {
    const result = await request('/api/export', { cookie: state.memberCookie, readBody: false })
    assert.equal(result.response.status, 200)
    assert.match(result.response.headers.get('content-type') || '', /application\/zip/)

    const archive = new TextDecoder().decode(await result.response.arrayBuffer())
    assert.match(archive, /messages\/message-a1\.eml/)
    assert.match(archive, /VISIBLE_EXPORT_FIXTURE/)
    assert.doesNotMatch(archive, /message-a2|message-b1|HIDDEN_MAILBOX_EXPORT_FIXTURE|OTHER_WORKSPACE_EXPORT_FIXTURE/)
  })

  await check('mailbox grants protect search, message mutations, and stored attachments by object id', async () => {
    const search = await request('/api/search?q=hiddenneedle', { cookie: state.memberCookie })
    assert.equal(search.response.status, 200, JSON.stringify(search.data))
    assert.deepEqual(search.data.results, [])
    assert.equal(search.data.total, 0)

    const hiddenMessage = await request('/api/messages/message-a2/folder', {
      method: 'PATCH', cookie: state.memberCookie, body: { folder: 'Paper Trail' },
    })

    const otherWorkspaceMessage = await request('/api/messages/message-b1/folder', {
      method: 'PATCH', cookie: state.memberCookie, body: { folder: 'Paper Trail' },
    })

    assert.equal(hiddenMessage.response.status, 404)
    assert.equal(otherWorkspaceMessage.response.status, 404)

    const hiddenAttachment = await request('/api/attachments/attachment-a2', { cookie: state.memberCookie })
    const otherWorkspaceAttachment = await request('/api/attachments/attachment-b1', { cookie: state.memberCookie })
    assert.equal(hiddenAttachment.response.status, 404)
    assert.equal(otherWorkspaceAttachment.response.status, 404)

    assert.equal((await request('/api/outgoing-drafts/draft-a2', { cookie: state.memberCookie })).response.status, 404)
    assert.equal((await request('/api/outgoing-drafts/draft-b1', { cookie: state.memberCookie })).response.status, 404)

    const hiddenInlineImage = await request('/api/outgoing-drafts/draft-a2/attachments/draft-attachment-a2/content', { cookie: state.memberCookie })
    assert.equal(hiddenInlineImage.response.status, 404)
  })

  await check('hidden ids cannot mutate drafts, replies, attachments, or bulk actions; sending requires its mailbox grant', async () => {
    const content = { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'attempted change' }] }] }

    const hiddenDraftPatch = await request('/api/outgoing-drafts/draft-a2', {
      method: 'PATCH', cookie: state.memberCookie,
      body: { to: 'recipient@example.test', subject: 'Changed', content },
    })

    assert.equal(hiddenDraftPatch.response.status, 404)
    assert.deepEqual((await request('/api/outgoing-drafts/draft-a2', { method: 'DELETE', cookie: state.memberCookie })).data, { deleted: false })
    assert.equal((await request('/api/outgoing-drafts/draft-a2/attachments', { method: 'POST', cookie: state.memberCookie })).response.status, 404)

    assert.deepEqual((await request('/api/outgoing-drafts/draft-a2/attachments/draft-attachment-a2', {
      method: 'DELETE', cookie: state.memberCookie,
    })).data, { deleted: false })

    const deniedSend = await request('/api/outgoing-drafts/draft-a1/send', {
      method: 'POST', cookie: state.memberCookie,
      body: { senderId: 'mailbox-a2', senderAddress: 'hidden@alpha.test', revision: 'v1', attachmentIds: [] },
    })
    assert.equal(deniedSend.response.status, 403)

    const hiddenReply = await request('/api/messages/message-a2/draft', { cookie: state.memberCookie })
    assert.equal(hiddenReply.response.status, 204)

    assert.equal((await request('/api/messages/message-a2/draft', {
      method: 'PUT', cookie: state.memberCookie, body: { textBody: 'attempted reply' },
    })).response.status, 404)

    const hiddenBulkAction = await request('/api/threads/bulk-action', {
      method: 'PATCH', cookie: state.memberCookie,
      body: { threadIds: ['message-a2'], source: 'Imbox', action: 'mark-seen' },
    })

    assert.equal(hiddenBulkAction.response.status, 404)
  })

  await check('member cannot access platform admin endpoints', async () => {
    assert.equal((await request('/api/admin/overview', { cookie: state.memberCookie })).response.status, 403)
  })

  await check('same-site mutation rejects a missing Origin header', async () => {
    const result = await request('/api/account/workspaces/active', {
      method: 'PATCH', cookie: state.memberCookie, withOrigin: false,
      body: { workspaceId: 'workspace-two' },
    })

    assert.equal(result.response.status, 403)
  })

  await check('membership switch scopes mail to the selected workspace', async () => {
    const switched = await request('/api/account/workspaces/active', {
      method: 'PATCH', cookie: state.memberCookie, body: { workspaceId: 'workspace-two' },
    })

    assert.equal(switched.response.status, 200, JSON.stringify(switched.data))
    state.memberCookie = switched.cookie
    assert.equal(switched.data.activeWorkspaceId, 'workspace-two')
    assert.deepEqual((await request('/api/messages', { cookie: state.memberCookie })).data, [])
    assert.deepEqual((await request('/api/outgoing-drafts', { cookie: state.memberCookie })).data, [])
    assert.equal((await request('/api/outgoing-drafts/draft-b1', { cookie: state.memberCookie })).response.status, 404)
  })

  await check('switching back restores only the granted mailbox scope', async () => {
    const switched = await request('/api/account/workspaces/active', {
      method: 'PATCH', cookie: state.memberCookie, body: { workspaceId: 'workspace-one' },
    })

    assert.equal(switched.response.status, 200)
    state.memberCookie = switched.cookie
    assert.deepEqual((await request('/api/messages', { cookie: state.memberCookie })).data.map(value => value.id), ['message-a1'])
  })

  state.viewerCookie = ''

  await check('viewer role can read but cannot classify messages', async () => {
    const login = await request('/api/auth/login', {
      method: 'POST',
      body: { email: 'viewer@example.test', password: 'local-test-viewer-password-001' },
    })

    assert.equal(login.response.status, 200)
    state.viewerCookie = login.cookie

    const messages = await request('/api/messages', { cookie: state.viewerCookie })
    assert.equal(messages.response.status, 200)
    assert.deepEqual(messages.data.map(value => value.id), ['message-a1'])

    const mutation = await request('/api/messages/message-a1/folder', {
      method: 'PATCH', cookie: state.viewerCookie, body: { folder: 'Paper Trail' },
    })

    assert.equal(mutation.response.status, 403)
    assert.equal((await request('/api/export', { cookie: state.viewerCookie })).response.status, 403)
  })

  await check('viewer read and write permissions are enforced across every API route', async () => {
    const routes = await protectedApiRoutes(path.join(root, 'server/api'))

    const readableRoutes = routes.filter(({ method, path: route }) => method === 'GET'
      && route !== '/api/export'
      && route !== '/api/mailboxes/senders'
      && !route.startsWith('/api/outbox/')
      && route !== '/api/workspace/management'
      && route !== '/api/workspace/mailbox-access'
      && route !== '/api/account/passkeys'
      && !route.startsWith('/api/admin/'))

    for (const { path: route } of readableRoutes) {
      const result = await request(route, { cookie: state.viewerCookie })
      assert.notEqual(result.response.status, 401, `Viewer could not authenticate for GET ${route}.`)
      assert.notEqual(result.response.status, 403, `Viewer was unexpectedly denied read access to GET ${route}.`)
    }

    assert.equal((await request('/api/mailboxes/senders', { cookie: state.viewerCookie })).response.status, 403)
    for (const { path: route } of routes.filter(r => r.method === 'GET' && r.path.startsWith('/api/outbox/'))) {
      assert.equal((await request(route, { cookie: state.viewerCookie })).response.status, 403)
    }
    assert.equal((await request('/api/workspace/management', { cookie: state.viewerCookie })).response.status, 403)
    assert.equal((await request('/api/workspace/mailbox-access', { cookie: state.viewerCookie })).response.status, 403)

    const writeRoutes = routes.filter(({ method, path: route }) => ['POST', 'PUT', 'PATCH', 'DELETE'].includes(method)
      && !/^\/api\/(?:account|profile|auth|dev|invitations)(?:\/|$)/.test(route))

    for (const { method, path: route } of writeRoutes) {
      const result = await request(route, {
        method,
        cookie: state.viewerCookie,
        body: ['POST', 'PUT', 'PATCH'].includes(method) ? {} : undefined,
      })

      assert.equal(result.response.status, 403, `Viewer was not denied ${method} ${route}.`)
    }

    assert.equal((await request('/api/admin/overview', { cookie: state.viewerCookie })).response.status, 403)
    console.log(`  Covered ${readableRoutes.length} viewer reads and ${writeRoutes.length} denied writes.`)
  })

  await check('authenticated viewer and member mail UI permissions work in Chromium', async () => {
    return checkMailWriteUiInChromium(state.memberCookie, state.viewerCookie, configPath, persistPath, envPath)
  })

  await check('workspace administrators can inspect only their mailbox grants, not platform administration', async () => {
    const login = await request('/api/auth/login', {
      method: 'POST',
      body: { email: 'workspace-admin@example.test', password: 'local-test-workspace-admin-password-001' },
    })

    assert.equal(login.response.status, 200)

    const mailboxAccess = await request('/api/workspace/mailbox-access', { cookie: login.cookie })

    assert.equal(mailboxAccess.response.status, 200)
    assert.ok(mailboxAccess.data.mailboxes.every(mailbox => mailbox.workspace_id === undefined))
    assert.deepEqual(mailboxAccess.data.mailboxes.map(mailbox => mailbox.id), ['mailbox-b1'])
    assert.equal((await request('/api/admin/platform-admins', { cookie: login.cookie })).response.status, 403)

    assert.equal((await request('/api/admin/platform-admins', {
      method: 'POST', cookie: login.cookie, body: { userId: '00000000-0000-4000-8000-000000000103' },
    })).response.status, 403)

    assert.equal((await request('/api/admin/platform-admins/00000000-0000-4000-8000-000000000101', {
      method: 'DELETE', cookie: login.cookie,
    })).response.status, 403)
  })

  await check('domain-wide mail metadata is hidden from partial mailbox grants', async () => {
    const visible = await request('/api/messages', { cookie: state.memberCookie })
    assert.equal(visible.response.status, 200)

    const message = visible.data.find(value => value.id === 'message-a1')
    assert.ok(message)
    assert.equal(message.threadSubject, null)
    assert.equal(message.hasSenderRule, false)
    assert.equal(message.senderRuleFolder, null)

    const titleMutation = await request('/api/threads/message-a1/subject', {
      method: 'PATCH', cookie: state.memberCookie, body: { subject: 'Unauthorized title' },
    })

    const ruleMutation = await request('/api/messages/message-a1/sender-rule', {
      method: 'PUT', cookie: state.memberCookie, body: { folder: 'Paper Trail' },
    })

    assert.equal(titleMutation.response.status, 404)
    assert.equal(ruleMutation.response.status, 404)
  })
}

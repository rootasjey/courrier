
export async function runAdministrationChecks(context) {
  const {
    assert,
    check,
    createHash,
    path,
    process,
    request,
    root,
    run,
    temporaryDirectory,
    writeFile,
  } = context

  const { state } = context

  const adminLogin = await request('/api/auth/login', {
    method: 'POST',
    body: { email: 'admin@example.test', password: 'local-test-admin-password-001' },
  })

  assert.equal(adminLogin.response.status, 200, JSON.stringify(adminLogin.data))
  state.adminPasswordLoginCookie = adminLogin.cookie
  state.adminCookie = adminLogin.cookie

  await check('platform administrators can exist without mailbox or workspace access', async () => {
    const login = await request('/api/auth/login', {
      method: 'POST',
      body: { email: 'platform-only-admin@example.test', password: 'local-test-platform-only-admin-password-001' },
    })
    assert.equal(login.response.status, 200, JSON.stringify(login.data))

    const session = await request('/api/account/session', { cookie: login.cookie })
    assert.equal(session.response.status, 200)
    assert.equal(session.data.isPlatformAdmin, true)
    assert.equal(session.data.activeWorkspaceId, null)
    assert.equal(session.data.requiresAdminMfa, true)
    assert.equal(session.data.adminMfaConfigured, false)

    const workspaces = await request('/api/account/workspaces', { cookie: login.cookie })
    assert.equal(workspaces.response.status, 200)
    assert.deepEqual(workspaces.data.workspaces, [])
    assert.notEqual((await request('/api/messages', { cookie: login.cookie })).response.status, 200)
    assert.equal((await request('/api/admin/overview', { cookie: login.cookie })).response.status, 403)

    const setup = await request('/api/account/passkeys/register/options', {
      method: 'POST', cookie: login.cookie,
      body: { label: 'Platform-only first key', password: 'local-test-platform-only-admin-password-001' },
    })

    assert.equal(setup.response.status, 200, JSON.stringify(setup.data))
    assert.ok(setup.data.options.challenge)
  })
  await check('platform administrators without a configured factor are denied administration', async () => {
    const session = await request('/api/account/session', { cookie: state.adminCookie })
    assert.equal(session.response.status, 200)
    assert.equal(session.data.requiresAdminMfa, true)
    assert.equal(session.data.adminMfaConfigured, false)
    assert.equal(session.data.adminMfaVerified, false)
    const primaryChange = await request('/api/workspace/primary-sender', {
      method: 'PUT', cookie: state.adminCookie, body: { senderId: 'mailbox-a1' },
    })
    assert.equal(primaryChange.response.status, 403)
    assert.equal(primaryChange.data.data?.code ?? primaryChange.data.code, 'mfa_required')
    assert.equal((await request('/api/admin/overview', { cookie: state.adminCookie })).response.status, 403)
    assert.equal((await request('/api/admin/platform-admins', { cookie: state.adminCookie })).response.status, 403)
  })

  let firstFactorAttemptId = ''

  await check('first passkey enrollment requires password confirmation', async () => {
    const missingPassword = await request('/api/account/passkeys/register/options', {
      method: 'POST', cookie: state.adminCookie, body: { label: 'First local key', password: '' },
    })

    assert.equal(missingPassword.response.status, 400)

    const authorized = await request('/api/account/passkeys/register/options', {
      method: 'POST', cookie: state.adminCookie,
      body: { label: 'First local key', password: 'local-test-admin-password-001' },
    })

    assert.equal(authorized.response.status, 200, JSON.stringify(authorized.data))
    assert.ok(authorized.data.options.challenge)
    assert.ok(authorized.data.attemptId)
    firstFactorAttemptId = authorized.data.attemptId
  })

  const adminBootstrapCode = '0A1B-2C3D-4E5F-6071-8293-A4B5-C6D7-E8F9'
  const adminBootstrapHash = createHash('sha256').update(adminBootstrapCode.replaceAll('-', '')).digest('hex')

  state.adminRecoveryCode = '8F65-E1B0-1324-6C77-D99A-00A2-B3F1-4D5C'
  const adminRecoveryHash = createHash('sha256').update(state.adminRecoveryCode.replaceAll('-', '')).digest('hex')

  state.secondAdminRecoveryCode = '1A2B-3C4D-5E6F-7081-92A3-B4C5-D6E7-F809'
  const secondAdminRecoveryHash = createHash('sha256').update(state.secondAdminRecoveryCode.replaceAll('-', '')).digest('hex')
  const bootstrapSeedPath = path.join(temporaryDirectory, 'admin-bootstrap-mfa-seed.sql')

  await writeFile(bootstrapSeedPath, `
    INSERT INTO auth_mfa_recovery_codes (id,user_id,code_hash,created_at)
    VALUES ('local-admin-bootstrap','00000000-0000-4000-8000-000000000101','${adminBootstrapHash}',datetime('now')),
      ('local-admin-recovery','00000000-0000-4000-8000-000000000101','${adminRecoveryHash}',datetime('now')),
      ('local-admin-recovery-second','00000000-0000-4000-8000-000000000101','${secondAdminRecoveryHash}',datetime('now'));
  `)

  run(process.execPath, [
    path.join(root, 'node_modules/wrangler/bin/wrangler.js'),
    'd1', 'execute', 'DB', '--local', '--persist-to', path.join(temporaryDirectory, 'state'),
    '--config', path.join(temporaryDirectory, 'wrangler.jsonc'), '--file', bootstrapSeedPath,
  ])

  await check('configured platform administrators still need a fresh security check', async () => {
    const session = await request('/api/account/session', { cookie: state.adminCookie })
    assert.equal(session.data.adminMfaConfigured, true)
    assert.equal(session.data.adminMfaVerified, false)
    assert.equal((await request('/api/admin/overview', { cookie: state.adminCookie })).response.status, 403)
  })

  await check('passkey enrollment requires step-up when only recovery codes are configured', async () => {
    const result = await request('/api/account/passkeys/register/verify', {
      method: 'POST', cookie: state.adminCookie, body: { attemptId: firstFactorAttemptId, response: {} },
    })

    assert.equal(result.response.status, 403)
    assert.match(result.data.statusMessage, /facteur de sécurité existant/u)
  })

  const bootstrapVerification = await request('/api/account/passkeys/authentication/verify', {
    method: 'POST', cookie: state.adminCookie, body: { recoveryCode: adminBootstrapCode },
  })

  assert.equal(bootstrapVerification.response.status, 200, JSON.stringify(bootstrapVerification.data))
  state.adminCookie = bootstrapVerification.cookie

  await check('a verified owner can select only an authorized primary sender within the active workspace', async () => {
    const cookie = state.adminCookie
    const update = senderId => request('/api/workspace/primary-sender', { cookie, method: 'PUT', body: { senderId } })
    assert.equal((await update('mailbox-b1')).response.status, 403)
    assert.equal((await update('mailbox-a1')).response.status, 200)
    assert.equal((await request('/api/mailboxes/senders', { cookie: state.memberCookie })).data.suggestedId, 'mailbox-a1')
    assert.equal((await update('mailbox-sender')).response.status, 200)
  })

  await check('full-domain mailbox grants expose the shared sender rule and thread title', async () => {
    const messages = await request('/api/messages', { cookie: state.adminCookie })
    assert.equal(messages.response.status, 200)

    const message = messages.data.find(value => value.id === 'message-a1')
    assert.ok(message)
    assert.equal(message.threadSubject, 'Domain-wide private title')
    assert.equal(message.hasSenderRule, true)
    assert.equal(message.senderRuleFolder, 'The Feed')

    const hiddenDraft = await request('/api/outgoing-drafts/draft-a2', { cookie: state.adminCookie })
    assert.equal(hiddenDraft.response.status, 200)
    assert.equal(hiddenDraft.data.subject, 'Hidden draft')
    assert.deepEqual(hiddenDraft.data.attachments.map(attachment => attachment.id), ['draft-attachment-a2'])

    const hiddenMessage = messages.data.find(value => value.id === 'message-a2')
    assert.ok(hiddenMessage)
    assert.equal(hiddenMessage.isRead, false)
  })

  await check('platform admin can inspect the console without Access headers', async () => {
    const overview = await request('/api/admin/overview', { cookie: state.adminCookie })

    assert.equal(overview.response.status, 200, JSON.stringify(overview.data))
    assert.match(overview.response.headers.get('cache-control') || '', /private.*no-store/)
    assert.deepEqual(Object.keys(overview.data.cloudflareTokens).sort(), ['readConfigured', 'writeConfigured'])
    assert.equal(typeof overview.data.cloudflareTokens.readConfigured, 'boolean')
    assert.equal(typeof overview.data.cloudflareTokens.writeConfigured, 'boolean')

    assert.ok(overview.data.audit.some(value => value.action === 'account.password_reset'))
    assert.ok(overview.data.audit.some(value => value.action === 'platform_admin.resource_read' && value.target_id === 'overview'))
  })

  await check('workspace owners can inspect members and only update memberships in their active workspace', async () => {
    const management = await request('/api/workspace/management', { cookie: state.adminCookie })
    assert.equal(management.response.status, 200, JSON.stringify(management.data))
    assert.equal(management.data.workspace.role, 'owner')
    assert.ok(management.data.members.some(value => value.id === '00000000-0000-4000-8000-000000000201' && value.role === 'viewer'))

    const membershipId = '00000000-0000-4000-8000-000000000201'
    const changeRole = await request(`/api/workspace/memberships/${membershipId}`, {
      method: 'PATCH', cookie: state.adminCookie, body: { role: 'member' },
    })

    assert.equal(changeRole.response.status, 200, JSON.stringify(changeRole.data))
    assert.equal(changeRole.data.role, 'member')

    const suspend = await request(`/api/workspace/memberships/${membershipId}`, {
      method: 'PATCH', cookie: state.adminCookie, body: { status: 'suspended' },
    })

    assert.equal(suspend.response.status, 200, JSON.stringify(suspend.data))
    assert.equal((await request('/api/messages', { cookie: state.viewerCookie })).response.status, 401)

    const reactivate = await request(`/api/workspace/memberships/${membershipId}`, {
      method: 'PATCH', cookie: state.adminCookie, body: { status: 'active' },
    })

    assert.equal(reactivate.response.status, 200, JSON.stringify(reactivate.data))
    assert.deepEqual((await request('/api/messages', { cookie: state.viewerCookie })).data, [])
  })

  await check('mailbox creation is restricted to platform admins and verified domains', async () => {
    const payload = {
      domainId: 'domain-alpha',
      localPart: 'Support.Team',
      userIds: ['00000000-0000-4000-8000-000000000101', '00000000-0000-4000-8000-000000000102'],
    }

    const forbidden = await request('/api/admin/mailboxes', { method: 'POST', cookie: state.memberCookie, body: payload })
    assert.equal(forbidden.response.status, 403)

    const created = await request('/api/admin/mailboxes', { method: 'POST', cookie: state.adminCookie, body: payload })
    assert.equal(created.response.status, 201, JSON.stringify(created.data))
    assert.equal(created.data.address, 'support.team@alpha.test')
    assert.equal(created.data.grantedUserIds.length, 2)

    const unverifiedDomain = await request('/api/admin/mailboxes', {
      method: 'POST', cookie: state.adminCookie,
      body: { domainId: 'domain-pending', localPart: 'not-ready', userIds: ['00000000-0000-4000-8000-000000000101'] },
    })

    assert.equal(unverifiedDomain.response.status, 404)

    const mailboxAccessState = await request('/api/admin/mailbox-access', { cookie: state.adminCookie })
    const mailbox = mailboxAccessState.data.mailboxes.find(value => value.id === created.data.mailboxId)

    assert.ok(mailbox)
    assert.deepEqual(new Set(mailboxAccessState.data.grants.filter(value => value.mailbox_id === created.data.mailboxId).map(value => value.user_id)), new Set(payload.userIds))

    const duplicate = await request('/api/admin/mailboxes', { method: 'POST', cookie: state.adminCookie, body: payload })
    assert.equal(duplicate.response.status, 409)

    const crossWorkspace = await request('/api/admin/mailboxes', {
      method: 'POST', cookie: state.adminCookie,
      body: { domainId: 'domain-alpha', localPart: 'outside', userIds: ['00000000-0000-4000-8000-000000000104'] },
    })

    assert.equal(crossWorkspace.response.status, 400)
    const audit = await request('/api/admin/overview', { cookie: state.adminCookie })
    assert.ok(audit.data.audit.some(value => value.action === 'workspace_mailbox.created' && value.target_id === created.data.mailboxId))
  })

  await check('archived mailboxes retain their records but hide messages from account access', async () => {
    const messages = await request('/api/messages', { cookie: state.memberCookie })
    assert.equal(messages.response.status, 200, JSON.stringify(messages.data))
    assert.ok(!messages.data.some(value => value.id === 'message-archived'))

    const mailboxes = await request('/api/admin/mailboxes', { cookie: state.adminCookie })
    assert.equal(mailboxes.response.status, 200, JSON.stringify(mailboxes.data))
    assert.equal(mailboxes.data.mailboxes.find(value => value.id === 'mailbox-archived')?.status, 'archived')
  })

  await check('domain readiness checks are admin-only and require domain verification', async () => {
    const forbidden = await request('/api/admin/domains/domain-alpha/readiness', { cookie: state.memberCookie })
    assert.equal(forbidden.response.status, 403)

    const pending = await request('/api/admin/domains/domain-pending/readiness', { cookie: state.adminCookie })
    assert.equal(pending.response.status, 409)
  })

  await check('pending domains can be added, challenged, and removed with audit history', async () => {
    const created = await request('/api/admin/domains', {
      method: 'POST', cookie: state.adminCookie,
      body: { workspaceId: 'workspace-one', domain: ' New-Domain.Test. ' },
    })

    assert.equal(created.response.status, 200, JSON.stringify(created.data))
    assert.equal(created.data.domain, 'new-domain.test')
    assert.equal(created.data.verificationStatus, 'pending')

    const challenge = await request(`/api/admin/domains/${created.data.domainId}/challenge`, {
      method: 'POST', cookie: state.adminCookie,
    })

    assert.equal(challenge.response.status, 200, JSON.stringify(challenge.data))
    assert.equal(challenge.data.recordName, '_courrier-verification.new-domain.test')
    assert.match(challenge.data.recordValue, /^courrier-verification=[0-9a-f]{64}$/u)

    const repeatedChallenge = await request(`/api/admin/domains/${created.data.domainId}/challenge`, {
      method: 'POST', cookie: state.adminCookie,
    })

    assert.equal(repeatedChallenge.data.recordValue, challenge.data.recordValue)
    assert.equal(repeatedChallenge.data.expiresAt, challenge.data.expiresAt)

    const removed = await request(`/api/admin/domains/${created.data.domainId}`, {
      method: 'DELETE', cookie: state.adminCookie,
    })

    assert.equal(removed.response.status, 200, JSON.stringify(removed.data))
    assert.equal(removed.data.deleted, true)

    const overview = await request('/api/admin/overview', { cookie: state.adminCookie })
    const events = overview.data.audit.filter(value => value.target_id === created.data.domainId)

    assert.deepEqual(new Set(events.map(value => value.action)), new Set([
      'workspace_domain.created',
      'workspace_domain.challenge_created',
      'workspace_domain.removed',
    ]))
  })

  await check('expired domain TXT challenges return 410 and can be renewed', async () => {
    const expired = await request('/api/admin/domains/domain-expired/verify', {
      method: 'POST', cookie: state.adminCookie,
    })

    assert.equal(expired.response.status, 410)

    const renewed = await request('/api/admin/domains/domain-expired/challenge', {
      method: 'POST', cookie: state.adminCookie,
    })

    assert.equal(renewed.response.status, 200, JSON.stringify(renewed.data))
    assert.match(renewed.data.recordValue, /^courrier-verification=[0-9a-f]{64}$/u)
    assert.notEqual(renewed.data.recordValue, 'courrier-verification=expired-domain-verification-token')
  })

  await check('domain DNS preflight is admin-only, read-only, and rejects invalid hostnames', async () => {
    const payload = { domain: 'alpha.test' }
    const forbidden = await request('/api/admin/domains/preflight', { method: 'POST', cookie: state.memberCookie, body: payload })
    assert.equal(forbidden.response.status, 403)

    const invalid = await request('/api/admin/domains/preflight', {
      method: 'POST', cookie: state.adminCookie, body: { domain: 'https://alpha.test/path' },
    })

    assert.equal(invalid.response.status, 400)

    const result = await request('/api/admin/domains/preflight', { method: 'POST', cookie: state.adminCookie, body: payload })

    assert.equal(result.response.status, 200, JSON.stringify(result.data))
    assert.equal(result.data.domain, 'alpha.test')
    assert.match(result.response.headers.get('cache-control') || '', /private.*no-store/)

    assert.ok(['configured', 'missing', 'mixed', 'other_provider', 'unavailable'].includes(result.data.mx.state))
    assert.ok(['configured', 'missing', 'conflict', 'other_provider', 'unavailable'].includes(result.data.routingSpf.state))
    assert.ok(['present', 'missing', 'unavailable'].includes(result.data.routingDkim.state))
  })

  await check('admin console reads are audited and duplicate refreshes are collapsed', async () => {
    const grants = await request('/api/admin/mailbox-access', { cookie: state.adminCookie })
    assert.equal(grants.response.status, 200, JSON.stringify(grants.data))
    const admins = await request('/api/admin/platform-admins', { cookie: state.adminCookie })
    assert.equal(admins.response.status, 200, JSON.stringify(admins.data))

    const refreshed = await request('/api/admin/overview', { cookie: state.adminCookie })
    assert.equal(refreshed.response.status, 200, JSON.stringify(refreshed.data))
    const readEvents = refreshed.data.audit.filter(value => value.action === 'platform_admin.resource_read')
    assert.deepEqual(new Set(readEvents.map(value => value.target_id)), new Set(['overview', 'mailbox_access', 'mailbox_routing', 'platform_admins', 'domains']))

    await request('/api/admin/mailbox-access', { cookie: state.adminCookie })
    await request('/api/admin/platform-admins', { cookie: state.adminCookie })

    const repeated = await request('/api/admin/overview', { cookie: state.adminCookie })
    const repeatedReadEvents = repeated.data.audit.filter(value => value.action === 'platform_admin.resource_read')
    assert.equal(repeatedReadEvents.filter(value => value.target_id === 'mailbox_access').length, 1)
    assert.equal(repeatedReadEvents.filter(value => value.target_id === 'platform_admins').length, 1)
  })

  await check('the last active workspace owner cannot be suspended', async () => {
    const result = await request('/api/admin/memberships/membership-admin', {
      method: 'PATCH', cookie: state.adminCookie, body: { status: 'suspended' },
    })
    assert.equal(result.response.status, 409, JSON.stringify(result.data))
  })

  await check('reactivating a suspended member requires explicit mailbox re-grants', async () => {
    const suspended = await request('/api/admin/memberships/membership-member-one', {
      method: 'PATCH', cookie: state.adminCookie, body: { status: 'suspended' },
    })

    assert.equal(suspended.response.status, 200, JSON.stringify(suspended.data))
    assert.equal((await request('/api/messages', { cookie: state.memberCookie })).response.status, 401)

    const reactivated = await request('/api/admin/memberships/membership-member-one', {
      method: 'PATCH', cookie: state.adminCookie, body: { status: 'active' },
    })

    assert.equal(reactivated.response.status, 200, JSON.stringify(reactivated.data))
    assert.deepEqual((await request('/api/messages', { cookie: state.memberCookie })).data, [])

    const grant = await request('/api/admin/mailbox-access', {
      method: 'POST', cookie: state.adminCookie,
      body: { mailboxId: 'mailbox-a1', userId: '00000000-0000-4000-8000-000000000102' },
    })

    assert.equal(grant.response.status, 200, JSON.stringify(grant.data))
    assert.deepEqual((await request('/api/messages', { cookie: state.memberCookie })).data.map(value => value.id), ['message-a1'])
  })

  await check('admin grant and revoke take effect immediately for a member session', async () => {
    const target = { mailboxId: 'mailbox-a2', userId: '00000000-0000-4000-8000-000000000102' }
    const grant = await request('/api/admin/mailbox-access', { method: 'POST', cookie: state.adminCookie, body: target })

    assert.equal(grant.response.status, 200, JSON.stringify(grant.data))
    assert.deepEqual((await request('/api/messages', { cookie: state.memberCookie })).data.map(value => value.id).sort(), ['message-a1', 'message-a2'])

    const revoke = await request(`/api/admin/mailbox-access?mailboxId=${encodeURIComponent(target.mailboxId)}&userId=${encodeURIComponent(target.userId)}`, { method: 'DELETE', cookie: state.adminCookie })

    assert.equal(revoke.response.status, 200, JSON.stringify(revoke.data))
    assert.deepEqual((await request('/api/messages', { cookie: state.memberCookie })).data.map(value => value.id), ['message-a1'])
  })
}


export async function runMfaChecks(context) {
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
    sql,
  } = context

  const { state } = context

  await check('members can view their own MFA settings and begin first passkey enrollment', async () => {
    const memberPasskeys = await request('/api/account/passkeys', { cookie: state.memberCookie })

    assert.equal(memberPasskeys.response.status, 200, JSON.stringify(memberPasskeys.data))
    assert.deepEqual(memberPasskeys.data.passkeys, [])
    assert.equal(memberPasskeys.data.recoveryCodesRemaining, 0)

    const missingPassword = await request('/api/account/passkeys/register/options', {
      method: 'POST', cookie: state.memberCookie, body: { label: 'Member first key', password: '' },
    })

    assert.equal(missingPassword.response.status, 400)

    const registration = await request('/api/account/passkeys/register/options', {
      method: 'POST', cookie: state.memberCookie,
      body: { label: 'Member first key', password: 'replacement-password-at-least-16' },
    })

    assert.equal(registration.response.status, 200, JSON.stringify(registration.data))
    assert.ok(registration.data.options.challenge)

    const result = await request('/api/account/passkeys', { cookie: state.adminCookie })

    assert.equal(result.response.status, 200, JSON.stringify(result.data))
    assert.deepEqual(result.data.passkeys, [])
    assert.match(result.response.headers.get('cache-control') || '', /private.*no-store/)
  })

  const mfaSeedPath = path.join(temporaryDirectory, 'admin-mfa-seed.sql')

  await writeFile(mfaSeedPath, `
    INSERT INTO auth_passkeys (credential_id,user_id,public_key,counter,transports_json,device_type,backed_up,label,created_at)
    VALUES ('dGVzdC1jcmVkZW50aWFs','00000000-0000-4000-8000-000000000101','AA',0,'[]','singleDevice',0,'Local test key',datetime('now'));
  `)

  run(process.execPath, [
    path.join(root, 'node_modules/wrangler/bin/wrangler.js'),
    'd1', 'execute', 'DB', '--local', '--persist-to', path.join(temporaryDirectory, 'state'),
    '--config', path.join(temporaryDirectory, 'wrangler.jsonc'), '--file', mfaSeedPath,
  ])

  await check('a fresh password login cannot reuse an earlier admin step-up', async () => {
    const login = await request('/api/auth/login', {
      method: 'POST', body: { email: 'admin@example.test', password: 'local-test-admin-password-001' },
    })

    assert.equal(login.response.status, 200)

    const session = await request('/api/account/session', { cookie: login.cookie })

    assert.equal(session.response.status, 200)
    assert.equal(session.data.requiresAdminMfa, true)
    assert.equal(session.data.adminMfaConfigured, true)
    assert.equal(session.data.hasPasskeys, true)
    assert.equal(session.data.adminMfaVerified, false)

    assert.equal((await request('/api/admin/overview', { cookie: login.cookie })).response.status, 403)
  })

  await check('recovery codes are one-time and establish an admin step-up', async () => {
    const verification = await request('/api/account/passkeys/authentication/verify', {
      method: 'POST', cookie: state.adminCookie, body: { recoveryCode: state.adminRecoveryCode.toLowerCase() },
    })

    assert.equal(verification.response.status, 200, JSON.stringify(verification.data))
    state.adminCookie = verification.cookie

    const session = await request('/api/account/session', { cookie: state.adminCookie })
    assert.equal(session.data.adminMfaVerified, true)

    const overview = await request('/api/admin/overview', { cookie: state.adminCookie })
    assert.equal(overview.response.status, 200)
    assert.ok(overview.data.audit.some(value => value.action === 'account.mfa_recovery_code_used'))

    const replay = await request('/api/account/passkeys/authentication/verify', {
      method: 'POST', cookie: state.adminCookie, body: { recoveryCode: state.adminRecoveryCode },
    })

    assert.equal(replay.response.status, 401)
  })

  await check('workspace owners can grant and revoke only mailbox access in their active workspace', async () => {
    const mailboxId = 'mailbox-a2'
    const userId = '00000000-0000-4000-8000-000000000102'

    const grant = await request('/api/workspace/mailbox-access', {
      method: 'POST', cookie: state.adminCookie, body: { mailboxId, userId },
    })

    assert.equal(grant.response.status, 200, JSON.stringify(grant.data))
    assert.equal(grant.data.granted, true)

    const visible = await request('/api/workspace/mailbox-access', { cookie: state.adminCookie })
    assert.equal(visible.response.status, 200)
    assert.ok(visible.data.grants.some(value => value.mailbox_id === mailboxId && value.user_id === userId))

    const revoke = await request(`/api/workspace/mailbox-access?mailboxId=${encodeURIComponent(mailboxId)}&userId=${encodeURIComponent(userId)}`, {
      method: 'DELETE', cookie: state.adminCookie,
    })

    assert.equal(revoke.response.status, 200, JSON.stringify(revoke.data))
    assert.equal(revoke.data.revoked, true)

    const hidden = await request('/api/workspace/mailbox-access', { cookie: state.adminCookie })

    assert.equal(hidden.response.status, 200)
    assert.ok(!hidden.data.grants.some(value => value.mailbox_id === mailboxId && value.user_id === userId))

    const audit = await request('/api/admin/overview', { cookie: state.adminCookie })

    assert.ok(audit.data.audit.some(value => value.action === 'mailbox_access.grant' && value.target_id === `${mailboxId}:${userId}`))
    assert.ok(audit.data.audit.some(value => value.action === 'mailbox_access.revoke' && value.target_id === `${mailboxId}:${userId}`))
  })

  await check('platform admin changes require an active account, protect self-revocation, and preserve mailbox grants', async () => {
    const list = await request('/api/admin/platform-admins', { cookie: state.adminCookie })
    assert.equal(list.response.status, 200, JSON.stringify(list.data))
    assert.match(list.response.headers.get('cache-control') || '', /private.*no-store/)

    assert.deepEqual(list.data.admins.map(value => value.user_id), [
      '00000000-0000-4000-8000-000000000101',
      '00000000-0000-4000-8000-000000000107',
      '00000000-0000-4000-8000-000000000106',
    ])

    assert.ok(list.data.candidates.some(value => value.user_id === '00000000-0000-4000-8000-000000000104'))
    assert.ok(!list.data.candidates.some(value => value.user_id === '00000000-0000-4000-8000-000000000101'))
    assert.ok(!list.data.candidates.some(value => ['00000000-0000-4000-8000-000000000105', '00000000-0000-4000-8000-000000000106'].includes(value.user_id)))

    const pendingGrant = await request('/api/admin/platform-admins', {
      method: 'POST', cookie: state.adminCookie, body: { userId: '00000000-0000-4000-8000-000000000105' },
    })

    assert.equal(pendingGrant.response.status, 409)
    const suspendedRevoke = await request('/api/admin/platform-admins/00000000-0000-4000-8000-000000000106', {
      method: 'DELETE', cookie: state.adminCookie,
    })

    assert.equal(suspendedRevoke.response.status, 200, JSON.stringify(suspendedRevoke.data))

    const missingOrigin = await request('/api/admin/platform-admins', {
      method: 'POST', cookie: state.adminCookie, body: { userId: '00000000-0000-4000-8000-000000000102' }, withOrigin: false,
    })

    assert.equal(missingOrigin.response.status, 403)

    const selfGrant = await request('/api/admin/platform-admins', {
      method: 'POST', cookie: state.adminCookie, body: { userId: '00000000-0000-4000-8000-000000000101' },
    })

    assert.equal(selfGrant.response.status, 409)

    const selfRevoke = await request('/api/admin/platform-admins/00000000-0000-4000-8000-000000000101', {
      method: 'DELETE', cookie: state.adminCookie,
    })

    assert.equal(selfRevoke.response.status, 409)

    const before = await request('/api/messages', { cookie: state.memberCookie })
    assert.deepEqual(before.data.map(value => value.id), ['message-a1'])

    const grant = await request('/api/admin/platform-admins', {
      method: 'POST', cookie: state.adminCookie, body: { userId: '00000000-0000-4000-8000-000000000102' },
    })

    assert.equal(grant.response.status, 200, JSON.stringify(grant.data))
    assert.ok((await request('/api/account/session', { cookie: state.memberCookie })).data.requiresAdminMfa)
    assert.deepEqual((await request('/api/messages', { cookie: state.memberCookie })).data.map(value => value.id), ['message-a1'])
    assert.equal((await request('/api/admin/overview', { cookie: state.memberCookie })).response.status, 403)

    const duplicate = await request('/api/admin/platform-admins', {
      method: 'POST', cookie: state.adminCookie, body: { userId: '00000000-0000-4000-8000-000000000102' },
    })

    assert.equal(duplicate.response.status, 409)

    const revoke = await request('/api/admin/platform-admins/00000000-0000-4000-8000-000000000102', {
      method: 'DELETE', cookie: state.adminCookie,
    })

    assert.equal(revoke.response.status, 200, JSON.stringify(revoke.data))
    assert.deepEqual((await request('/api/messages', { cookie: state.memberCookie })).data.map(value => value.id), ['message-a1'])

    const audit = await request('/api/admin/overview', { cookie: state.adminCookie })
    assert.ok(audit.data.audit.some(value => value.action === 'platform_admin.granted' && value.target_id === '00000000-0000-4000-8000-000000000102'))
    assert.ok(audit.data.audit.some(value => value.action === 'platform_admin.revoked' && value.target_id === '00000000-0000-4000-8000-000000000102'))
  })

  await check('a freshly verified platform admin can recover another admin and revoke their old factors and sessions', async () => {
    const targetId = '00000000-0000-4000-8000-000000000107'
    const targetEmail = 'platform-only-admin@example.test'
    const fakeRecoveryHash = createHash('sha256').update('FAKE-RECOVERY-CODE-FOR-TESTS').digest('hex')
    const recoverySeedPath = path.join(temporaryDirectory, 'second-admin-recovery-seed.sql')

    await writeFile(recoverySeedPath, [
      'INSERT INTO auth_passkeys (credential_id,user_id,public_key,counter,transports_json,device_type,backed_up,label,created_at) VALUES (\'c2Vjb25kLWFkbWluLXRlc3Q=\',' + sql(targetId) + ',\'AA\',0,\'[]\',\'singleDevice\',0,\'Synthetic second-admin key\',datetime(\'now\'));',
      'INSERT INTO auth_mfa_recovery_codes (id,user_id,code_hash,created_at) VALUES (\'second-admin-test-code\',' + sql(targetId) + ',' + sql(fakeRecoveryHash) + ',datetime(\'now\'));',
      'INSERT INTO auth_webauthn_challenges (attempt_id,user_id,session_version,purpose,challenge,created_at,expires_at) VALUES (\'second-admin-pending-challenge\',' + sql(targetId) + ',1,\'admin_step_up\',\'synthetic-challenge\',datetime(\'now\'),datetime(\'now\',\'+10 minutes\'));',
      'INSERT INTO auth_webauthn_challenges (attempt_id,user_id,session_version,purpose,challenge,created_at,expires_at) VALUES (\'second-admin-login-challenge\',' + sql(targetId) + ',1,\'account_login\',\'synthetic-login-challenge\',datetime(\'now\'),datetime(\'now\',\'+10 minutes\'));',
    ].join('\n'))

    run(process.execPath, [
      path.join(root, 'node_modules/wrangler/bin/wrangler.js'),
      'd1', 'execute', 'DB', '--local', '--persist-to', path.join(temporaryDirectory, 'state'),
      '--config', path.join(temporaryDirectory, 'wrangler.jsonc'), '--file', recoverySeedPath,
    ])

    const staleActorSession = await request('/api/admin/platform-admins/' + targetId + '/mfa-recovery', {
      method: 'POST', cookie: state.adminPasswordLoginCookie, body: { confirmationEmail: targetEmail },
    })

    assert.equal(staleActorSession.response.status, 403)

    const memberAttempt = await request('/api/admin/platform-admins/' + targetId + '/mfa-recovery', {
      method: 'POST', cookie: state.memberCookie, body: { confirmationEmail: targetEmail },
    })

    assert.equal(memberAttempt.response.status, 403)

    const selfAttempt = await request('/api/admin/platform-admins/00000000-0000-4000-8000-000000000101/mfa-recovery', {
      method: 'POST', cookie: state.adminCookie, body: { confirmationEmail: 'admin@example.test' },
    })

    assert.equal(selfAttempt.response.status, 409)

    const unknownTarget = await request('/api/admin/platform-admins/00000000-0000-4000-8000-000000000199/mfa-recovery', {
      method: 'POST', cookie: state.adminCookie, body: { confirmationEmail: 'nobody@example.test' },
    })

    assert.equal(unknownTarget.response.status, 404)

    const suspendedTarget = await request('/api/admin/platform-admins/00000000-0000-4000-8000-000000000106/mfa-recovery', {
      method: 'POST', cookie: state.adminCookie, body: { confirmationEmail: 'suspended-admin@example.test' },
    })

    assert.equal(suspendedTarget.response.status, 409)

    const wrongConfirmation = await request('/api/admin/platform-admins/' + targetId + '/mfa-recovery', {
      method: 'POST', cookie: state.adminCookie, body: { confirmationEmail: 'someone-else@example.test' },
    })

    assert.equal(wrongConfirmation.response.status, 400)

    const targetLogin = await request('/api/auth/login', {
      method: 'POST', body: { email: targetEmail, password: 'local-test-platform-only-admin-password-001' },
    })

    assert.equal(targetLogin.response.status, 200)
    assert.equal((await request('/api/account/session', { cookie: targetLogin.cookie })).response.status, 200)

    const missingConfirmation = await request('/api/admin/platform-admins/' + targetId + '/mfa-recovery', {
      method: 'POST', cookie: state.adminCookie, body: {},
    })

    assert.equal(missingConfirmation.response.status, 400)

    const invalidated = await request('/api/account/session', { cookie: targetLogin.cookie })
    assert.equal(invalidated.response.status, 200)

    const recovery = await request('/api/admin/platform-admins/' + targetId + '/mfa-recovery', {
      method: 'POST', cookie: state.adminCookie, body: { confirmationEmail: targetEmail.toUpperCase() },
    })

    assert.equal(recovery.response.status, 200, JSON.stringify(recovery.data))
    assert.equal(recovery.data.recovered, true)
    assert.equal(recovery.data.reauthenticationRequired, true)

    assert.equal((await request('/api/account/session', { cookie: targetLogin.cookie })).response.status, 401)
    assert.equal((await request('/api/admin/overview', { cookie: targetLogin.cookie })).response.status, 403)

    const admins = await request('/api/admin/platform-admins', { cookie: state.adminCookie })
    assert.equal(admins.response.status, 200)
    assert.ok(admins.data.admins.some(value => value.user_id === targetId && value.user_status === 'active'))

    const newTargetLogin = await request('/api/auth/login', {
      method: 'POST', body: { email: targetEmail, password: 'local-test-platform-only-admin-password-001' },
    })

    assert.equal(newTargetLogin.response.status, 200)

    const newTargetSession = await request('/api/account/session', { cookie: newTargetLogin.cookie })
    assert.equal(newTargetSession.response.status, 200)
    assert.equal(newTargetSession.data.isPlatformAdmin, true)
    assert.equal(newTargetSession.data.adminMfaConfigured, false)
    assert.equal((await request('/api/admin/overview', { cookie: newTargetLogin.cookie })).response.status, 403)

    const factors = await request('/api/account/passkeys', { cookie: newTargetLogin.cookie })
    assert.equal(factors.response.status, 200)
    assert.deepEqual(factors.data.passkeys, [])
    assert.equal(factors.data.recoveryCodesRemaining, 0)

    const reEnrollment = await request('/api/account/passkeys/register/options', {
      method: 'POST', cookie: newTargetLogin.cookie,
      body: { label: 'Recovered synthetic admin key', password: 'local-test-platform-only-admin-password-001' },
    })

    assert.equal(reEnrollment.response.status, 200, JSON.stringify(reEnrollment.data))

    for (const attemptId of ['second-admin-pending-challenge', 'second-admin-login-challenge']) {
      const staleChallenge = await request('/api/account/passkeys/authentication/verify', {
        method: 'POST', cookie: newTargetLogin.cookie, body: { attemptId, response: {} },
      })

      assert.equal(staleChallenge.response.status, 400)
      assert.match(staleChallenge.data.statusMessage, /expiré ou a déjà été utilisée/u)
    }

    const overview = await request('/api/admin/overview', { cookie: state.adminCookie })
    const recoveryAudit = overview.data.audit.find(value => value.action === 'platform_admin.mfa_recovered_by_admin' && value.target_id === targetId)

    assert.ok(recoveryAudit)

    const auditDetails = await request('/api/admin/overview', { cookie: state.adminCookie })
    const serializedAudit = JSON.stringify(auditDetails.data.audit.find(value => value.action === 'platform_admin.mfa_recovered_by_admin' && value.target_id === targetId))

    assert.doesNotMatch(serializedAudit, /FAKE-RECOVERY-CODE|synthetic-challenge|c2Vjb25kLWFkbWluLXRlc3Q=/u)
  })

  await check('removing a passkey revokes every session and admin step-up', async () => {
    const secondPasskeyPath = path.join(temporaryDirectory, 'second-admin-passkey.sql')
    await writeFile(secondPasskeyPath, `
      INSERT INTO auth_passkeys (credential_id,user_id,public_key,counter,transports_json,device_type,backed_up,label,created_at)
      VALUES ('dGVzdC1jcmVkZW50aWFsLTI','00000000-0000-4000-8000-000000000101','AA',0,'[]','singleDevice',0,'Second test key',datetime('now'));
    `)

    run(process.execPath, [
      path.join(root, 'node_modules/wrangler/bin/wrangler.js'),
      'd1', 'execute', 'DB', '--local', '--persist-to', path.join(temporaryDirectory, 'state'),
      '--config', path.join(temporaryDirectory, 'wrangler.jsonc'), '--file', secondPasskeyPath,
    ])

    const otherLogin = await request('/api/auth/login', {
      method: 'POST', body: { email: 'admin@example.test', password: 'local-test-admin-password-001' },
    })

    assert.equal(otherLogin.response.status, 200)

    let otherAdminCookie = otherLogin.cookie
    const otherStepUp = await request('/api/account/passkeys/authentication/verify', {
      method: 'POST', cookie: otherAdminCookie, body: { recoveryCode: state.secondAdminRecoveryCode },
    })

    assert.equal(otherStepUp.response.status, 200, JSON.stringify(otherStepUp.data))
    otherAdminCookie = otherStepUp.cookie

    assert.equal((await request('/api/account/session', { cookie: otherAdminCookie })).response.status, 200)
    assert.equal((await request('/api/account/session', { cookie: otherAdminCookie })).data.adminMfaVerified, true)
    assert.equal((await request('/api/admin/overview', { cookie: otherAdminCookie })).response.status, 200)

    const removed = await request('/api/account/passkeys/dGVzdC1jcmVkZW50aWFsLTI', { method: 'DELETE', cookie: state.adminCookie })
    assert.equal(removed.response.status, 200, JSON.stringify(removed.data))
    assert.equal(removed.data.requiresReauthentication, true)
    assert.equal((await request('/api/account/session', { cookie: state.adminCookie })).response.status, 401)
    assert.equal((await request('/api/account/session', { cookie: otherAdminCookie })).response.status, 401)
  })

  await check('admin MFA verification is not carried into a fresh password login', async () => {
    const login = await request('/api/auth/login', {
      method: 'POST', body: { email: 'admin@example.test', password: 'local-test-admin-password-001' },
    })

    assert.equal(login.response.status, 200)
    state.adminCookie = login.cookie

    const session = await request('/api/account/session', { cookie: state.adminCookie })
    assert.equal(session.data.requiresAdminMfa, true)
    assert.equal(session.data.adminMfaVerified, false)
    assert.equal((await request('/api/admin/overview', { cookie: state.adminCookie })).response.status, 403)
  })

  await check('an admin with a pending login step-up cannot register a passkey', async () => {
    const attemptId = 'Q'.repeat(43)
    const challengePath = path.join(temporaryDirectory, 'expired-admin-step-up.sql')
    await writeFile(challengePath, `
      INSERT INTO auth_webauthn_challenges
        (attempt_id,user_id,session_version,purpose,challenge,label,created_at,expires_at)
      VALUES (
        '${attemptId}',
        '00000000-0000-4000-8000-000000000101',
        (SELECT session_version FROM users WHERE id = '00000000-0000-4000-8000-000000000101'),
        'register','test-challenge','Second passkey',datetime('now'),datetime('now','+5 minutes')
      );
    `)

    run(process.execPath, [
      path.join(root, 'node_modules/wrangler/bin/wrangler.js'),
      'd1', 'execute', 'DB', '--local', '--persist-to', path.join(temporaryDirectory, 'state'),
      '--config', path.join(temporaryDirectory, 'wrangler.jsonc'), '--file', challengePath,
    ])

    const result = await request('/api/account/passkeys/register/verify', {
      method: 'POST', cookie: state.adminCookie, body: { attemptId, response: {} },
    })

    assert.equal(result.response.status, 403)
    assert.match(result.data.statusMessage, /terminer la connexion/u)

    const replay = await request('/api/account/passkeys/register/verify', {
      method: 'POST', cookie: state.adminCookie, body: { attemptId, response: {} },
    })

    assert.equal(replay.response.status, 403)
  })

  await check('WebAuthn challenges are one-use and malformed assertions fail closed', async () => {
    const options = await request('/api/account/passkeys/authentication/options', { method: 'POST', cookie: state.adminCookie })

    assert.equal(options.response.status, 200, JSON.stringify(options.data))
    assert.equal(options.data.options.userVerification, 'required')
    assert.equal(options.data.options.rpId, '127.0.0.1')

    const body = {
      attemptId: options.data.attemptId,
      response: { id: 'dGVzdC1jcmVkZW50aWFs', rawId: 'dGVzdC1jcmVkZW50aWFs', type: 'public-key', response: {} },
    }

    const firstUse = await request('/api/account/passkeys/authentication/verify', { method: 'POST', cookie: state.adminCookie, body })
    const replay = await request('/api/account/passkeys/authentication/verify', { method: 'POST', cookie: state.adminCookie, body })

    assert.equal(firstUse.response.status, 401)
    assert.equal(replay.response.status, 400)
  })

  const memberMfaCode = 'ABC1-2345-6789-ABCD-EF01-2345-6789-ABCD'
  const memberMfaSecondCode = 'DCBA-9876-5432-10FE-DCBA-9876-5432-10FE'
  const memberMfaSeedPath = path.join(temporaryDirectory, 'member-mfa-seed.sql')

  await writeFile(memberMfaSeedPath, `
    UPDATE users SET session_version = session_version + 1
    WHERE id = '00000000-0000-4000-8000-000000000102';
    INSERT INTO auth_mfa_recovery_codes (id,user_id,code_hash,created_at)
    VALUES
      ('local-member-mfa-first','00000000-0000-4000-8000-000000000102','${createHash('sha256').update(memberMfaCode.replaceAll('-', '')).digest('hex')}',datetime('now')),
      ('local-member-mfa-second','00000000-0000-4000-8000-000000000102','${createHash('sha256').update(memberMfaSecondCode.replaceAll('-', '')).digest('hex')}',datetime('now'));
  `)

  run(process.execPath, [
    path.join(root, 'node_modules/wrangler/bin/wrangler.js'),
    'd1', 'execute', 'DB', '--local', '--persist-to', path.join(temporaryDirectory, 'state'),
    '--config', path.join(temporaryDirectory, 'wrangler.jsonc'), '--file', memberMfaSeedPath,
  ])

  await check('member MFA is enforced after password login and gates account APIs until verified', async () => {
    assert.equal((await request('/api/messages', { cookie: state.memberCookie })).response.status, 401)

    const login = await request('/api/auth/login', {
      method: 'POST', body: { email: 'member@example.test', password: 'replacement-password-at-least-16' },
    })

    assert.equal(login.response.status, 200, JSON.stringify(login.data))
    state.memberCookie = login.cookie

    const session = await request('/api/account/session', { cookie: state.memberCookie })
    assert.equal(session.response.status, 200)
    assert.equal(session.data.isPlatformAdmin, false)
    assert.equal(session.data.mfaConfigured, true)
    assert.equal(session.data.mfaPending, true)
    assert.equal(session.data.mfaVerified, false)

    assert.equal((await request('/api/messages', { cookie: state.memberCookie })).response.status, 403)
    assert.equal((await request('/api/account/passkeys', { cookie: state.memberCookie })).response.status, 403)
    assert.equal((await request('/api/admin/overview', { cookie: state.memberCookie })).response.status, 403)
  })

  await check('a recovery code completes member login and remains limited to that account', async () => {
    const verification = await request('/api/account/passkeys/authentication/verify', {
      method: 'POST', cookie: state.memberCookie, body: { recoveryCode: memberMfaCode.toLowerCase() },
    })

    assert.equal(verification.response.status, 200, JSON.stringify(verification.data))
    state.memberCookie = verification.cookie

    const session = await request('/api/account/session', { cookie: state.memberCookie })
    assert.equal(session.data.mfaPending, false)
    assert.equal(session.data.mfaVerified, true)
    assert.equal(session.data.recoveryCodesRemaining, 1)
    assert.deepEqual((await request('/api/messages', { cookie: state.memberCookie })).data.map(value => value.id), ['message-a1'])
    assert.equal((await request('/api/admin/overview', { cookie: state.memberCookie })).response.status, 403)

    const replay = await request('/api/account/passkeys/authentication/verify', {
      method: 'POST', cookie: state.memberCookie, body: { recoveryCode: memberMfaCode },
    })

    assert.equal(replay.response.status, 401)
  })

  await check('members can rotate and explicitly disable optional MFA with fresh verification', async () => {
    const rotated = await request('/api/account/passkeys/recovery-codes', { method: 'POST', cookie: state.memberCookie })
    assert.equal(rotated.response.status, 200, JSON.stringify({ status: rotated.response.status }))
    assert.equal(rotated.data.recoveryCodes.length, 10)

    const rotationCookie = state.memberCookie
    state.memberCookie = rotated.cookie

    const disabled = await request('/api/account/passkeys/disable', { method: 'DELETE', cookie: state.memberCookie })
    assert.equal(disabled.response.status, 200, JSON.stringify(disabled.data))
    assert.equal(disabled.data.requiresReauthentication, true)
    assert.equal((await request('/api/account/session', { cookie: state.memberCookie })).response.status, 401)
    assert.equal((await request('/api/account/session', { cookie: rotationCookie })).response.status, 401)

    const passwordLogin = await request('/api/auth/login', {
      method: 'POST', body: { email: 'member@example.test', password: 'replacement-password-at-least-16' },
    })

    assert.equal(passwordLogin.response.status, 200)
    state.memberCookie = passwordLogin.cookie

    const session = await request('/api/account/session', { cookie: state.memberCookie })
    assert.equal(session.data.mfaConfigured, false)
    assert.equal(session.data.mfaPending, false)
    assert.deepEqual((await request('/api/messages', { cookie: state.memberCookie })).data.map(value => value.id), ['message-a1'])
  })

}

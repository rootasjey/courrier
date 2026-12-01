
export async function runInvitationAndLifecycleChecks(context) {
  const { assert, check, createHash, path, process, request, root, run, temporaryDirectory, persistPath, configPath, protectedApiRoutes, resetToken, expiredResetToken, sessionName, writeFile, serverLogs, sql } = context
  const { state } = context
  const invitationToken = 'A'.repeat(43)
  await check('public invite preview works for its exact bearer token', async () => {
    const invite = await request(`/api/invitations/${invitationToken}`)
    assert.equal(invite.response.status, 200, JSON.stringify(invite.data))
    assert.equal(invite.data.email, 'new.member@example.test')
    assert.match(invite.response.headers.get('referrer-policy') || '', /no-referrer/)
  })
  await check('invite acceptance creates a session without granting mailbox access', async () => {
    const accepted = await request(`/api/invitations/${invitationToken}/accept`, {
      method: 'POST',
      body: { displayName: 'New Member', password: 'local-test-invited-password-001' },
    })
    assert.equal(accepted.response.status, 200, JSON.stringify(accepted.data))
    assert.match(accepted.cookie, new RegExp(`^${sessionName}=`))
    const session = await request('/api/account/session', { cookie: accepted.cookie })
    assert.equal(session.response.status, 200, JSON.stringify(session.data))
    assert.equal(session.data.user.email, 'new.member@example.test')
    assert.deepEqual((await request('/api/messages', { cookie: accepted.cookie })).data, [])
  })
  await check('invitation token is single use', async () => {
    const accepted = await request(`/api/invitations/${invitationToken}/accept`, {
      method: 'POST', body: { displayName: 'Again', password: 'local-test-invited-password-002' },
    })
    assert.equal(accepted.response.status, 404)
  })
  await check('repeated invalid passwords trigger a temporary login lockout', async () => {
    for (let attempt = 0; attempt < 7; attempt++) {
      const rejected = await request('/api/auth/login', {
        method: 'POST',
        body: { email: 'member@example.test', password: 'incorrect-local-test-password' },
      })
      assert.equal(rejected.response.status, 401)
    }
    const locked = await request('/api/auth/login', {
      method: 'POST',
      body: { email: 'member@example.test', password: 'incorrect-local-test-password' },
    })
    assert.equal(locked.response.status, 429, JSON.stringify(locked.data))
    assert.match(locked.response.headers.get('retry-after') || '', /^\d+$/)

    const correctPasswordDuringLockout = await request('/api/auth/login', {
      method: 'POST',
      body: { email: 'member@example.test', password: 'local-test-member-password-001' },
    })
    assert.equal(correctPasswordDuringLockout.response.status, 429)
  })
  await check('logout clears the browser session', async () => {
    const result = await request('/api/auth/logout', { method: 'POST', cookie: state.memberCookie })
    assert.equal(result.response.status, 200)
    assert.equal((await request('/api/messages', { cookie: result.cookie })).response.status, 401)
  })
  await check('consuming the final recovery code requires factor re-enrollment before administration', async () => {
    const finalCode = '9A8B-7C6D-5E4F-3021-9182-7364-5A6B-4C3D'
    const finalCodeHash = createHash('sha256').update(finalCode.replaceAll('-', '')).digest('hex')
    const finalFactorPath = path.join(temporaryDirectory, 'final-admin-recovery-factor.sql')
    await writeFile(finalFactorPath, `
      DELETE FROM auth_passkeys WHERE user_id = '00000000-0000-4000-8000-000000000101';
      UPDATE auth_mfa_recovery_codes SET used_at = datetime('now')
      WHERE user_id = '00000000-0000-4000-8000-000000000101' AND used_at IS NULL;
      INSERT INTO auth_mfa_recovery_codes (id,user_id,code_hash,created_at)
      VALUES ('local-admin-final-recovery','00000000-0000-4000-8000-000000000101','${finalCodeHash}',datetime('now'));
    `)
    run(process.execPath, [
      path.join(root, 'node_modules/wrangler/bin/wrangler.js'),
      'd1', 'execute', 'DB', '--local', '--persist-to', path.join(temporaryDirectory, 'state'),
      '--config', path.join(temporaryDirectory, 'wrangler.jsonc'), '--file', finalFactorPath,
    ])
    const verification = await request('/api/account/passkeys/authentication/verify', {
      method: 'POST', cookie: state.adminCookie, body: { recoveryCode: finalCode },
    })
    assert.equal(verification.response.status, 200, JSON.stringify(verification.data))
    const session = await request('/api/account/session', { cookie: verification.cookie })
    assert.equal(session.data.adminMfaConfigured, false)
    assert.equal(session.data.adminMfaVerified, false)
    const overview = await request('/api/admin/overview', { cookie: verification.cookie })
    assert.equal(overview.response.status, 403)
    const replacementPasskey = await request('/api/account/passkeys/register/options', {
      method: 'POST', cookie: verification.cookie,
      body: { label: 'Replacement passkey', password: 'local-test-admin-password-001' },
    })
    assert.equal(replacementPasskey.response.status, 200, JSON.stringify(replacementPasskey.data))
    assert.ok(replacementPasskey.data.options.challenge)
  })
}


export async function runAuthenticationChecks(context) {
  const { assert, check, createHash, path, process, request, root, run, temporaryDirectory, persistPath, configPath, protectedApiRoutes, resetToken, expiredResetToken, sessionName, writeFile, serverLogs, sql } = context
  const { state } = context
  await check('anonymous mail route is rejected and non-cacheable', async () => {
    const result = await request('/api/messages')
    assert.equal(result.response.status, 401)
    assert.match(result.response.headers.get('cache-control') || '', /private.*no-store/)
  })
  await check('Cloudflare Access identity headers cannot impersonate an account session', async () => {
    const result = await request('/api/messages', {
      headers: {
        'cf-access-authenticated-user-email': 'admin@example.test',
        'cf-access-user-id': '00000000-0000-4000-8000-000000000101',
        'cf-access-jwt-assertion': 'forged-test-value',
      },
    })
    assert.equal(result.response.status, 401)
  })
  await check('anonymous account and admin routes are rejected', async () => {
    assert.equal((await request('/api/account/session')).response.status, 401)
    assert.equal((await request('/api/admin/overview')).response.status, 401)
  })
  await check('anonymous requests are rejected on every protected API route', async () => {
    const routes = await protectedApiRoutes(path.join(root, 'server/api'))
    assert.ok(routes.length >= 40, `Expected broad API coverage, found ${routes.length} routes.`)
    for (const { method, path: route } of routes) {
      const result = await request(route, { method })
      assert.ok([401, 403].includes(result.response.status), `${method} ${route} was not rejected anonymously.`)
    }
    console.log(`  Covered ${routes.length} API routes.`)
  })
  await check('login rejects missing and foreign origins', async () => {
    const missingOrigin = await request('/api/auth/login', {
      method: 'POST', withOrigin: false,
      body: { email: 'member@example.test', password: 'local-test-member-password-001' },
    })
    const foreignOrigin = await request('/api/auth/login', {
      method: 'POST', origin: 'https://attacker.example',
      body: { email: 'member@example.test', password: 'local-test-member-password-001' },
    })
    assert.equal(missingOrigin.response.status, 403)
    assert.equal(foreignOrigin.response.status, 403)
  })

  const memberLogin = await request('/api/auth/login', {
    method: 'POST',
    body: { email: 'member@example.test', password: 'local-test-member-password-001' },
  })
  assert.equal(memberLogin.response.status, 200, JSON.stringify(memberLogin.data))
  assert.match(memberLogin.cookie, new RegExp(`^${sessionName}=`))
  state.memberCookie = memberLogin.cookie
  await check('password login works without any Cloudflare Access identity header', async () => {
    assert.ok(state.memberCookie)
    assert.match(memberLogin.setCookies.join('; '), /Expires=/)
  })
  await check('password reset request does not reveal whether an address has an account', async () => {
    const known = await request('/api/auth/password-reset', {
      method: 'POST', body: { email: 'member@example.test' },
    })
    const unknown = await request('/api/auth/password-reset', {
      method: 'POST', body: { email: 'unknown@example.test' },
    })
    assert.equal(known.response.status, 200, JSON.stringify(known.data))
    assert.equal(unknown.response.status, 200, JSON.stringify(unknown.data))
    assert.deepEqual(known.data, unknown.data)
    assert.match(known.response.headers.get('cache-control') || '', /private.*no-store/)
    assert.doesNotMatch(serverLogs.join(''), /Password reset email (?:could not be delivered|skipped)/)
  })
  await check('password reset rejects missing origin and expired reset links', async () => {
    assert.equal((await request('/api/auth/password-reset', {
      method: 'POST', withOrigin: false, body: { email: 'member@example.test' },
    })).response.status, 403)
    const expired = await request('/api/auth/password-reset/confirm', {
      method: 'POST', body: { token: expiredResetToken, password: 'replacement-password-at-least-16' },
    })
    assert.equal(expired.response.status, 400)
  })
  await check('password reset consumes its link and immediately revokes existing sessions', async () => {
    const reset = await request('/api/auth/password-reset/confirm', {
      method: 'POST', body: { token: resetToken, password: 'replacement-password-at-least-16' },
    })
    assert.equal(reset.response.status, 200, JSON.stringify(reset.data))
    assert.equal((await request('/api/messages', { cookie: state.memberCookie })).response.status, 401)
    const replay = await request('/api/auth/password-reset/confirm', {
      method: 'POST', body: { token: resetToken, password: 'another-replacement-at-least-16' },
    })
    assert.equal(replay.response.status, 400)
    assert.equal((await request('/api/auth/login', {
      method: 'POST', body: { email: 'member@example.test', password: 'local-test-member-password-001' },
    })).response.status, 401)
    const newLogin = await request('/api/auth/login', {
      method: 'POST', body: { email: 'member@example.test', password: 'replacement-password-at-least-16' },
    })
    assert.equal(newLogin.response.status, 200, JSON.stringify(newLogin.data))
    state.memberCookie = newLogin.cookie
  })
}

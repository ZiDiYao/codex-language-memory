import assert from 'node:assert/strict';
import test from 'node:test';
import { createEmailAuthService, EmailAuthError, loadEmailAuthConfig } from '../src/email-auth.js';

const tenant = '11111111-1111-4111-8111-111111111111';
const client = '22222222-2222-4222-8222-222222222222';
const audience = '33333333-3333-4333-8333-333333333333';
const origin = 'https://app.example.test';
const base = { authIssuer: `https://${tenant}.ciamlogin.com/${tenant}/v2.0`, authAudience: audience,
  authJwksUrl: `https://exampletenant.ciamlogin.com/${tenant}/discovery/v2.0/keys`,
  requiredScopes: ['Sayrove.Read', 'Sayrove.Write'], webAllowedOrigins: [origin, 'https://other.example.test'] };
const environment = { SAYROVE_EMAIL_OTP_ENABLED: 'true', ENTRA_NATIVE_CLIENT_ID: client,
  ENTRA_NATIVE_AUTHORITY: `https://exampletenant.ciamlogin.com/${tenant}` };
const config = loadEmailAuthConfig(environment, base);
const context = { origin, ip: '203.0.113.7' };
const principal = { issuer: base.authIssuer, subject: 'api-subject', scopes: base.requiredScopes };
const response = (data, status = 200, headers = {}) => new Response(JSON.stringify(data), { status,
  headers: { 'content-type': 'application/json', ...headers } });
const continuation = () => ({ continuation_token: 'private-continuation' });
const challenge = (extra = {}) => ({ ...continuation(), challenge_type: 'oob', challenge_channel: 'email',
  binding_method: 'prompt', code_length: 8, interval: 60, ...extra });
const tokens = (extra = {}) => ({ token_type: 'Bearer', access_token: 'api-access-token', refresh_token: 'private-refresh-token',
  id_token: 'private-id-token', expires_in: 3600, ...extra });
const errorIs = (code, status) => error => error instanceof EmailAuthError && error.code === code && (!status || error.status === status);

function fixture(queue, options = {}) {
  const calls = [], verified = []; let time = 1_000_000;
  const service = createEmailAuthService({ config, now: () => time, ...options,
    verifyToken: options.verifyToken ?? (async token => { verified.push(token); return principal; }),
    fetchImpl: async (url, request) => {
      calls.push({ url, request, fields: Object.fromEntries(request.body) });
      const next = queue.shift();
      if (typeof next === 'function') return next(request);
      if (!next) throw new Error('Unexpected upstream call with private diagnostics');
      return next;
    } });
  return { service, calls, verified, advance(ms) { time += ms; } };
}

test('email authentication is explicitly enabled and only accepts pinned tenant/client/scopes/origins', () => {
  assert.deepEqual(loadEmailAuthConfig({}), { enabled: false });
  for (const patch of [
    { SAYROVE_EMAIL_OTP_ENABLED: 'TRUE' }, { ENTRA_NATIVE_CLIENT_ID: 'bad' },
    { ENTRA_NATIVE_AUTHORITY: 'https://evil.example/' + tenant },
    { ENTRA_NATIVE_AUTHORITY: `https://exampletenant.ciamlogin.com/${client}` },
    { ENTRA_NATIVE_AUTHORITY: `https://exampletenant.ciamlogin.com/${tenant}?redirect=evil` },
  ]) assert.throws(() => loadEmailAuthConfig({ ...environment, ...patch }, base));
  assert.throws(() => loadEmailAuthConfig(environment, { ...base, webAllowedOrigins: ['*'] }));
  assert.throws(() => loadEmailAuthConfig(environment, { ...base, requiredScopes: ['Sayrove.Read other'] }));
  assert.equal(config.scopes.includes(`api://${audience}/Sayrove.Write`), true);
  assert.equal(config.authority, 'https://exampletenant.ciamlogin.com/exampletenant.onmicrosoft.com');
  assert.equal(config.authIssuer, base.authIssuer);
});

test('existing-user OTP returns only an opaque transaction then verified API credentials', async () => {
  const f = fixture([response(continuation()), response(challenge()), response(tokens())]);
  const started = await f.service.start({ email: 'learner@example.test' }, context);
  assert.equal(started.status, 'code_required'); assert.match(started.transactionId, /^[A-Za-z0-9_-]{43}$/u);
  assert.equal(started.codeLength, 8); assert.equal(started.resendAfter, 60);
  const signedIn = await f.service.verify({ transactionId: started.transactionId, code: '12345678' }, context);
  assert.deepEqual(signedIn.user, { sub: 'api-subject', email: 'learner@example.test' }); assert.equal(signedIn.accessToken, 'api-access-token');
  assert.deepEqual(f.verified, ['api-access-token']);
  assert.equal(JSON.stringify([started, signedIn]).includes('private-'), false);
  assert.deepEqual(f.calls.map(call => new URL(call.url).pathname),
    ['/exampletenant.onmicrosoft.com/oauth2/v2.0/initiate', '/exampletenant.onmicrosoft.com/oauth2/v2.0/challenge',
      '/exampletenant.onmicrosoft.com/oauth2/v2.0/token']);
  assert.equal(f.calls.every(call => call.fields.client_id === client && call.request.redirect === 'manual'), true);
  assert.equal(f.calls[2].fields.grant_type, 'oob'); assert.equal(f.calls[2].fields.oob, '12345678');
  assert.equal(f.calls[2].fields.scope, config.scopes.join(' '));
  await assert.rejects(f.service.verify({ transactionId: started.transactionId, code: '12345678' }, context), errorIs('expired_transaction'));
});

test('only an exact user_not_found response enters signup and no attributes or user records are invented', async () => {
  const f = fixture([response({ error: 'user_not_found' }, 400), response(continuation()), response(challenge()),
    response(continuation()), response(tokens())]);
  const flow = await f.service.start({ email: 'new@example.test' }, context);
  await f.service.verify({ transactionId: flow.transactionId, code: '12345678' }, context);
  assert.equal(f.calls[1].url.endsWith('/signup/v1.0/start'), true);
  assert.equal(f.calls[3].url.endsWith('/signup/v1.0/continue'), true);
  assert.equal(f.calls[4].fields.grant_type, 'continuation_token');
  assert.equal(f.calls[4].fields.username, 'new@example.test');
  assert.equal(f.calls.some(call => 'attributes' in call.fields || 'password' in call.fields), false);
  for (const error of ['invalid_client', 'user_already_exists', 'invalid_request']) {
    const rejected = fixture([response({ error, error_description: 'private upstream explanation' }, 400)]);
    await assert.rejects(rejected.service.start({ email: 'new@example.test' }, context), errorIs('authentication_unavailable'));
    assert.equal(rejected.calls.length, 1);
  }
  const failedService = fixture([response({ error: 'user_not_found' }, 500)]);
  await assert.rejects(failedService.service.start({ email: 'new@example.test' }, context), errorIs('authentication_unavailable'));
  assert.equal(failedService.calls.length, 1);
});

test('public auth operations require exact Origin and reject caller-selected protocol fields before any fetch', async () => {
  const f = fixture([]);
  for (const ctx of [{ ip: context.ip }, { ...context, origin: 'null' }, { ...context, origin: 'https://evil.example' }])
    await assert.rejects(f.service.start({ email: 'learner@example.test' }, ctx), errorIs('authentication_unavailable', 403));
  for (const input of [{ email: 'invalid' }, { email: 'a@example.test', client_id: client }, { email: 'a@example.test', url: 'https://evil.example' }])
    await assert.rejects(f.service.start(input, context), errorIs('authentication_unavailable', 400));
  assert.equal(f.calls.length, 0);
  const disabled = createEmailAuthService({ config: { enabled: false } });
  await assert.rejects(disabled.start({ email: 'learner@example.test' }, context), errorIs('authentication_unavailable', 404));
});

test('wrong codes obey a transaction attempt cap and expired transactions never reach Entra', async () => {
  const wrong = () => response({ error: 'invalid_grant', suberror: 'invalid_oob_value' }, 400);
  const f = fixture([response(continuation()), response(challenge()), wrong(), wrong()], { limits: { maxAttempts: 2 } });
  const flow = await f.service.start({ email: 'learner@example.test' }, context);
  for (let attempt = 0; attempt < 2; attempt++)
    await assert.rejects(f.service.verify({ transactionId: flow.transactionId, code: '00000000' }, context), errorIs('invalid_code'));
  await assert.rejects(f.service.verify({ transactionId: flow.transactionId, code: '12345678' }, context), errorIs('expired_transaction'));
  assert.equal(f.calls.length, 4);
  const expired = fixture([response(continuation()), response(challenge())]);
  const old = await expired.service.start({ email: 'learner@example.test' }, context); expired.advance(600_001);
  await assert.rejects(expired.service.verify({ transactionId: old.transactionId, code: '12345678' }, context), errorIs('expired_transaction'));
  assert.equal(expired.calls.length, 2);
});

test('resend honors server cooldown, rotates transaction IDs, and shares email send limits across IPs', async () => {
  const f = fixture([response(continuation()), response(challenge()), response(challenge())], { limits: { emailLimit: 2 } });
  const first = await f.service.start({ email: 'Learner@example.test' }, context);
  await assert.rejects(f.service.resend({ transactionId: first.transactionId }, context), errorIs('rate_limited', 429));
  f.advance(60_000);
  const next = await f.service.resend({ transactionId: first.transactionId }, context);
  assert.notEqual(next.transactionId, first.transactionId);
  await assert.rejects(f.service.verify({ transactionId: first.transactionId, code: '12345678' }, context), errorIs('expired_transaction'));
  await assert.rejects(f.service.start({ email: 'learner@example.test' }, { ...context, ip: '203.0.113.8' }), errorIs('rate_limited', 429));
  assert.equal(f.calls.length, 3);
});

test('transaction and rate-map capacity limits fail closed without evicting active users', async () => {
  const f = fixture([response(continuation()), response(challenge())], { limits: { maxFlows: 1 } });
  const flow = await f.service.start({ email: 'first@example.test' }, context);
  await assert.rejects(f.service.start({ email: 'second@example.test' }, context), errorIs('rate_limited', 429));
  await assert.rejects(f.service.verify({ transactionId: flow.transactionId, code: '12345678' }, { ...context, origin: 'https://other.example.test' }),
    errorIs('expired_transaction'));
  assert.equal(f.calls.length, 2);
  const limited = fixture([], { limits: { maxRates: 2 } });
  await assert.rejects(limited.service.start({ email: 'first@example.test' }, context), errorIs('rate_limited', 429));
  assert.equal(limited.calls.length, 0);
});

test('refresh retains private tokens on the server, rotates opaque sessions, binds identity and supports local logout', async () => {
  const f = fixture([response(continuation()), response(challenge()), response(tokens()),
    response(tokens({ access_token: 'renewed-api-token', refresh_token: 'private-new-refresh' }))]);
  const flow = await f.service.start({ email: 'learner@example.test' }, context);
  const signedIn = await f.service.verify({ transactionId: flow.transactionId, code: '12345678' }, context);
  const renewed = await f.service.refresh({ sessionId: signedIn.sessionId }, context);
  assert.notEqual(renewed.sessionId, signedIn.sessionId); assert.equal(renewed.accessToken, 'renewed-api-token');
  assert.equal(renewed.user.email, signedIn.user.email);
  assert.equal(f.calls[3].fields.refresh_token, 'private-refresh-token');
  assert.equal(JSON.stringify(renewed).includes('private-'), false);
  await assert.rejects(f.service.refresh({ sessionId: signedIn.sessionId }, context), errorIs('authentication_required', 401));
  assert.deepEqual(await f.service.logout({ sessionId: renewed.sessionId }, context), { status: 'ok' });
  await assert.rejects(f.service.refresh({ sessionId: renewed.sessionId }, context), errorIs('authentication_required', 401));
});

test('refresh cannot cross accounts or resurrect a session after concurrent logout', async () => {
  let changed = false;
  const f = fixture([response(continuation()), response(challenge()), response(tokens()), response(tokens())], {
    verifyToken: async () => ({ ...principal, subject: changed ? 'different-user' : principal.subject }) });
  const flow = await f.service.start({ email: 'learner@example.test' }, context);
  const login = await f.service.verify({ transactionId: flow.transactionId, code: '12345678' }, context); changed = true;
  await assert.rejects(f.service.refresh({ sessionId: login.sessionId }, context), errorIs('authentication_unavailable'));
  await assert.rejects(f.service.refresh({ sessionId: login.sessionId }, context), errorIs('authentication_required'));
  let release;
  const g = fixture([response(continuation()), response(challenge()), response(tokens()), () => new Promise(resolve => { release = resolve; })]);
  const second = await g.service.start({ email: 'learner@example.test' }, context);
  const session = await g.service.verify({ transactionId: second.transactionId, code: '12345678' }, context);
  const pending = g.service.refresh({ sessionId: session.sessionId }, context);
  await g.service.logout({ sessionId: session.sessionId }, context); release(response(tokens()));
  await assert.rejects(pending, errorIs('authentication_required'));
});

test('redirect, unsupported policy, malformed media and upstream failures never expose diagnostics or follow URLs', async () => {
  const followed = response(continuation()); Object.defineProperty(followed, 'redirected', { value: true });
  const wrongUrl = response(continuation()); Object.defineProperty(wrongUrl, 'url', { value: 'https://evil.example' });
  for (const next of [response({ challenge_type: 'redirect', redirect_uri: 'https://evil.example' }),
    response({ error: 'attributes_required' }, 400), response({ error: 'invalid_grant', suberror: 'mfa_required' }, 400),
    new Response('private upstream diagnostics', { status: 500 }), new Response('', { status: 302, headers: { location: 'https://evil.example' } }),
    new Response(JSON.stringify(continuation()), { headers: { 'content-type': 'text/html' } }), followed, wrongUrl]) {
    const f = fixture([next]);
    await assert.rejects(f.service.start({ email: 'learner@example.test' }, context), error =>
      errorIs('authentication_unavailable')(error) && !error.message.includes('private') && error.cause === undefined);
    assert.equal(f.calls.length, 1);
  }
  const throttled = fixture([new Response('not JSON', { status: 429, headers: { 'retry-after': '120' } })]);
  await assert.rejects(throttled.service.start({ email: 'learner@example.test' }, context), error => errorIs('rate_limited', 429)(error) && error.retryAfter === 120);
});

test('total deadline remains bounded when an upstream ignores abort, and close invalidates all state', async () => {
  const f = fixture([() => new Promise(() => {})], { limits: { timeoutMs: 10 } });
  // Keep the test process alive while the service's unref'd deadline expires.
  const keepAlive = setTimeout(() => {}, 1000);
  try { await assert.rejects(f.service.start({ email: 'learner@example.test' }, context), errorIs('authentication_unavailable')); }
  finally { clearTimeout(keepAlive); f.service.close(); }
  await assert.rejects(f.service.start({ email: 'learner@example.test' }, context), errorIs('authentication_unavailable', 404));
});

test('upstream tokens require the trusted API identity and full delegated scope before any session is issued', async () => {
  for (const badPrincipal of [{ ...principal, issuer: 'https://evil.example' }, { ...principal, subject: '' },
    { ...principal, scopes: ['Sayrove.Read'] }]) {
    const f = fixture([response(continuation()), response(challenge()), response(tokens())], { verifyToken: async () => badPrincipal });
    const flow = await f.service.start({ email: 'learner@example.test' }, context);
    await assert.rejects(f.service.verify({ transactionId: flow.transactionId, code: '12345678' }, context), errorIs('authentication_unavailable'));
    await assert.rejects(f.service.verify({ transactionId: flow.transactionId, code: '12345678' }, context), errorIs('expired_transaction'));
  }
  const oversized = fixture([response({ continuation_token: 'x'.repeat(2048) })], { limits: { maxResponseBytes: 1024 } });
  await assert.rejects(oversized.service.start({ email: 'learner@example.test' }, context), errorIs('authentication_unavailable'));
});

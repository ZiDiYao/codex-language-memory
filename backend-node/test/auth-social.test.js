import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import test from 'node:test';
import { exportJWK, exportPKCS8, generateKeyPair, jwtVerify, SignJWT } from 'jose';
import { createSocialAuthAdapters, SocialAuthError } from '../src/auth-social.js';

const NOW = Date.parse('2026-12-14T12:00:00Z');
const APPLE = 'https://appleid.apple.com';
const key = await generateKeyPair('ES256', { extractable: true });
const rsa = await generateKeyPair('RS256', { extractable: true });
const other = await generateKeyPair('RS256', { extractable: true });
const jwk = { ...await exportJWK(rsa.publicKey), kid: 'test-key', alg: 'RS256', use: 'sig' };
const apple = { enabled: true, clientId: 'com.example.sayrove.web', teamId: 'TEAM123456', keyId: 'KEY1234567',
  privateKey: await exportPKCS8(key.privateKey), redirectUri: 'https://api.example.test/auth/apple/callback' };
const wechat = { enabled: true, appId: 'wx0123456789abcdef', appSecret: 'syntheticAppSecret1234567890',
  redirectUri: 'https://api.example.test/auth/wechat/callback' };
const binding = () => randomBytes(32).toString('base64url');
const json = (body, options = {}) => new Response(JSON.stringify(body), { headers: { 'Content-Type': 'application/json' }, ...options });
const failed = error => error instanceof SocialAuthError && error.code === 'social_auth_failed' && !error.cause;

function wechatHarness({ config = {}, response, fetchImpl, timing = {} } = {}) {
  const calls = [];
  const adapter = createSocialAuthAdapters({ enabled: true, wechat: { ...wechat, ...config }, ...timing }, {
    now: timing.now ?? (() => NOW),
    fetchImpl: fetchImpl ?? (async (url, options) => {
      calls.push({ url: new URL(url), options });
      assert.equal(options.redirect, 'error');
      assert.equal(options.credentials, 'omit');
      if (response) return response(calls.length, url, options);
      return json(calls.length === 1 ? { access_token: 'fixture-access-token', expires_in: 7200, openid: 'openid-user', scope: 'snsapi_login', unionid: 'union-user' }
        : { openid: 'openid-user', unionid: 'union-user', nickname: 'Ignored profile name', email: 'untrusted@example.test' });
    }),
  });
  const browserBinding = binding();
  const authorization = new URL(adapter.begin('wechat', { browserBinding }).authorizationUrl);
  return { adapter, calls, browserBinding, authorization, callback: { state: authorization.searchParams.get('state'), code: 'fixture-code', browserBinding } };
}

async function appleHarness({ claims = {}, header = {}, signingKey = rsa.privateKey, tokenResponse, keyResponse } = {}) {
  const calls = [];
  let nonce;
  const adapter = createSocialAuthAdapters({ enabled: true, apple }, { now: () => NOW, fetchImpl: async (url, options) => {
    calls.push({ url, options });
    assert.equal(options.redirect, 'error');
    if (url === APPLE + '/auth/keys') return keyResponse ? keyResponse() : json({ keys: [jwk] });
    assert.equal(url, APPLE + '/auth/token');
    assert.equal(options.method, 'POST');
    assert.ok(!url.includes('client_secret'));
    const form = new URLSearchParams(options.body);
    assert.equal(form.get('grant_type'), 'authorization_code');
    assert.equal(form.get('redirect_uri'), apple.redirectUri);
    assert.equal(form.get('code_verifier'), null, 'Apple does not document PKCE');
    const client = await jwtVerify(form.get('client_secret'), key.publicKey, {
      issuer: apple.teamId, audience: APPLE, subject: apple.clientId, algorithms: ['ES256'], currentDate: new Date(NOW) });
    assert.equal(client.protectedHeader.kid, apple.keyId);
    assert.equal(client.payload.exp - client.payload.iat, 300);
    const token = await new SignJWT({ iss: APPLE, aud: apple.clientId, sub: 'apple-subject', nonce,
      exp: NOW / 1000 + 3600, iat: NOW / 1000, email: 'relay@example.test', email_verified: 'true', is_private_email: 'true', ...claims })
      .setProtectedHeader({ alg: 'RS256', kid: 'test-key', ...header }).sign(signingKey);
    return tokenResponse ? tokenResponse(token) : json({ id_token: token, token_type: 'bearer', expires_in: 3600 });
  } });
  const browserBinding = binding();
  const authorization = new URL(adapter.begin('apple', { browserBinding }).authorizationUrl);
  nonce = authorization.searchParams.get('nonce');
  return { adapter, calls, authorization, callback: { state: authorization.searchParams.get('state'), code: 'fixture-code', browserBinding } };
}

test('social providers are disabled and incomplete registrations stay hidden without network', async () => {
  let calls = 0;
  for (const config of [{}, { apple, wechat }, { enabled: true }, { enabled: true, apple: { enabled: true, clientId: 'missing-keys' }, wechat: { enabled: true } }]) {
    const adapter = createSocialAuthAdapters(config, { fetchImpl: async () => { calls++; throw new Error(); } });
    assert.deepEqual(adapter.enabledProviders, []);
    for (const name of ['apple', 'wechat', 'constructor', 'toString', '__proto__']) {
      assert.throws(() => adapter.begin(name, { browserBinding: binding() }), SocialAuthError);
      await assert.rejects(adapter.complete(name, { state: 'a'.repeat(64), code: 'code', browserBinding: binding() }), failed);
    }
  }
  assert.equal(calls, 0);
});

test('invalid registration URLs and Apple key material fail with sanitized configuration errors', () => {
  for (const redirectUri of ['http://localhost/callback', 'https://api.example.test/callback?next=evil', 'https://user:pass@api.example.test/callback', 'https://api.example.test/'])
    assert.throws(() => createSocialAuthAdapters({ enabled: true, wechat: { ...wechat, redirectUri } }), SocialAuthError);
  assert.throws(() => createSocialAuthAdapters({ enabled: true, apple: { ...apple, privateKey: 'secret-invalid-key-material' } }),
    error => error instanceof SocialAuthError && !error.message.includes('secret-invalid'));
});

test('Apple authorization uses state, nonce, exact callback and documented form_post code flow', async () => {
  const { adapter, authorization, callback } = await appleHarness();
  assert.deepEqual(adapter.enabledProviders, ['apple']);
  assert.equal(authorization.origin + authorization.pathname, APPLE + '/auth/authorize');
  assert.equal(authorization.searchParams.get('response_type'), 'code');
  assert.equal(authorization.searchParams.get('response_mode'), 'form_post');
  assert.equal(authorization.searchParams.get('redirect_uri'), apple.redirectUri);
  assert.equal(authorization.searchParams.get('code_challenge'), null);
  assert.equal(callback.state.length, 64);
  assert.ok(authorization.searchParams.get('nonce').length >= 43);
  assert.ok(!authorization.href.includes(apple.privateKey));
  assert.deepEqual(await adapter.complete('apple', callback), { provider: 'apple', issuer: APPLE, subject: 'apple-subject',
    email: 'relay@example.test', emailVerified: true, privateEmail: true });
});

test('Apple rejects forged signatures, wrong issuer/audience/nonce, expired or future tokens and unsafe key headers', async () => {
  for (const options of [{ signingKey: other.privateKey }, { claims: { iss: 'https://evil.example' } },
    { claims: { aud: 'another-client' } }, { claims: { nonce: 'wrong-nonce' } }, { claims: { nonce: undefined } },
    { claims: { exp: NOW / 1000 - 20 } }, { claims: { iat: NOW / 1000 + 60 } },
    { claims: { sub: '' } }, { claims: { email_verified: 'maybe' } }, { header: { jku: 'https://evil.example/keys' } }]) {
    const { adapter, callback } = await appleHarness(options);
    await assert.rejects(adapter.complete('apple', callback), failed);
  }
});

test('Apple verifies only its fixed JWKS endpoint and never exposes provider tokens or unverified email', async () => {
  const { adapter, callback, calls } = await appleHarness({ claims: { email_verified: false } });
  const identity = await adapter.complete('apple', callback);
  assert.equal(identity.email, null);
  assert.equal(identity.emailVerified, false);
  assert.deepEqual(calls.map(call => call.url), [APPLE + '/auth/token', APPLE + '/auth/keys']);
  assert.ok(!('id_token' in identity) && !('access_token' in identity));
  const bad = await appleHarness({ keyResponse: () => json({ keys: [{ ...jwk, kty: 'oct', k: 'attacker-key' }] }) });
  await assert.rejects(bad.adapter.complete('apple', bad.callback), failed);
});

test('WeChat website authorization uses snsapi_login and app-specific openid identity only', async () => {
  const { adapter, authorization, callback, calls } = wechatHarness();
  assert.equal(authorization.origin + authorization.pathname, 'https://open.weixin.qq.com/connect/qrconnect');
  assert.equal(authorization.searchParams.get('scope'), 'snsapi_login');
  assert.equal(authorization.searchParams.get('appid'), wechat.appId);
  assert.equal(authorization.hash, '#wechat_redirect');
  assert.ok(!authorization.href.includes(wechat.appSecret));
  const identity = await adapter.complete('wechat', callback);
  assert.deepEqual(identity, { provider: 'wechat', issuer: 'https://open.weixin.qq.com', subject: wechat.appId + ':openid-user',
    email: null, emailVerified: false, unionId: null, unionIdNamespace: null });
  assert.deepEqual(calls.map(call => call.url.origin + call.url.pathname), [
    'https://api.weixin.qq.com/sns/oauth2/access_token', 'https://api.weixin.qq.com/sns/userinfo']);
  assert.equal(calls[0].url.searchParams.get('secret'), wechat.appSecret);
  assert.equal(calls[1].url.searchParams.get('access_token'), 'fixture-access-token');
});

test('different WeChat apps never share a primary subject; unionid is optional trusted-owner metadata', async () => {
  const first = wechatHarness({ config: { unionIdNamespace: 'verified-owner' } });
  const second = wechatHarness({ config: { appId: 'wxfedcba9876543210', unionIdNamespace: 'verified-owner' } });
  const one = await first.adapter.complete('wechat', first.callback);
  const two = await second.adapter.complete('wechat', second.callback);
  assert.notEqual(one.subject, two.subject);
  assert.equal(one.unionId, two.unionId);
  assert.equal(one.unionIdNamespace, 'verified-owner');
  assert.ok(!('accountId' in one) && !('session' in one));
});

test('transactions reject changed browser binding, wrong provider, expiry and callback replay before network', async () => {
  let clock = NOW;
  const fixture = wechatHarness({ timing: { now: () => clock, transactionTtlMs: 1000 } });
  await assert.rejects(fixture.adapter.complete('wechat', { ...fixture.callback, browserBinding: binding() }), failed);
  await assert.rejects(fixture.adapter.complete('apple', fixture.callback), failed);
  assert.equal(fixture.calls.length, 0);
  await fixture.adapter.complete('wechat', fixture.callback);
  const count = fixture.calls.length;
  await assert.rejects(fixture.adapter.complete('wechat', fixture.callback), failed);
  assert.equal(fixture.calls.length, count);
  const next = fixture.adapter.begin('wechat', { browserBinding: fixture.browserBinding });
  clock += 1000;
  await assert.rejects(fixture.adapter.complete('wechat', { ...fixture.callback, state: new URL(next.authorizationUrl).searchParams.get('state') }), failed);
  assert.equal(fixture.calls.length, count);
});

test('one-use consumption is atomic across concurrent callbacks and provider failure cannot retry the same state', async () => {
  const fixture = wechatHarness();
  const results = await Promise.allSettled([fixture.adapter.complete('wechat', fixture.callback), fixture.adapter.complete('wechat', fixture.callback)]);
  assert.equal(results.filter(result => result.status === 'fulfilled').length, 1);
  assert.equal(fixture.calls.length, 2);
  const denied = wechatHarness({ response: () => json({ errcode: 40029, errmsg: 'private-provider-error-' + wechat.appSecret }) });
  await assert.rejects(denied.adapter.complete('wechat', denied.callback), error => failed(error) && !error.message.includes(wechat.appSecret));
  await assert.rejects(denied.adapter.complete('wechat', denied.callback), failed);
  assert.equal(denied.calls.length, 1);
});

test('pending transactions have bounded capacity and expired entries are reclaimed', () => {
  let clock = NOW;
  const adapter = createSocialAuthAdapters({ enabled: true, wechat, maxTransactions: 1, transactionTtlMs: 1000 }, { now: () => clock });
  for (const browserBinding of ['', 'short', 'x'.repeat(129), 'x'.repeat(42) + '\n'])
    assert.throws(() => adapter.begin('wechat', { browserBinding }), SocialAuthError);
  adapter.begin('wechat', { browserBinding: binding() });
  assert.throws(() => adapter.begin('wechat', { browserBinding: binding() }), SocialAuthError);
  clock += 1000;
  assert.ok(adapter.begin('wechat', { browserBinding: binding() }).authorizationUrl);
});

test('WeChat rejects userinfo/openid or unionid substitution and wrong scope', async () => {
  for (const mutation of ['openid', 'unionid', 'scope']) {
    const fixture = wechatHarness({ response: call => json(call === 1 ? {
      access_token: 'fixture-token', expires_in: 7200, openid: 'openid-user', unionid: 'union-user', scope: mutation === 'scope' ? 'snsapi_userinfo' : 'snsapi_login',
    } : { openid: mutation === 'openid' ? 'someone-else' : 'openid-user', unionid: mutation === 'unionid' ? 'another-owner' : 'union-user' }) });
    await assert.rejects(fixture.adapter.complete('wechat', fixture.callback), failed);
  }
});

test('redirected, malformed, oversized and non-JSON vendor responses fail without following a redirect', async () => {
  for (const response of [() => json({ ignored: true }, { status: 302 }),
    () => Object.defineProperty(json({}), 'redirected', { value: true }),
    () => Object.defineProperty(json({}), 'url', { value: 'https://evil.example/credentials' }),
    () => new Response('<html>not JSON</html>', { headers: { 'Content-Type': 'text/html' } }),
    () => json([], {}), () => new Response('{bad', { headers: { 'Content-Type': 'application/json' } }),
    () => json({ padded: 'x'.repeat(33000) }),
    () => json({}, { headers: { 'Content-Type': 'application/json', 'Content-Length': '99999999' } })]) {
    const fixture = wechatHarness({ response });
    await assert.rejects(fixture.adapter.complete('wechat', fixture.callback), failed);
    assert.equal(fixture.calls.length, 1);
  }
});

test('one overall deadline bounds a transport that ignores AbortSignal', async () => {
  let signal;
  const fixture = wechatHarness({ timing: { deadlineMs: 20 }, fetchImpl: async (url, options) => {
    signal = options.signal; return new Promise(() => {});
  } });
  const start = Date.now();
  await assert.rejects(fixture.adapter.complete('wechat', fixture.callback), failed);
  assert.ok(Date.now() - start < 1000);
  assert.equal(signal.aborted, true);
});

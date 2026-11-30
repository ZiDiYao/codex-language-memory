import assert from 'node:assert/strict';
import test from 'node:test';
import { createServer, request as httpRequest } from 'node:http';
import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT } from 'jose';
import { createApp } from '../src/app.js';
import { loadConfig } from '../src/config.js';
import { createTokenVerifier } from '../src/auth.js';

const keys = await generateKeyPair('RS256', { extractable: true });
const jwks = createLocalJWKSet({ keys: [{ ...await exportJWK(keys.publicKey), kid: 'feedback-fixture', alg: 'RS256' }] });
async function fixture(t) {
  let handler;
  const server = createServer((request, response) => handler(request, response));
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  const base = `http://127.0.0.1:${server.address().port}`;
  t.after(async () => { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); });
  const config = loadConfig({ DATABASE_URL: 'postgresql://unused/feedback-fixture', PUBLIC_URL: base,
    AUTH_ISSUER: 'https://issuer.example/', AUTH_AUDIENCE: base + '/mcp', AUTH_JWKS_URL: 'https://issuer.example/jwks',
    CLOUD_ALLOW_INSECURE_LOCAL: 'true', WEB_ALLOWED_ORIGINS: 'https://learn.example' });
  const calls = [], logs = [], state = { result: { status: 'unavailable' }, error: null };
  handler = createApp({ config, verifyToken: createTokenVerifier(config, { jwks }), logger: { error: code => logs.push(code) },
    repositoryFactory: principal => ({ async feedback_contact() {
      calls.push(principal); if (state.error) throw state.error; return state.result;
    } }) });
  async function token(subject = 'alice', scope = 'memory:read memory:write') {
    return new SignJWT({ iss: config.authIssuer, sub: subject, aud: config.authAudience, scope,
      exp: Math.floor(Date.now() / 1000) + 120 }).setProtectedHeader({ alg: 'RS256', kid: 'feedback-fixture' }).sign(keys.privateKey);
  }
  async function call(path = '/v1/feedback/contact', { subject, scope, authorization, body, headers = {}, ...options } = {}) {
    return fetch(base + path, { ...options, headers: { Authorization: authorization ?? `Bearer ${await token(subject, scope)}`,
      ...(body === undefined ? {} : { 'Content-Type': 'application/json' }), ...headers },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  }
  return { base, call, calls, logs, state, token };
}

test('fixed authenticated contact read exposes only ready/unavailable states with no-store caching', async t => {
  const f = await fixture(t), unavailable = await f.call();
  assert.equal(unavailable.status, 200); assert.equal(unavailable.headers.get('cache-control'), 'no-store');
  assert.deepEqual(await unavailable.json(), { status: 'unavailable' });
  f.state.result = { status: 'ready', href: 'mailto:owner%40example.test?subject=Sayrove%20feedback' };
  const ready = await f.call('/v1/feedback/contact', { subject: 'bob' });
  assert.equal(ready.status, 200); assert.deepEqual(await ready.json(), f.state.result);
  assert.deepEqual(f.calls.map(principal => principal.subject), ['alice', 'bob']); assert.deepEqual(f.logs, []);
});

test('contact route denies unauthenticated/insufficient scope, every write method, query and GET body before config access', async t => {
  const f = await fixture(t);
  assert.equal((await f.call('/v1/feedback/contact', { authorization: '' })).status, 401);
  assert.equal((await f.call('/v1/feedback/contact', { scope: 'memory:write' })).status, 403);
  assert.equal((await f.call('/v1/feedback/contact', { scope: 'memory:read' })).status, 403);
  for (const method of ['POST', 'PUT', 'PATCH', 'DELETE'])
    assert.equal((await f.call('/v1/feedback/contact', { method, body: { email: 'injected@example.test' } })).status, 405);
  for (const query of ['?email=injected@example.test', '?tenant_id=other', '?subject=changed', '?key=feedback', '?email=a&email=b'])
    assert.equal((await f.call('/v1/feedback/contact' + query)).status, 422);
  const authorization = `Bearer ${await f.token()}`;
  for (const headers of [{ 'Content-Length': '2' }, { 'Transfer-Encoding': 'chunked' }]) {
    const status = await new Promise((resolve, reject) => {
      const request = httpRequest(f.base + '/v1/feedback/contact', { method: 'GET', headers: {
        Authorization: authorization, 'Content-Type': 'application/json', ...headers,
      } }, response => { response.resume(); response.on('end', () => resolve(response.statusCode)); });
      request.on('error', reject); request.end('{}');
    });
    assert.equal(status, 422);
  }
  assert.equal((await f.call('/v1/feedback/contact/')).status, 404); assert.deepEqual(f.calls, []);
});

test('contact reads use exact trusted-origin CORS and cannot expose repository failures', async t => {
  const f = await fixture(t), headers = { Origin: 'https://learn.example' };
  const preflight = await f.call('/v1/feedback/contact', { method: 'OPTIONS', headers: { ...headers,
    'Access-Control-Request-Method': 'GET', 'Access-Control-Request-Headers': 'Authorization' } });
  assert.equal(preflight.status, 204); assert.equal(preflight.headers.get('access-control-allow-methods'), 'GET');
  assert.equal((await f.call('/v1/feedback/contact', { headers: { Origin: 'https://evil.example' } })).status, 403);
  const ready = await f.call('/v1/feedback/contact', { headers });
  assert.equal(ready.headers.get('access-control-allow-origin'), headers.Origin);
  f.state.error = new Error('private contact/database information');
  const error = await f.call('/v1/feedback/contact', { headers });
  assert.equal(error.status, 503); assert.deepEqual(await error.json(), { error: 'unavailable' });
  assert.equal(error.headers.get('access-control-allow-origin'), headers.Origin);
  assert.deepEqual(f.logs, ['cloud_repository_failed']);
});

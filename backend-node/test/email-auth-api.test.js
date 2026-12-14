import assert from 'node:assert/strict';
import test from 'node:test';
import { createServer } from 'node:http';
import { createApp, emailClientAddress } from '../src/app.js';
import { EmailAuthError } from '../src/email-auth.js';

const origin = 'https://learn.example';
async function fixture(t, enabled = true) {
  let handler;
  const server = createServer((req, res) => handler(req, res));
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); });
  const base = `http://127.0.0.1:${server.address().port}`;
  const calls = [], logs = [], state = { error: null };
  const emailAuth = Object.fromEntries(['start', 'verify', 'resend', 'refresh', 'logout'].map(action => [action,
    async (input, context) => { calls.push({ action, input, context }); if (state.error) throw state.error; return { status: 'ok' }; }]));
  handler = createApp({ config: { publicUrl: base, authIssuer: 'https://issuer.example/',
    authAudience: 'api', requiredScopes: ['read'], webAllowedOrigins: [origin], emailAuth: { enabled } },
    verifyToken: async () => { throw new Error('Email routes must not require a bearer'); },
    repositoryFactory: () => { throw new Error('Email routes must not read learning data'); },
    emailAuth, logger: { error: value => logs.push(value) } });
  const call = (action = 'start', options = {}) => fetch(base + '/v1/auth/email/' + action, {
    method: 'POST', ...options, headers: { Origin: origin, 'Content-Type': 'application/json', ...options.headers },
    body: options.body ?? '{}',
  });
  return { call, calls, logs, state };
}

test('email routes are anonymous exact-origin JSON operations without data access or caching', async t => {
  const f = await fixture(t);
  for (const action of ['start', 'verify', 'resend', 'refresh', 'logout']) {
    const response = await f.call(action);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('access-control-allow-origin'), origin);
    assert.equal(response.headers.get('access-control-allow-credentials'), null);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    assert.equal(response.headers.get('pragma'), 'no-cache');
    assert.deepEqual(await response.json(), { status: 'ok' });
  }
  assert.deepEqual(f.calls.map(call => call.action), ['start', 'verify', 'resend', 'refresh', 'logout']);
  assert.ok(f.calls.every(call => call.context.origin === origin && call.context.ip === '127.0.0.1'));
  assert.deepEqual(f.logs, []);
});

test('email route preflight stays narrow and hostile/missing origins are rejected before service calls', async t => {
  const f = await fixture(t);
  const preflight = await f.call('verify', { method: 'OPTIONS', body: undefined,
    headers: { 'Access-Control-Request-Method': 'POST', 'Access-Control-Request-Headers': 'Content-Type' } });
  assert.equal(preflight.status, 204);
  assert.equal(preflight.headers.get('access-control-allow-methods'), 'POST');
  assert.equal((await f.call('start', { headers: { Origin: 'https://evil.example' } })).status, 403);
  assert.equal((await f.call('start', { headers: { Origin: '' } })).status, 403);
  assert.equal((await f.call('start', { headers: { Origin: 'null' } })).status, 403);
  const noOrigin = await fetch('http://127.0.0.1:' + new URL(preflight.url).port + '/v1/auth/email/start', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
  assert.equal(noOrigin.status, 403);
  assert.deepEqual(f.calls, []);
});

test('email routes reject query tokens, wrong methods/content type, oversized/malformed bodies and unknown paths', async t => {
  const f = await fixture(t);
  assert.equal((await f.call('start?email=private@example.test')).status, 422);
  assert.equal((await f.call('start', { method: 'DELETE' })).status, 405);
  assert.equal((await f.call('start', { headers: { 'Content-Type': 'text/plain' } })).status, 415);
  assert.equal((await f.call('start', { body: '{bad' })).status, 422);
  assert.equal((await f.call('start', { body: JSON.stringify({ email: 'x'.repeat(5000) }) })).status, 413);
  assert.equal((await f.call('proxy')).status, 403);
  assert.deepEqual(f.calls, []);
});

test('email auth errors are sanitized with bounded retry headers and disabled auth fails closed', async t => {
  const f = await fixture(t);
  f.state.error = new EmailAuthError(429, 'rate_limited', 42);
  const response = await f.call();
  assert.equal(response.status, 429);
  assert.equal(response.headers.get('retry-after'), '42');
  assert.deepEqual(await response.json(), { error: 'rate_limited', retryAfter: 42 });
  assert.deepEqual(f.logs, []);
  const disabled = await fixture(t, false);
  assert.equal((await disabled.call()).status, 503);
  assert.deepEqual(disabled.calls, []);
});

test('client addresses never trust forwarding headers unless the App Service proxy is explicitly enabled', () => {
  const request = { socket: { remoteAddress: '10.0.0.2' }, headers: { 'client-ip': '192.0.2.12',
    'x-forwarded-for': '192.0.2.99', 'x-client-ip': '192.0.2.88' } };
  assert.equal(emailClientAddress(request, {}), '10.0.0.2');
  assert.equal(emailClientAddress(request, { emailAuthProxy: 'azure-app-service' }), '192.0.2.12');
  request.headers['client-ip'] = '192.0.2.12:4321';
  assert.equal(emailClientAddress(request, { emailAuthProxy: 'azure-app-service' }), '192.0.2.12');
  request.headers['client-ip'] = '192.0.2.12, 192.0.2.99';
  assert.equal(emailClientAddress(request, { emailAuthProxy: 'azure-app-service' }), '10.0.0.2');
});

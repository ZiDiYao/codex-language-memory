import test from 'node:test';
import assert from 'node:assert/strict';
import { createEmailAuthClient, EmailAuthError } from '../web/email-auth.js';
import { CloudAuthError, CloudSession } from '../web/cloud-auth.js';
import { createEmailLogin, emailLoginMarkup } from '../web/email-login.js';
import { emailAuthMessages } from '../web/email-auth-i18n.js';
import { loadWebConfig, webResponseHeaders } from '../frontend-web/server.mjs';
import { validateCloudConfig } from '../web/cloud-transport.js';

const issuer = 'https://11111111-1111-4111-8111-111111111111.ciamlogin.com/11111111-1111-4111-8111-111111111111/v2.0';
const config = { apiBaseUrl: 'https://api.sayrove.example', entraIssuer: issuer };
const id = letter => letter.repeat(43);
const jwt = (now, sub = 'api-subject') => 'header.' + Buffer.from(JSON.stringify({ iss: issuer, sub, exp: Math.floor(now / 1000) + 3600 })).toString('base64url') + '.signature';
const authenticated = (now, patch = {}) => ({ accessToken: jwt(now), expiresIn: 3600, sessionId: id('s'), user: { sub: 'api-subject', email: 'learner@example.test' }, ...patch });
const challenge = { status: 'code_required', transactionId: id('t'), expiresIn: 600, resendAfter: 30, codeLength: 6 };
const json = (data, status = 200) => Response.json(data, { status });
const deferred = () => { let resolve; const promise = new Promise(done => { resolve = done; }); return { promise, resolve }; };
function clientFixture() {
  let time = 1700000000000, handler;
  const calls = [];
  const client = createEmailAuthClient(config, { now: () => time,
    fetchImpl: async (url, options) => {
      const op = url.pathname.split('/').at(-1); calls.push({ url, options, op, body: JSON.parse(options.body) });
      return handler ? handler(op, calls.at(-1).body) : json(op === 'start' || op === 'resend' ? challenge : op === 'logout' ? { status: 'ok' } : authenticated(time));
    } });
  return { client, calls, now: () => time, advance(value) { time += value; }, handle(value) { handler = value; } };
}
async function signIn(f) { await f.client.startEmail('learner@example.test'); await f.client.verifyEmail('123456'); }

test('inline email makes only fixed JSON API calls and never sends cookies, credentials in URLs or hosted sign-in', async () => {
  const f = clientFixture();
  await f.client.initialize(); await f.client.checkSession();
  assert.equal(f.calls.length, 0, 'loading the form must not start SSO or send an email');
  assert.equal(f.client.loginWithRedirect, undefined);
  await f.client.startEmail('  learner@example.test  '); await f.client.verifyEmail('123456');
  assert.equal(await f.client.isAuthenticated(), true);
  for (const call of f.calls) {
    assert.equal(call.url.origin, config.apiBaseUrl); assert.equal(call.url.search, '');
    assert.equal(call.options.method, 'POST'); assert.equal(call.options.credentials, 'omit');
    assert.equal(call.options.cache, 'no-store'); assert.equal(call.options.redirect, 'error');
    assert.deepEqual(call.options.headers, { 'Content-Type': 'application/json' });
  }
  assert.deepEqual(f.calls[0].body, { email: 'learner@example.test' });
  assert.deepEqual(f.calls[1].body, { transactionId: id('t'), code: '123456' });
  assert.deepEqual(await f.client.getUser(), { sub: 'api-subject', email: 'learner@example.test' });
  assert.equal(await new CloudSession(f.client, { issuer }).getToken(), jwt(f.now()));
});

test('malformed email/code/challenge responses cannot create an authenticated session', async () => {
  const f = clientFixture();
  await assert.rejects(f.client.startEmail('not-an-email'), /invalid_email/); assert.equal(f.calls.length, 0);
  f.handle(() => json({ ...challenge, transactionId: 'guessable' }));
  await assert.rejects(f.client.startEmail('learner@example.test'));
  assert.equal(await f.client.isAuthenticated(), false);
});

test('resend replaces its opaque transaction and change-email rejects a late verification result', async () => {
  const f = clientFixture(); await f.client.startEmail('learner@example.test');
  f.handle(op => json(op === 'resend' ? { ...challenge, transactionId: id('n') } : authenticated(f.now())));
  await f.client.resendEmail();
  const pending = deferred(); f.handle(() => pending.promise);
  const verifying = f.client.verifyEmail('123456');
  assert.equal(f.calls.at(-1).body.transactionId, id('n'));
  f.client.cancelEmailFlow(); pending.resolve(json(authenticated(f.now())));
  await assert.rejects(verifying, /accountChanged/); assert.equal(await f.client.isAuthenticated(), false);
});

test('concurrent access requests share one refresh and accept its rotated session identity', async () => {
  const f = clientFixture(); await signIn(f); f.advance(3550000);
  const pending = deferred(); f.handle(() => pending.promise);
  const first = f.client.getTokenSilently(), second = f.client.getTokenSilently();
  assert.equal(f.calls.filter(call => call.op === 'refresh').length, 1);
  const fresh = authenticated(f.now(), { sessionId: id('r') }); pending.resolve(json(fresh));
  assert.deepEqual(await Promise.all([first, second]), [fresh.accessToken, fresh.accessToken]);
  f.handle(() => json({ status: 'ok' })); await f.client.logout();
  assert.equal(f.calls.at(-1).body.sessionId, id('r'));
});

test('logout invalidates in-flight refresh so it cannot restore credentials or profile', async () => {
  const f = clientFixture(); await signIn(f); f.advance(3550000);
  const pending = deferred(); f.handle(op => op === 'refresh' ? pending.promise : json({ status: 'ok' }));
  const refreshing = f.client.getTokenSilently(); await f.client.logout();
  pending.resolve(json(authenticated(f.now()))); await assert.rejects(refreshing, /accountChanged/);
  assert.equal(await f.client.isAuthenticated(), false); assert.equal(await f.client.getUser(), undefined);
  await assert.rejects(f.client.getTokenSilently(), /authenticationRequired/);
});

test('refresh cannot silently change the account and server diagnostic text stays private', async () => {
  const f = clientFixture(); await signIn(f); const session = new CloudSession(f.client, { issuer }); await session.getToken();
  f.advance(3550000); f.handle(() => json(authenticated(f.now(), { accessToken: jwt(f.now(), 'someone-else'), user: { sub: 'someone-else' } })));
  await assert.rejects(session.getToken(), /accountChanged/); assert.equal(session.blocked, true);
  const g = clientFixture(); g.handle(() => json({ error: 'invalid_code', error_description: 'private-credential-value', trace_id: 'private-trace' }, 400));
  await assert.rejects(g.client.startEmail('learner@example.test'), error => error instanceof EmailAuthError && error.code === 'invalid_code' && !String(error).includes('private'));
});

function domFixture() {
  const nodes = new Map(); let focused;
  function node(key) {
    const value = { value: '', hidden: false, disabled: false, textContent: '', dataset: {}, attributes: {}, handlers: new Map(),
      setAttribute(name, value) { this.attributes[name] = value; }, removeAttribute(name) { delete this.attributes[name]; },
      addEventListener(type, callback) { this.handlers.set(type, callback); }, removeEventListener(type) { this.handlers.delete(type); },
      focus() { focused = key; }, fire(type) { return this.handlers.get(type)?.({ preventDefault() {} }); } };
    nodes.set(key, value); return value;
  }
  for (const key of ['[data-email-form]', '[data-code-form]', '[data-email-address]', '[data-email-code]', '[data-email-continue]',
    '[data-email-verify]', '[data-email-code-label]', '[data-email-resend]', '[data-email-change]', '#cloud-email-error', '[data-email-status]', '[data-email-sent]']) node(key);
  const root = node('root'); root.querySelector = key => nodes.get(key); root.querySelectorAll = () => [];
  let time = 0, timerId = 0; const timers = new Map();
  return { root, get: key => nodes.get(key), focused: () => focused, now: () => time,
    setTimer(callback) { timers.set(++timerId, callback); return timerId; }, clearTimer(id) { timers.delete(id); },
    tick(ms) { time += ms; const callbacks = [...timers.values()]; timers.clear(); callbacks.forEach(callback => callback()); } };
}

test('email form focuses the code, enforces resend cooldown, reports invalid codes and returns to email', async () => {
  const dom = domFixture(); let starts = 0, resends = 0, verifies = 0, cancels = 0;
  const client = { async startEmail() { ++starts; return { ...challenge, resendAfter: 2 }; },
    async verifyEmail() { ++verifies; throw new EmailAuthError('invalid_code'); },
    async resendEmail() { ++resends; return { ...challenge, resendAfter: 2 }; }, cancelEmailFlow() { ++cancels; } };
  const view = createEmailLogin({ ...dom, client }); dom.get('[data-email-address]').value = 'learner@example.test';
  await dom.get('[data-email-form]').fire('submit');
  assert.equal(starts, 1); assert.equal(dom.get('[data-email-form]').hidden, true); assert.equal(dom.focused(), '[data-email-code]');
  assert.equal(dom.get('[data-email-resend]').disabled, true); await dom.get('[data-email-resend]').fire('click'); assert.equal(resends, 0);
  dom.tick(2000); assert.equal(dom.get('[data-email-resend]').disabled, false);
  await dom.get('[data-email-resend]').fire('click'); assert.equal(resends, 1);
  dom.get('[data-email-code]').value = '123456'; await dom.get('[data-code-form]').fire('submit');
  assert.equal(verifies, 1); assert.equal(dom.get('#cloud-email-error').hidden, false); assert.match(dom.get('#cloud-email-error').textContent, /doesn’t match/);
  dom.get('[data-email-change]').fire('click'); assert.equal(cancels, 1); assert.equal(dom.get('[data-code-form]').hidden, true);
  assert.equal(dom.focused(), '[data-email-address]'); view.dispose();
});

test('change-email and disposed views ignore old asynchronous UI completions', async () => {
  const dom = domFixture(), pending = deferred(); let authenticated = 0, cancelled = 0;
  const client = { startEmail() { return pending.promise; }, cancelEmailFlow() { ++cancelled; } };
  const view = createEmailLogin({ ...dom, client, onAuthenticated() { ++authenticated; } });
  dom.get('[data-email-address]').value = 'learner@example.test'; const starting = dom.get('[data-email-form]').fire('submit');
  dom.get('[data-email-change]').fire('click'); pending.resolve(challenge); await starting;
  assert.equal(cancelled, 1); assert.equal(authenticated, 0); assert.equal(dom.get('[data-code-form]').hidden, true);
  view.dispose(); assert.equal(dom.get('[data-email-form]').handlers.size, 0);
});

test('inline UI has complete six-language copy and accessible form fields', () => {
  const keys = Object.keys(emailAuthMessages.en).sort();
  for (const copy of Object.values(emailAuthMessages)) assert.deepEqual(Object.keys(copy).sort(), keys);
  const markup = emailLoginMarkup();
  for (const value of ['type="email"', 'autocomplete="email"', 'autocomplete="one-time-code"', 'inputmode="numeric"', 'role="alert"', 'aria-live="polite"']) assert.ok(markup.includes(value));
  assert.doesNotMatch(markup, /Microsoft|Azure|WeChat|Apple|Instagram/);
});

test('email feature flag is boolean and removes hosted authentication origins from the inline CSP', () => {
  const env = { AUTH_PROVIDER: 'entra', PUBLIC_URL: 'https://app.sayrove.example', API_BASE_URL: config.apiBaseUrl,
    ENTRA_AUTHORITY: 'https://exampletenant.ciamlogin.com/11111111-1111-4111-8111-111111111111',
    ENTRA_CLIENT_ID: '00000000-0000-4000-8000-000000000001', ENTRA_ISSUER: issuer,
    ENTRA_API_SCOPES: 'api://00000000-0000-4000-8000-000000000002/Sayrove.Read', ENTRA_EMAIL_OTP_ENABLED: 'true' };
  const loaded = loadWebConfig(env); assert.equal(loaded.publicConfig.entraEmailOtp, true);
  assert.equal(validateCloudConfig(loaded.publicConfig, env.PUBLIC_URL).entraEmailOtp, true);
  for (const flag of ['TRUE', '1', 'yes']) assert.throws(() => loadWebConfig({ ...env, ENTRA_EMAIL_OTP_ENABLED: flag }));
  assert.throws(() => validateCloudConfig({ ...loaded.publicConfig, entraEmailOtp: 'true' }, env.PUBLIC_URL));
  const csp = webResponseHeaders(loaded)['Content-Security-Policy']; assert.match(csp, /frame-src 'none'/);
  assert.doesNotMatch(csp, /ciamlogin/);
});

test('successful email verification retries only library loading after a transient mount failure', async () => {
  const dom = domFixture(); let verified = 0, mounts = 0;
  const client = { async startEmail() { return challenge; }, async verifyEmail() { ++verified; }, cancelEmailFlow() {} };
  createEmailLogin({ ...dom, client, async onAuthenticated() { if (++mounts === 1) throw new Error('disconnected'); } });
  dom.get('[data-email-address]').value = 'learner@example.test'; await dom.get('[data-email-form]').fire('submit');
  dom.get('[data-email-code]').value = '123456'; await dom.get('[data-code-form]').fire('submit');
  assert.equal(dom.get('[data-email-code]').hidden, true); assert.equal(dom.get('[data-email-resend]').hidden, true);
  assert.match(dom.get('#cloud-email-error').textContent, /email is verified/);
  assert.equal(dom.get('[data-email-verify]').textContent, 'Try loading again');
  await dom.get('[data-code-form]').fire('submit');
  assert.equal(verified, 1); assert.equal(mounts, 2); assert.equal(dom.get('[data-code-form]').handlers.size, 0);
});

test('a paused authentication boundary offers restart rather than retrying a blocked session', async () => {
  const dom = domFixture(); let mounts = 0, logouts = 0;
  const client = { async startEmail() { return challenge; }, async verifyEmail() {}, async logout() { ++logouts; }, cancelEmailFlow() {} };
  createEmailLogin({ ...dom, client, async onAuthenticated() { ++mounts; throw new CloudAuthError(); } });
  dom.get('[data-email-address]').value = 'learner@example.test'; await dom.get('[data-email-form]').fire('submit');
  dom.get('[data-email-code]').value = '123456'; await dom.get('[data-code-form]').fire('submit');
  assert.equal(dom.get('[data-email-verify]').textContent, 'Sign in again');
  await dom.get('[data-code-form]').fire('submit'); assert.equal(logouts, 1); assert.equal(mounts, 1);
});

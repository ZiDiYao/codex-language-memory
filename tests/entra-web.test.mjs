import test from 'node:test';
import assert from 'node:assert/strict';
import { loadWebConfig, webResponseHeaders } from '../frontend-web/server.mjs';
import { createAzureWebFiles } from '../frontend-web/azure-config.mjs';
import { validateCloudConfig } from '../web/cloud-transport.js';
import { CloudSession } from '../web/cloud-auth.js';
import { createEntraClient, msalOptions } from '../web/entra-auth.js';

const tenant = '11111111-1111-4111-8111-111111111111';
const clientId = '00000000-0000-4000-8000-000000000001';
const apiId = '00000000-0000-4000-8000-000000000002';
const objectId = '00000000-0000-4000-8000-000000000003';
const issuer = `https://${tenant}.ciamlogin.com/${tenant}/v2.0`;
const environment = { PUBLIC_URL: 'https://app.sayrove.example', API_BASE_URL: 'https://api.sayrove.example',
  AUTH_PROVIDER: 'entra', ENTRA_AUTHORITY: `https://exampletenant.ciamlogin.com/${tenant}`,
  ENTRA_CLIENT_ID: clientId, ENTRA_ISSUER: issuer,
  ENTRA_API_SCOPES: `api://${apiId}/Sayrove.Read api://${apiId}/Sayrove.Write`,
  DATABASE_URL: 'private-value', ENTRA_CLIENT_SECRET: 'private-value' };
const config = loadWebConfig(environment).publicConfig;
const origin = environment.PUBLIC_URL;
const token = (extra = {}) => ['header', Buffer.from(JSON.stringify({ iss: issuer, sub: 'api-subject',
  tid: tenant, oid: objectId, ...extra })).toString('base64url'), 'signature'].join('.');
function fixture() {
  let active, result = { account: { tenantId: tenant, localAccountId: objectId, homeAccountId: objectId + '.' + tenant,
    username: 'learner@example.test', name: 'Learner' }, accessToken: token(), idTokenClaims: { sub: 'different-spa-subject' } };
  const calls = [];
  const pca = { async initialize() { calls.push('initialize'); }, getActiveAccount() { return active; },
    setActiveAccount(value) { active = value; }, async ssoSilent(request) { calls.push(['silent', request]); return result; },
    async loginPopup(request) { calls.push(['popup', request]); return result; },
    async acquireTokenSilent(request) { calls.push(['token', request]); return result; },
    async logoutPopup(request) { calls.push(['logout', request]); active = undefined; } };
  return { pca, calls, client: createEntraClient(pca, config, origin), setResult(value) { result = value; },
    get result() { return result; } };
}

test('Entra public config excludes service credentials and rejects substituted authorities/scopes', () => {
  assert.equal(config.authProvider, 'entra');
  assert.deepEqual(validateCloudConfig(config, origin), config);
  assert.equal(JSON.stringify(config).includes('private-value'), false);
  for (const patch of [
    { ENTRA_AUTHORITY: 'https://evil.example/' + tenant },
    { ENTRA_AUTHORITY: 'https://exampletenant.ciamlogin.com/common' },
    { ENTRA_ISSUER: issuer.replace(tenant + '.ciamlogin', 'other.ciamlogin') },
    { ENTRA_CLIENT_ID: 'not-a-client-id' },
    { ENTRA_API_SCOPES: 'https://graph.microsoft.com/.default' },
    { ENTRA_API_SCOPES: environment.ENTRA_API_SCOPES + ' api://00000000-0000-4000-8000-000000000009/Other.Read' },
  ]) assert.throws(() => loadWebConfig({ ...environment, ...patch }));
});

test('Entra uses official popup memory cache and callback bridge with same-origin frame allowance', () => {
  const options = msalOptions(config, origin);
  assert.equal(options.cache.cacheLocation, 'memoryStorage');
  assert.equal(options.cache.temporaryCacheLocation, undefined);
  assert.equal(options.auth.redirectUri, origin + '/auth/callback');
  const files = createAzureWebFiles(environment);
  const callback = files['staticwebapp.config.json'].routes.find(route => route.route === '/auth/callback');
  assert.equal(callback.rewrite, '/auth/callback.html');
  assert.match(callback.headers['Content-Security-Policy'], /frame-ancestors 'self'/);
  assert.match(webResponseHeaders(loadWebConfig(environment))['Content-Security-Policy'], /frame-ancestors 'none'/);
  assert.match(webResponseHeaders(loadWebConfig(environment))['Content-Security-Policy'], /frame-src 'self' https:\/\/exampletenant.ciamlogin.com/);
});

test('Entra accepts different ID/API sub while binding active account oid and tid', async () => {
  const f = fixture();
  await f.client.initialize(); await f.client.loginWithRedirect();
  const session = new CloudSession(f.client, { issuer });
  assert.equal(await session.getToken(), token());
  assert.equal((await f.client.getUser()).sub, 'api-subject');
  assert.equal(f.calls.some(call => call[0] === 'popup'), true);
  assert.deepEqual(f.calls.find(call => call[0] === 'popup')[1].scopes, config.entraScopes);
  f.pca.setActiveAccount({ ...f.result.account, localAccountId: '00000000-0000-4000-8000-000000000099' });
  await assert.rejects(session.getToken(), /accountChanged/);
  assert.equal(session.blocked, true);
});

test('Entra rejects refreshed tokens/account changes without returning a replacement credential', async () => {
  for (const patch of [{ oid: 'another-object' }, { tid: 'another-tenant' }, { sub: 'another-api-subject' }, { iss: 'https://evil.example' }]) {
    const f = fixture(); await f.client.checkSession();
    const session = new CloudSession(f.client, { issuer }); await session.getToken();
    f.setResult({ ...f.result, accessToken: token(patch) });
    await assert.rejects(session.getToken()); assert.equal(session.blocked, true);
  }
});

test('Entra sign-out uses the dedicated callback and restricts the return destination', async () => {
  const f = fixture(); await f.client.checkSession();
  await assert.rejects(f.client.logout({ logoutParams: { returnTo: 'https://evil.example' } }));
  await f.client.logout({ logoutParams: { returnTo: origin } });
  const request = f.calls.find(call => call[0] === 'logout')[1];
  assert.equal(request.postLogoutRedirectUri, origin + '/auth/callback');
  assert.equal(request.mainWindowRedirectUri, origin);
  assert.equal(await f.client.isAuthenticated(), false);
});

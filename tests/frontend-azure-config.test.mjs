import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createAzureWebFiles, writeAzureWebFiles } from '../frontend-web/azure-config.mjs';
import { loadWebConfig, webResponseHeaders } from '../frontend-web/server.mjs';

const environment = {
  PUBLIC_URL: 'https://app.sayrove.example', APP_NAME: 'Sayrove',
  AUTH0_DOMAIN: 'language-memory.ca.auth0.com', AUTH0_CLIENT_ID: 'publicClient123',
  AUTH0_AUDIENCE: 'https://api.sayrove.example/mcp', API_BASE_URL: 'https://api.sayrove.example',
  DATABASE_URL: 'private-database-value', AUTH0_CLIENT_SECRET: 'private-auth-value',
  AZURE_STATIC_WEB_APPS_API_TOKEN: 'private-deployment-value', GITHUB_TOKEN: 'private-github-value',
};

test('Azure frontend artifact exposes only the existing five public configuration values', async (t) => {
  const temporary = await mkdtemp(join(tmpdir(), 'sayrove-azure-web-'));
  t.after(() => rm(temporary, { recursive: true, force: true }));
  const output = pathToFileURL(`${temporary}/public/`);
  await mkdir(output);
  const files = createAzureWebFiles(environment);
  await writeAzureWebFiles(files, output);
  const publicConfig = JSON.parse(await readFile(new URL('config.json', output), 'utf8'));
  assert.deepEqual(publicConfig, loadWebConfig(environment).publicConfig);
  assert.deepEqual(Object.keys(publicConfig).sort(),
    ['appName', 'auth0Domain', 'auth0ClientId', 'apiBaseUrl', 'audience'].sort());
  assert.equal(JSON.stringify(files).includes('private-'), false);
  assert.deepEqual(JSON.parse(await readFile(new URL('healthz.json', output), 'utf8')), { status: 'ok' });
});

test('Azure frontend build rejects missing public values and insecure or malformed URLs', () => {
  for (const key of ['PUBLIC_URL', 'AUTH0_DOMAIN', 'AUTH0_CLIENT_ID', 'AUTH0_AUDIENCE', 'API_BASE_URL']) {
    const missing = { ...environment };
    delete missing[key];
    assert.throws(() => createAzureWebFiles(missing), new RegExp(`Missing ${key}`));
  }
  for (const patch of [
    { PUBLIC_URL: 'https://app.sayrove.example/path' },
    { PUBLIC_URL: 'http://app.sayrove.example' },
    { WEB_ALLOW_INSECURE_LOCAL: 'true', PUBLIC_URL: 'http://127.0.0.1:8080' },
    { WEB_ALLOW_INSECURE_LOCAL: 'yes' },
    { AUTH0_DOMAIN: 'https://user:password@auth.example' },
    { API_BASE_URL: 'https://api.sayrove.example/?secret=x' },
    { AUTH0_AUDIENCE: 'https://api.sayrove.example/mcp#secret' },
    { AUTH0_CLIENT_ID: 'not a public client id' },
  ]) assert.throws(() => createAzureWebFiles({ ...environment, ...patch }));
});

test('Azure routes preserve the real OAuth callback, public worker and narrow cache policy', () => {
  const { routes, globalHeaders, navigationFallback } = createAzureWebFiles(environment)['staticwebapp.config.json'];
  assert.deepEqual(globalHeaders, webResponseHeaders(loadWebConfig(environment)));
  assert.match(globalHeaders['Content-Security-Policy'], /worker-src 'self'/);
  assert.match(globalHeaders['Content-Security-Policy'], /script-src 'self'/);
  assert.match(globalHeaders['Content-Security-Policy'], /connect-src 'self' https:\/\/language-memory.ca.auth0.com https:\/\/api.sayrove.example/);
  assert.equal(globalHeaders['Referrer-Policy'], 'no-referrer');
  assert.equal(globalHeaders['Cache-Control'], 'no-store');
  assert.equal(navigationFallback, undefined, 'unknown paths must retain a 404');
  assert.deepEqual(routes.find(rule => rule.route === '/auth/callback'),
    { route: '/auth/callback', methods: ['GET', 'HEAD'], rewrite: '/index.html' });
  assert.equal(routes.find(rule => rule.route === '/config.json').headers['Cache-Control'], 'no-store');
  assert.equal(routes.find(rule => rule.route === '/healthz').headers['Cache-Control'], 'no-store');
  assert.equal(routes.find(rule => rule.route === '/assets/*').headers['Cache-Control'],
    'public, max-age=0, must-revalidate');
  assert.equal(routes.some(rule => rule.route === '/assets/*' && rule.allowedRoles), false,
    'Auth0 same-origin worker remains public');
  const unsafeMethods = routes.find(rule => rule.route === '/*');
  assert.equal(unsafeMethods.statusCode, 405);
  assert.equal(unsafeMethods.headers.Allow, 'GET, HEAD');
  assert.equal(unsafeMethods.methods.includes('GET'), false);
  assert.equal(routes.find(rule => rule.route === '/.auth/*').statusCode, 404,
    'SWA built-in authentication is not an alternative application login');
});

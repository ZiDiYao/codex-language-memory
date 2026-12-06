// Explicit live smoke check. Uses an isolated in-memory repository; no learning
// events, database writes, audio files or credentials are emitted or persisted.
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT } from 'jose';
import { loadConfig } from '../src/config.js';
import { createApp } from '../src/app.js';
import { createTokenVerifier } from '../src/auth.js';
import { createSpeechService } from '../src/speech.js';

const keys = await generateKeyPair('RS256', { extractable: true });
const jwks = createLocalJWKSet({ keys: [{ ...await exportJWK(keys.publicKey), kid: 'isolated-oxford-check', alg: 'RS256' }] });
let handler;
const server = createServer((request, response) => handler(request, response));
await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
const base = `http://127.0.0.1:${server.address().port}`;
let speech;
try {
  const config = loadConfig({ ...process.env, DATABASE_URL: 'postgresql://unused/isolated-check', PUBLIC_URL: base,
    CLOUD_ALLOW_INSECURE_LOCAL: 'true', WEB_ALLOWED_ORIGINS: '', AUTH_ISSUER: 'https://isolated-check.example/',
    AUTH_AUDIENCE: base + '/mcp', AUTH_JWKS_URL: 'https://isolated-check.example/jwks' });
  assert.equal(config.speechProvider, 'oxford');
  speech = createSpeechService({ provider: config.speechProvider, apiKey: config.speechApiKey, appId: config.speechAppId,
    voice: config.speechVoice, baseUrl: config.speechBaseUrl });
  assert.equal(speech.enabled, true, 'Oxford credentials required');
  const records = new Map([[1, { id: 1, title: 'apple', note_title: '苹果', language: 'en-GB' }],
    [2, { id: 2, title: 'apple', note_title: '苹果', language: 'en-US' }],
    [3, { id: 3, title: 'bank', language: 'en' }]]);
  handler = createApp({ config, speech, verifyToken: createTokenVerifier(config, { jwks }),
    repositoryFactory: () => ({
      async settings() { return { enabled: true }; },
      async get_point(id) { return records.has(id) ? { status: 'found', record: records.get(id) } : { status: 'not_found' }; },
    }), logger: { error() {} } });
  const token = await new SignJWT({ iss: config.authIssuer, sub: 'isolated-oxford-check', aud: config.authAudience,
    scope: 'memory:read memory:write', exp: Math.floor(Date.now() / 1000) + 120 })
    .setProtectedHeader({ alg: 'RS256', kid: 'isolated-oxford-check' }).sign(keys.privateKey);
  const call = path => fetch(base + path, { headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(20000) });
  const settings = (await (await call('/v1/settings')).json())._capabilities;
  assert.equal(settings.speech_attribution, 'oxford');
  assert.equal((await fetch(base + '/v1/points/1/audio')).status, 401);
  for (const id of [1, 2]) {
    const response = await call(`/v1/points/${id}/audio`);
    const bytes = Buffer.from(await response.arrayBuffer());
    assert.equal(response.status, 200); assert.equal(response.headers.get('content-type'), 'audio/mpeg');
    assert.equal(response.headers.get('x-sayrove-speech-source'), 'dictionary');
    assert.equal(response.headers.get('cache-control'), 'private, no-store');
    assert.ok(bytes.length > 1000);
    console.log(JSON.stringify({ language: records.get(id).language, status: response.status, mimeType: 'audio/mpeg', bytes: bytes.length, source: 'dictionary' }));
  }
  if (config.speechBaseUrl.includes('sandbox')) {
    const miss = await call('/v1/points/3/audio');
    assert.equal(miss.status, 422); assert.deepEqual(await miss.json(), { error: 'speech_sandbox_limited' });
    console.log('Sandbox limit and unauthenticated access checks passed. No learning records written.');
  }
} catch {
  console.error('Oxford live check failed; verify server credentials, Sandbox access and network connectivity.');
  process.exitCode = 1;
} finally {
  speech?.close(); server.closeAllConnections(); await new Promise(resolve => server.close(resolve));
}

import assert from 'node:assert/strict';
import test from 'node:test';
import { loadConfig } from '../src/config.js';
import { createSpeechService } from '../src/speech.js';
import { OXFORD_SANDBOX, oxfordPronunciation } from '../src/oxford-speech.js';

const options = { provider: 'oxford', appId: 'fixture-app', apiKey: 'fixture-secret' };
const principal = { issuer: 'https://issuer.example/', subject: 'alice' };
const record = { id: 1, title: 'apple', note_title: '苹果', language: 'en' };
const clip = 'https://audio.oxforddictionaries.com/en/mp3/apple__gb_1.mp3';
const data = (audioFile = clip) => ({ results: [{ id: 'apple', lexicalEntries: [{ text: 'apple', entries: [{
  pronunciations: [{ dialects: ['British English'], phoneticSpelling: 'apl', audioFile }],
}] }] }] });
const json = value => new Response(JSON.stringify(value), { headers: { 'Content-Type': 'application/json' } });
const mp3 = () => new Response('ID3fixture', { headers: { 'Content-Type': 'audio/mpeg' } });
const base = { DATABASE_URL: 'postgresql://unused/test', PUBLIC_URL: 'https://memory.example',
  AUTH_ISSUER: 'https://issuer.example/', AUTH_AUDIENCE: 'memory', AUTH_JWKS_URL: 'https://issuer.example/jwks' };

test('Oxford configuration isolates credentials and restricts roots and dialects', () => {
  const config = loadConfig({ ...base, SAYROVE_SPEECH_PROVIDER: 'oxford', OXFORD_APP_ID: 'fixture-app', OXFORD_APP_KEY: 'fixture-secret',
    SAYROVE_SPEECH_API_KEY: 'wrong-vendor', DEEPSEEK_API_KEY: 'wrong-vendor' });
  assert.equal(config.speechAppId, options.appId); assert.equal(config.speechApiKey, options.apiKey);
  assert.equal(config.speechBaseUrl, OXFORD_SANDBOX); assert.equal(config.speechVoice, 'en-gb');
  assert.equal(createSpeechService(options).enabled, true);
  assert.equal(createSpeechService({ ...options, appId: null }).enabled, false);
  assert.equal(createSpeechService({ ...options, apiKey: null }).enabled, false);
  for (const extra of [{ SAYROVE_SPEECH_BASE_URL: 'https://evil.example' }, { SAYROVE_SPEECH_VOICE: 'stella' }, { OXFORD_APP_ID: 'bad\nvalue' }])
    assert.throws(() => loadConfig({ ...base, SAYROVE_SPEECH_PROVIDER: 'oxford', ...extra }));
});

test('Oxford matches whole headwords and rejects unsafe media, absent recordings and homographs', () => {
  assert.equal(oxfordPronunciation(data(), ' APPLE ', 'en-gb'), clip);
  assert.throws(() => oxfordPronunciation(data(), 'apples', 'en-gb'), { code: 'speech_not_found' });
  assert.throws(() => oxfordPronunciation(data(), 'apple', 'en-us'), { code: 'speech_not_found' });
  for (const url of ['https://evil.example/apple.mp3', 'http://audio.oxforddictionaries.com/en/mp3/apple.mp3',
    'https://audio.oxforddictionaries.com/en/mp3/apple.mp3?key=secret', 'https://user@audio.oxforddictionaries.com/en/mp3/apple.mp3'])
    assert.throws(() => oxfordPronunciation(data(url), 'apple', 'en-gb'), { code: 'speech_unavailable' });
  const ambiguous = data(); ambiguous.results[0].lexicalEntries[0].entries[0].pronunciations.push({ phoneticSpelling: 'different', audioFile: clip });
  assert.throws(() => oxfordPronunciation(ambiguous, 'apple', 'en-gb'), { code: 'speech_pronunciation_ambiguous' });
});

test('Oxford uses saved English target, protects keys and does not retain publisher audio', async () => {
  const requests = [];
  const service = createSpeechService({ ...options, fetchImpl: async (url, init) => {
    requests.push({ url, ...init }); return requests.length % 2 ? json(data()) : mp3();
  } });
  try {
    assert.equal(service.source, 'dictionary'); assert.equal(service.attribution, 'oxford');
    assert.deepEqual(service.supportedLanguages, ['en']);
    const result = await service.audio({ principal, record });
    assert.equal(result.bytes.toString(), 'ID3fixture'); assert.equal(result.mimeType, 'audio/mpeg');
    assert.equal(requests[0].url, `${OXFORD_SANDBOX}/entries/en-gb/apple?fields=pronunciations`);
    assert.equal(requests[0].headers.app_key, options.apiKey); assert.equal(requests[0].headers.app_id, options.appId);
    assert.equal(requests[1].headers.app_key, undefined); assert.equal(requests[1].headers.app_id, undefined);
    assert.ok(!requests[0].url.includes(options.apiKey)); assert.equal(requests[0].body, undefined);
    await service.audio({ principal, record }); assert.equal(requests.length, 4);
    await assert.rejects(service.audio({ principal, record: { ...record, title: 'bank' } }), { code: 'speech_sandbox_limited', status: 422 });
    await assert.rejects(service.audio({ principal, record: { ...record, language: 'fr' } }), { code: 'speech_language_unavailable' });
    assert.equal(requests.length, 4);
  } finally { service.close(); }
});

test('explicit en-US record selects American recording independently of the default dialect', async () => {
  const requests = [];
  const service = createSpeechService({ ...options, fetchImpl: async url => {
    requests.push(url);
    if (requests.length === 2) return mp3();
    return json(JSON.parse(JSON.stringify(data()).replaceAll('British English', 'American English').replaceAll('__gb_', '__us_')));
  } });
  try {
    await service.audio({ principal, record: { ...record, language: 'en-US' } });
    assert.ok(requests[0].includes('/entries/en-us/')); assert.ok(requests[1].endsWith('apple__us_1.mp3'));
  } finally { service.close(); }
});

test('Oxford failures, oversized bodies and invalid audio expose only stable errors', async () => {
  for (const replies of [
    [() => new Response('secret', { status: 403 })],
    [() => new Response('secret', { headers: { 'Content-Type': 'text/html' } })],
    [() => json({ error: 'secret' })],
    [() => new Response('[]', { headers: { 'Content-Type': 'application/json', 'Content-Length': '1048577' } })],
    [() => new Response('x'.repeat(1048577), { headers: { 'Content-Type': 'application/json' } })],
    [() => json(data()), () => new Response('secret', { headers: { 'Content-Type': 'audio/mpeg' } })],
    [() => json(data()), () => new Response('ID3fixture', { status: 302, headers: { Location: 'https://evil.example' } })],
    [() => json(data()), () => new Response('ID3fixture', { headers: { 'Content-Type': 'audio/mpeg', 'Content-Length': '99' } })],
  ]) {
    let count = 0;
    const service = createSpeechService({ ...options, fetchImpl: async () => replies[count++]() });
    try { await assert.rejects(service.audio({ principal, record }), error => error.code === 'speech_unavailable' && error.message === 'speech_unavailable'); }
    finally { service.close(); }
  }
  const service = createSpeechService({ ...options, fetchImpl: async () => new Response('missing', { status: 404 }) });
  try { await assert.rejects(service.audio({ principal, record }), { code: 'speech_not_found', status: 422 }); }
  finally { service.close(); }
});

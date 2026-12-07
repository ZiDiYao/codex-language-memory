import assert from 'node:assert/strict';
import test from 'node:test';
import { createAzureProvider, AZURE_DEFAULT_VOICE } from '../src/azure-speech.js';
import { createSpeechService } from '../src/speech.js';
import { loadConfig } from '../src/config.js';

const options = { provider: 'azure', apiKey: 'azure-fixture-only-key', region: 'eastus' };
const principal = { issuer: 'https://issuer.example/', subject: 'alice' };
const record = { id: 1, title: 'historical', note_title: 'secure a job', language: 'en' };
const mp3 = () => new Response('ID3fixture', { headers: { 'Content-Type': 'audio/mpeg', 'Content-Length': '10' } });
const base = { DATABASE_URL: 'postgresql://unused/test', PUBLIC_URL: 'https://memory.example',
  AUTH_ISSUER: 'https://issuer.example/', AUTH_AUDIENCE: 'memory', AUTH_JWKS_URL: 'https://issuer.example/jwks' };

test('Azure configuration uses its own key and explicit region with a standard neural voice', () => {
  const config = loadConfig({ ...base, SAYROVE_SPEECH_PROVIDER: 'azure', AZURE_SPEECH_KEY: options.apiKey,
    AZURE_SPEECH_REGION: 'eastus', DEEPSEEK_API_KEY: 'wrong-vendor', SAYROVE_SPEECH_API_KEY: 'wrong-vendor' });
  assert.equal(config.speechApiKey, options.apiKey); assert.equal(config.speechRegion, 'eastus');
  assert.equal(config.speechVoice, AZURE_DEFAULT_VOICE); assert.equal(config.speechModel, null);
  assert.equal(config.speechBaseUrl, null);
  assert.equal(createSpeechService(options).enabled, true);
  assert.equal(createSpeechService({ provider: 'azure' }).enabled, false);
  assert.equal(createSpeechService({ ...options, apiKey: null }).enabled, false);
  const unconfigured = loadConfig({ ...base, SAYROVE_SPEECH_PROVIDER: 'azure', DEEPSEEK_API_KEY: 'wrong-vendor' });
  assert.equal(unconfigured.speechApiKey, null); assert.equal(unconfigured.speechRegion, null);
  for (const extra of [
    { AZURE_SPEECH_REGION: '' }, { AZURE_SPEECH_REGION: 'https://evil.example' },
    { AZURE_SPEECH_REGION: 'eastus.evil.example' }, { AZURE_SPEECH_REGION: 'eastus/other' },
    { AZURE_SPEECH_REGION: 'EASTUS' }, { AZURE_SPEECH_REGION: 123 },
    { AZURE_SPEECH_KEY: 'private\nsecret' }, { AZURE_SPEECH_KEY: 'private\tsecret' },
    { SAYROVE_SPEECH_VOICE: 'en-US-JennyMultilingualNeural' },
    { SAYROVE_SPEECH_VOICE: 'en-US-Jenny:DragonHDLatestNeural' },
    { SAYROVE_SPEECH_BASE_URL: 'https://private:secret@evil.example' },
    { SAYROVE_SPEECH_BASE_URL: 'https://eastus.tts.speech.microsoft.com' },
  ]) assert.throws(() => loadConfig({ ...base, SAYROVE_SPEECH_PROVIDER: 'azure', AZURE_SPEECH_KEY: options.apiKey,
    AZURE_SPEECH_REGION: 'eastus', ...extra }), error => !/private|secret|fixture-only/.test(error.message));
  for (const extra of [{ region: 'eastus.evil.example' }, { region: null }, { voice: 'stella' },
    { baseUrl: 'https://evil.example' }, { apiKey: 'private\r\nsecret' }, { maxBytes: 0 }])
    assert.throws(() => createAzureProvider({ ...options, ...extra }));
});

test('Azure sends escaped SSML, secret headers and bounded MP3 only to its fixed Microsoft host', async () => {
  let request;
  const provider = createAzureProvider({ ...options, fetchImpl: async (url, init) => {
    request = { url, ...init }; return mp3();
  } });
  const controller = new AbortController();
  const result = await provider({ text: `  Tea & <coffee> "please" isn't bad.  `, language: 'en', signal: controller.signal });
  assert.equal(request.url, 'https://eastus.tts.speech.microsoft.com/cognitiveservices/v1');
  assert.equal(request.method, 'POST'); assert.equal(request.redirect, 'error'); assert.equal(request.signal, controller.signal);
  assert.equal(request.headers['Ocp-Apim-Subscription-Key'], options.apiKey);
  assert.equal(request.headers.Authorization, undefined);
  assert.equal(request.headers['Content-Type'], 'application/ssml+xml; charset=utf-8');
  assert.equal(request.headers['X-Microsoft-OutputFormat'], 'audio-24khz-48kbitrate-mono-mp3');
  assert.equal(request.headers['User-Agent'], 'Sayrove');
  assert.equal(request.headers['Accept-Encoding'], 'identity');
  assert.equal(request.body, '<speak version="1.0" xmlns="http://www.w3.org/2001/10/synthesis" xml:lang="en-US"><voice name="en-US-JennyNeural">Tea &amp; &lt;coffee&gt; &quot;please&quot; isn&apos;t bad.</voice></speak>');
  assert.ok(!request.url.includes(options.apiKey) && !request.body.includes(options.apiKey));
  assert.equal(result.mimeType, 'audio/mpeg'); assert.equal(result.bytes.toString(), 'ID3fixture');
});

test('Azure supports saved English words and sentences with regional voices and private cache isolation', async () => {
  const requests = [];
  const service = createSpeechService({ ...options, fetchImpl: async (url, init) => {
    requests.push({ url, ...init }); return mp3();
  } });
  try {
    assert.equal(service.source, 'ai'); assert.equal(service.attribution, null); assert.deepEqual(service.supportedLanguages, ['en']);
    const result = await service.audio({ principal, record });
    assert.equal(result.bytes.toString(), 'ID3fixture');
    assert.ok(requests[0].body.includes('secure a job') && !requests[0].body.includes('historical'));
    await service.audio({ principal, record }); assert.equal(requests.length, 1);
    await service.audio({ principal, record: { ...record, note_title: 'secure' } }); assert.equal(requests.length, 2);
    await service.audio({ principal: { ...principal, subject: 'bob' }, record }); assert.equal(requests.length, 3);
    await service.audio({ principal, record: { ...record, language: 'en-GB' } });
    assert.ok(requests[3].body.includes('xml:lang="en-GB"') && requests[3].body.includes('en-GB-SoniaNeural'));
    await service.audio({ principal, record: { ...record, language: 'en-US' } });
    assert.ok(requests[4].body.includes('en-US-JennyNeural'));
    service.forget({ principal, recordId: record.id });
    await service.audio({ principal, record }); assert.equal(requests.length, 6);
    for (const language of ['fr', 'zh', undefined])
      await assert.rejects(service.audio({ principal, record: { ...record, language } }), { code: 'speech_language_unavailable', status: 422 });
    assert.equal(requests.length, 6);
  } finally { service.close(); }
  let request;
  const britishDefault = createAzureProvider({ ...options, voice: 'en-GB-SoniaNeural', fetchImpl: async (_url, init) => {
    request = init.body; return mp3();
  } });
  await britishDefault({ text: 'fixture', language: 'en' }); assert.ok(request.includes('en-GB-SoniaNeural'));
  await britishDefault({ text: 'fixture', language: 'en-US' }); assert.ok(request.includes('en-US-JennyNeural'));
});

test('Azure rejects oversized and XML-invalid text before contacting Microsoft', async () => {
  let calls = 0;
  const provider = createAzureProvider({ ...options, fetchImpl: async () => { calls++; return mp3(); } });
  for (const text of ['', '   ', 'a'.repeat(501), '😀'.repeat(501), 'bad\u0000text', 'bad\u000btext', '\ud800', '\udc00', '\ufffe', '\uffff'])
    await assert.rejects(provider({ text, language: 'en' }), { code: 'speech_text_unavailable', status: 422 });
  assert.equal(calls, 0);
  await provider({ text: '😀'.repeat(500), language: 'en' }); assert.equal(calls, 1);
});

test('Azure rejects redirects, invalid media, declared and streamed byte limits without exposing upstream errors or keys', async () => {
  const redirected = () => { const response = mp3(); Object.defineProperty(response, 'redirected', { value: true }); return response; };
  const responses = [
    () => new Response('private-provider-error', { status: 401 }),
    () => new Response('private-provider-error', { status: 429 }),
    () => new Response('ID3fixture', { status: 302, headers: { Location: 'https://evil.example' } }), redirected,
    () => new Response('private-provider-error', { headers: { 'Content-Type': 'text/html' } }),
    () => new Response('not mp3', { headers: { 'Content-Type': 'audio/mpeg' } }),
    () => new Response('', { headers: { 'Content-Type': 'audio/mpeg' } }),
    () => new Response('ID3fixture', { headers: { 'Content-Type': 'audio/mpeg', 'Content-Length': '11' } }),
    () => new Response('ID3fixture', { headers: { 'Content-Type': 'audio/mpeg', 'Content-Length': '4.5' } }),
    () => new Response('ID3fixture', { headers: { 'Content-Type': 'audio/mpeg', 'Content-Length': '21' } }),
    () => new Response('ID3' + 'x'.repeat(30), { headers: { 'Content-Type': 'audio/mpeg' } }),
    () => { throw new Error(`private-provider-error ${options.apiKey}`); },
  ];
  for (const response of responses) {
    const service = createSpeechService({ ...options, maxBytes: 20, fetchImpl: async () => response() });
    try {
      await assert.rejects(service.audio({ principal, record }), error => {
        assert.equal(error.code, 'speech_unavailable'); assert.equal(error.status, 503);
        assert.equal(error.message, 'speech_unavailable'); assert.equal(error.cause, undefined); return true;
      });
    } finally { service.close(); }
  }
  let calls = 0;
  const retry = createSpeechService({ ...options, fetchImpl: async () => ++calls === 1 ? new Response('private', { status: 500 }) : mp3() });
  try {
    await assert.rejects(retry.audio({ principal, record }), { code: 'speech_unavailable' });
    await retry.audio({ principal, record }); assert.equal(calls, 2, 'provider failures never populate audio cache');
  } finally { retry.close(); }
});

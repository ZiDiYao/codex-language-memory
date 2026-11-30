import assert from 'node:assert/strict';
import test from 'node:test';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT } from 'jose';
import { createApp } from '../src/app.js';
import { createTokenVerifier } from '../src/auth.js';
import { loadConfig } from '../src/config.js';

const keys = await generateKeyPair('RS256', { extractable: true });
const jwks = createLocalJWKSet({ keys: [{ ...await exportJWK(keys.publicKey), kid: 'quiz-fixture', alg: 'RS256' }] });
async function fixture(t, { speech = { enabled: true } } = {}) {
  let handler;
  const server = createServer((request, response) => handler(request, response));
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  const base = `http://127.0.0.1:${server.address().port}`;
  t.after(async () => { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); });
  const config = loadConfig({ DATABASE_URL: 'postgresql://unused/quiz-fixture', PUBLIC_URL: base,
    AUTH_ISSUER: 'https://issuer.example/', AUTH_AUDIENCE: base + '/mcp', AUTH_JWKS_URL: 'https://issuer.example/jwks',
    CLOUD_ALLOW_INSECURE_LOCAL: 'true', WEB_ALLOWED_ORIGINS: 'https://learn.example' });
  const calls = [], logs = [];
  const session = { id: randomUUID(), question: { id: randomUUID() } };
  const audioState = { status: 'found', record: { id: 1, title: 'celery', language: 'en' } };
  handler = createApp({ config, verifyToken: createTokenVerifier(config, { jwks }), speech,
    logger: { error: code => logs.push(code) }, repositoryFactory: principal => ({
      async settings() { return { enabled: true }; },
      async quiz_preview(input, options) { calls.push({ principal, method: 'preview', input, options }); return { eligible_count: 2, ready_count: 1, preparing_count: 1 }; },
      async quiz_start(input, options) { calls.push({ principal, method: 'start', input, options }); return { session }; },
      async quiz_read(id) { calls.push({ principal, method: 'read', id }); return { session }; },
      async quiz_answer(id, input) { calls.push({ principal, method: 'answer', id, input }); return { session }; },
      async quiz_next(id, input) { calls.push({ principal, method: 'next', id, input }); return { session }; },
      async quiz_abandon(id) { calls.push({ principal, method: 'abandon', id }); return { status: 'abandoned', session_id: id }; },
      async quiz_audio_point(id, questionId) { calls.push({ principal, method: 'audio', id, questionId }); return structuredClone(audioState); },
    }) });
  async function token(subject = 'alice', scope = 'memory:read memory:write') {
    return new SignJWT({ iss: config.authIssuer, sub: subject, aud: config.authAudience, scope,
      exp: Math.floor(Date.now() / 1000) + 120 }).setProtectedHeader({ alg: 'RS256', kid: 'quiz-fixture' }).sign(keys.privateKey);
  }
  async function call(path, { subject, scope, authorization, body, headers = {}, ...options } = {}) {
    return fetch(base + path, { ...options, headers: { Authorization: authorization ?? `Bearer ${await token(subject, scope)}`,
      ...(body === undefined ? {} : { 'Content-Type': 'application/json' }), ...headers },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  }
  return { base, call, calls, logs, session, audioState };
}
const options = () => ({ scope: { favorite: true, language: 'en', scene: 'Food & cooking' }, mode: 'combined', modes: ['image', 'meaning'], count: 20 });

test('quiz transport binds every request to verified principal and exposes the backend capability', async t => {
  const f = await fixture(t);
  const preview = await f.call('/v1/quiz/preview', { method: 'POST', subject: 'alice', body: options() });
  assert.equal(preview.status, 200); assert.equal(preview.headers.get('cache-control'), 'no-store');
  const start = await f.call('/v1/quiz/sessions', { method: 'POST', subject: 'bob', body: { ...options(), request_id: randomUUID() } });
  assert.equal(start.status, 200);
  const path = '/v1/quiz/sessions/' + f.session.id;
  assert.equal((await f.call(path)).status, 200);
  const answer = { question_id: f.session.question.id, answer: 'actual answer', request_id: randomUUID() };
  assert.equal((await f.call(path + '/answers', { method: 'POST', body: answer })).status, 200);
  assert.equal((await f.call(path + '/next', { method: 'POST', body: { question_id: answer.question_id, request_id: randomUUID() } })).status, 200);
  assert.deepEqual(f.calls.map(call => call.method), ['preview', 'start', 'read', 'answer', 'next']);
  assert.equal(f.calls[0].principal.subject, 'alice'); assert.equal(f.calls[1].principal.subject, 'bob');
  assert.equal(f.calls[1].options.audioAvailable, true);
  assert.equal(f.calls[3].input.answer, 'actual answer');
  assert.equal(f.calls[3].input.answer_kind, 'typed');
  assert.equal((await (await f.call('/v1/settings')).json())._capabilities.quiz, true);
  assert.deepEqual(f.logs, []);
});

test('difficulty is additive strict request data forwarded only after validation', async t => {
  const f = await fixture(t);
  const result = await f.call('/v1/quiz/preview', { method: 'POST', body: { ...options(), difficulty: 2 } });
  assert.equal(result.status, 200); assert.equal(f.calls[0].input.difficulty, 2);
  for (const difficulty of [null, true, '2', 0, 5, 2.5])
    assert.equal((await f.call('/v1/quiz/preview', { method: 'POST', body: { ...options(), difficulty } })).status, 422);
  assert.equal(f.calls.length, 1);
});

test('unknown submissions preserve explicit intent and cannot carry fabricated answer or outcome data', async t => {
  const f = await fixture(t), path = '/v1/quiz/sessions/' + f.session.id + '/answers';
  const unknown = { question_id: f.session.question.id, request_id: randomUUID(), answer_kind: 'unknown' };
  assert.equal((await f.call(path, { method: 'POST', body: unknown })).status, 200);
  assert.deepEqual(f.calls[0].input, unknown); assert.equal('answer' in f.calls[0].input, false);
  for (const patch of [{ answer: null }, { answer: '' }, { answer: 'I do not know' }, { outcome: 'correct' }, { knowledge_rank: 2 }])
    assert.equal((await f.call(path, { method: 'POST', body: { ...unknown, ...patch } })).status, 422);
  assert.equal((await f.call(path, { method: 'POST', body: { question_id: unknown.question_id, request_id: randomUUID(), answer_kind: 'typed' } })).status, 422);
  assert.equal(f.calls.length, 1);
});

test('abandon is an authenticated strict empty-body mutation without a resume or deletion operation', async t => {
  const f = await fixture(t), path = '/v1/quiz/sessions/' + f.session.id + '/abandon';
  assert.equal((await f.call(path)).status, 405);
  assert.equal((await f.call(path, { method: 'POST', body: {}, authorization: '' })).status, 401);
  assert.equal((await f.call(path, { method: 'POST', body: {}, scope: 'memory:read' })).status, 403);
  for (const body of [{ request_id: randomUUID() }, { tenant_id: 'other' }, { question_id: randomUUID() }, { answer: 'word' }])
    assert.equal((await f.call(path, { method: 'POST', body })).status, 422);
  const reply = await f.call(path, { method: 'POST', subject: 'bob', body: {}, headers: { Origin: 'https://learn.example' } });
  assert.equal(reply.status, 200); assert.deepEqual(await reply.json(), { status: 'abandoned', session_id: f.session.id });
  assert.equal(f.calls.length, 1); assert.equal(f.calls[0].principal.subject, 'bob'); assert.equal(f.calls[0].method, 'abandon');
});

test('quiz routes reject forged scopes, wrong methods, query parameters and invalid payloads before repository access', async t => {
  const f = await fixture(t), path = '/v1/quiz/sessions/' + f.session.id;
  for (const body of [{ ...options(), scope: { tenant_id: 'other' } }, { ...options(), count: 51 },
    { ...options(), modes: ['image'] }, { ...options(), account_id: 'other' }])
    assert.equal((await f.call('/v1/quiz/preview', { method: 'POST', body })).status, 422);
  assert.equal((await f.call('/v1/quiz/sessions', { method: 'POST', body: options() })).status, 422);
  assert.equal((await f.call('/v1/quiz/preview?tenant_id=other', { method: 'POST', body: {} })).status, 422);
  assert.equal((await f.call(path + '?other=1')).status, 422);
  assert.equal((await f.call('/v1/quiz/preview')).status, 405);
  assert.equal((await f.call(path, { method: 'POST', body: {} })).status, 405);
  assert.equal((await f.call(path + '/answers')).status, 405);
  assert.equal((await f.call(path + '/answers', { method: 'POST', body: { question_id: randomUUID(), request_id: randomUUID(), answer: 'x'.repeat(501) } })).status, 422);
  assert.equal((await f.call(path + '/next', { method: 'POST', body: { question_id: randomUUID(), request_id: randomUUID(), correct: true } })).status, 422);
  assert.equal((await f.call('/v1/quiz/preview', { method: 'POST', body: { padding: 'x'.repeat(8192) } })).status, 413);
  assert.deepEqual(f.calls, []); assert.deepEqual(f.logs, []);
});

test('quiz requests require bearer authorization/scopes and only trusted web origins receive CORS', async t => {
  const f = await fixture(t), body = options();
  assert.equal((await f.call('/v1/quiz/preview', { method: 'POST', body, authorization: '' })).status, 401);
  assert.equal((await f.call('/v1/quiz/sessions', { method: 'POST', body: { ...body, request_id: randomUUID() }, scope: 'memory:read' })).status, 403);
  assert.equal((await f.call('/v1/quiz/preview', { method: 'POST', body, headers: { Origin: 'https://evil.example' } })).status, 403);
  const preflight = await f.call('/v1/quiz/preview', { method: 'OPTIONS', headers: { Origin: 'https://learn.example',
    'Access-Control-Request-Method': 'POST', 'Access-Control-Request-Headers': 'authorization,content-type' } });
  assert.equal(preflight.status, 204); assert.equal(preflight.headers.get('access-control-allow-origin'), 'https://learn.example');
  assert.equal(preflight.headers.get('access-control-allow-methods'), 'POST');
  assert.deepEqual(f.calls, []);
});

test('bound quiz audio validates both identifiers and authorizes the current question before and after synthesis', async t => {
  const synthesized = [], bytes = Buffer.from([1, 2, 3]);
  const f = await fixture(t, { speech: { enabled: true, async audio(input) { synthesized.push(input); return { bytes, mimeType: 'audio/wav' }; } } });
  const path = `/v1/quiz/sessions/${f.session.id}/questions/${f.session.question.id}/audio`;
  assert.equal((await f.call(path, { authorization: '' })).status, 401);
  assert.equal((await f.call(path + '?title=forged')).status, 422);
  assert.equal((await f.call(path, { method: 'POST', body: {} })).status, 405);
  assert.equal((await f.call(path.replace(f.session.question.id, 'x'.repeat(36)))).status, 404);
  assert.deepEqual(f.calls, []);
  const reply = await f.call(path, { subject: 'alice', headers: { Origin: 'https://learn.example' } });
  assert.equal(reply.status, 200); assert.equal(reply.headers.get('content-type'), 'audio/wav');
  assert.equal(reply.headers.get('cache-control'), 'private, no-store');
  assert.deepEqual(Buffer.from(await reply.arrayBuffer()), bytes);
  assert.equal(synthesized.length, 1); assert.equal(synthesized[0].record.title, 'celery');
  assert.deepEqual(f.calls.map(call => call.method), ['audio', 'audio']);
  assert.equal(f.calls[0].id, f.session.id); assert.equal(f.calls[0].questionId, f.session.question.id);
});

test('a changed/deleted bound question or an advanced round cannot deliver or retain delayed audio', async t => {
  for (const status of ['not_found', 'failed']) {
    let began, release;
    const started = new Promise(resolve => { began = resolve; }), paused = new Promise(resolve => { release = resolve; });
    const evicted = [];
    const f = await fixture(t, { speech: { enabled: true,
      async audio() { began(); await paused; return { bytes: Buffer.from([1]), mimeType: 'audio/wav' }; },
      forget(input) { evicted.push(input); },
    } });
    const path = `/v1/quiz/sessions/${f.session.id}/questions/${f.session.question.id}/audio`;
    const pending = f.call(path); await started;
    f.audioState.status = status; f.audioState.error = 'stale_question'; release();
    const reply = await pending;
    assert.equal(reply.status, status === 'not_found' ? 404 : 409);
    assert.equal(reply.headers.get('content-type'), 'application/json');
    const body = await reply.json(); assert.equal(JSON.stringify(body).includes('celery'), false);
    assert.equal(evicted.length, 1); assert.equal(evicted[0].recordId, 1);
  }
});

import assert from 'node:assert/strict';
import test from 'node:test';
import { createServer } from 'node:http';
import { randomUUID } from 'node:crypto';
import { createApp } from '../src/app.js';

const READY = { status: 'ready', data_url: 'data:image/png;base64,iVBORw0KGgo=',
  source_url: 'https://commons.wikimedia.org/wiki/File:Celery.jpg', author: 'Photographer', license: 'CC BY 4.0' };
async function fixture(t, lookup = async () => READY) {
  let handler;
  const server = createServer((request, response) => handler(request, response));
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => { server.closeAllConnections(); server.close(resolve); }));
  const base = `http://127.0.0.1:${server.address().port}`;
  const session = randomUUID(), question = randomUUID(), calls = [], logs = [];
  const state = { enabled: true, current: true, record: { id: 1, kind: 'word', language: 'en', title: 'celery', sense_key: 'vegetable', meaning: 'A vegetable.' } };
  const config = { publicUrl: base, resourceUrl: base + '/mcp', authIssuer: 'https://issuer.example/', authJwksUrl: 'https://issuer.example/jwks',
    requiredScopes: ['memory:read'], webAllowedOrigins: ['https://learn.example'] };
  handler = createApp({ config, verifyToken: async token => ({ issuer: config.authIssuer, subject: token, scopes: ['memory:read', 'memory:write'] }),
    repositoryFactory: principal => ({
      async settings() { calls.push(['settings']); return { word_images_enabled: state.enabled }; },
      async get_point(id) { calls.push(['point', principal.subject, id]); return principal.subject === 'alice' && state.record && id === 1
        ? { status: 'found', record: structuredClone(state.record) } : { status: 'not_found' }; },
      async quiz_image_point(id, qid, status) {
        calls.push(['quiz', principal.subject, id, qid, status]);
        if (principal.subject !== 'alice' || id !== session) return { status: 'not_found' };
        if (!state.current || qid !== question) return { status: 'failed', error: 'stale_question' };
        return { status: 'found', record: structuredClone(state.record) };
      },
    }), wordImages: lookup === null ? undefined : { async lookup(principal, record, options) { calls.push(['lookup', record.id, principal.subject]); return lookup(record, options); } },
    logger: { error(message) { logs.push(message); } } });
  const call = (path, options = {}) => fetch(base + path, { ...options,
    headers: { Authorization: 'Bearer alice', ...options.headers } });
  return { call, state, calls, logs, quizPath: `/v1/quiz/sessions/${session}/questions/${question}/image` };
}

test('pictures use the authenticated saved sense and return shared sourced raster data', async t => {
  const f = await fixture(t);
  const response = await f.call('/v1/points/1/image');
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  assert.deepEqual(await response.json(), { status: 'ok', image: READY });
  assert.equal(f.calls.filter(([op]) => op === 'lookup').length, 1);
  assert.equal((await (await f.call('/v1/settings')).json())._capabilities.word_images, true);
});

test('disabled pictures do not invoke classification/search, including Quiz', async t => {
  const f = await fixture(t); f.state.enabled = false;
  for (const path of ['/v1/points/1/image', f.quizPath]) {
    assert.deepEqual(await (await f.call(path)).json(), { status: 'ok', image: { status: 'disabled' } });
  }
  assert.equal(f.calls.some(([op]) => op === 'lookup'), false);
});

test('global pause returns no cached media and checks ownership once without image settings or Quiz cue writes', async t => {
  const f = await fixture(t, null);
  for (const path of ['/v1/points/1/image', f.quizPath]) {
    const response = await f.call(path);
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { status: 'ok', image: { status: 'disabled' } });
  }
  assert.deepEqual(f.calls.map(([operation]) => operation), ['point', 'quiz']);
  assert.equal(f.calls.at(-1).at(-1), undefined, 'no cue availability is recorded while paused');
  assert.equal((await (await f.call('/v1/settings')).json())._capabilities.word_images, false);
});

test('global pause still rejects foreign records and stale Quiz questions before returning disabled', async t => {
  const f = await fixture(t, null);
  for (const path of ['/v1/points/1/image', f.quizPath]) {
    assert.equal((await f.call(path, { headers: { Authorization: 'Bearer bob' } })).status, 404);
    assert.equal((await f.call(path, { headers: { Authorization: '' } })).status, 401);
  }
  f.state.current = false;
  assert.equal((await f.call(f.quizPath)).status, 409);
  assert.equal(f.calls.some(([operation]) => operation === 'settings' || operation === 'lookup'), false);
});

test('image routes reject caller text, wrong methods, absent authorization and foreign records before lookup', async t => {
  const f = await fixture(t);
  for (const path of ['/v1/points/1/image', f.quizPath]) {
    assert.equal((await f.call(path, { headers: { Authorization: '' } })).status, 401);
    assert.equal((await f.call(path, { headers: { Authorization: 'Bearer bob' } })).status, 404);
    assert.equal((await f.call(path + '?title=forged')).status, 422);
    assert.equal((await f.call(path, { method: 'POST' })).status, 405);
  }
  assert.equal((await f.call('/v1/points/9007199254740992/image')).status, 422);
  assert.equal(f.calls.some(([op]) => op === 'lookup'), false);
});

test('lookup failure is optional and leaves the word usable', async t => {
  const f = await fixture(t, async () => { throw new Error('provider failed'); });
  const response = await f.call('/v1/points/1/image');
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { status: 'ok', image: { status: 'unavailable' } });
  assert.deepEqual(f.logs, []);
});

test('late pictures cannot reveal a deleted or edited record, an advanced Quiz, or disabled preference', async t => {
  for (const change of ['deleted', 'edited', 'advanced', 'disabled']) {
    let begin, release;
    const started = new Promise(resolve => { begin = resolve; });
    const paused = new Promise(resolve => { release = resolve; });
    const f = await fixture(t, async () => { begin(); await paused; return READY; });
    const pending = f.call(change === 'advanced' ? f.quizPath : '/v1/points/1/image');
    await started;
    if (change === 'deleted') f.state.record = null;
    if (change === 'edited') f.state.record.meaning = 'A different sense.';
    if (change === 'advanced') f.state.current = false;
    if (change === 'disabled') f.state.enabled = false;
    release();
    const response = await pending, body = await response.json();
    assert.equal(response.status, change === 'deleted' ? 404 : change === 'disabled' ? 200 : 409);
    assert.equal(JSON.stringify(body).includes('data:image'), false);
    if (change === 'disabled') assert.equal(body.image.status, 'disabled');
  }
});

test('Quiz reauthorizes and records only cue availability after retrieval without storing image bytes', async t => {
  const f = await fixture(t);
  assert.deepEqual(await (await f.call(f.quizPath)).json(), { status: 'ok', image: READY });
  const checks = f.calls.filter(([op]) => op === 'quiz');
  assert.equal(checks.length, 3); assert.equal(checks.at(-1).at(-1), 'ready');
  assert.equal(JSON.stringify(checks).includes('data:image'), false);
});

test('trusted browser preflight permits only authenticated image reads', async t => {
  const f = await fixture(t);
  const response = await f.call('/v1/points/1/image', { method: 'OPTIONS', headers: {
    Origin: 'https://learn.example', 'Access-Control-Request-Method': 'GET', 'Access-Control-Request-Headers': 'authorization' } });
  assert.equal(response.status, 204); assert.equal(response.headers.get('access-control-allow-methods'), 'GET');
  assert.deepEqual(f.calls, []);
});

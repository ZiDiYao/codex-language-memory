import test from 'node:test';
import assert from 'node:assert/strict';
import { createWordImageClassifier, createWordImageCandidateVerifier, createWordImageService,
  WORD_IMAGE_VERIFICATION_POLICY } from '../src/word-images.js';

const point = { kind: 'word', language: 'en', title: 'apple', sense_key: 'fruit', meaning: 'A round fruit.' };
const jpg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0xff, 0xd9]);
function page(overrides = {}) {
  const base = { index: 1, title: 'File:Apple fruit.jpg', imageinfo: [{
    url: 'https://upload.wikimedia.org/wikipedia/commons/a/a0/Apple.jpg',
    thumburl: 'https://upload.wikimedia.org/wikipedia/commons/thumb/a/a0/Apple.jpg/640px-Apple.jpg',
    descriptionurl: 'https://commons.wikimedia.org/wiki/File:Apple.jpg', mime: 'image/jpeg',
    width: 2000, height: 1500, thumbwidth: 640, thumbheight: 480,
    extmetadata: { Artist: { value: '<a href="https://example.org">A &amp; B</a>' },
      LicenseShortName: { value: 'CC BY-SA 4.0' }, LicenseUrl: { value: 'https://creativecommons.org/licenses/by-sa/4.0/' },
      ImageDescription: { value: 'A fresh apple fruit on a table.' } },
  }] };
  if (overrides.info) Object.assign(base.imageinfo[0], overrides.info);
  if (overrides.meta) Object.assign(base.imageinfo[0].extmetadata, overrides.meta);
  return Object.assign(base, Object.fromEntries(Object.entries(overrides).filter(([key]) => !['info','meta'].includes(key))));
}
function source({ pages = [page()], media = () => new Response(jpg, { headers: { 'content-type': 'image/jpeg' } }), search } = {}) {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, init });
    if (url.startsWith('https://commons.wikimedia.org/w/api.php')) return search ? search(url, init) : Response.json({ query: { pages } });
    return media(url, init);
  };
  return { calls, fetchImpl };
}

test('a concrete sense retrieves a Commons raster with credit and no browser-side remote request', async () => {
  const { calls, fetchImpl } = source();
  const image = await createWordImageService({ fetchImpl }).lookup({ ...point, note: 'private note', context: 'private chat' });
  assert.equal(image.status, 'ready'); assert.equal(image.alt, 'Visual clue');
  assert.equal(image.data_url, `data:image/jpeg;base64,${jpg.toString('base64')}`);
  assert.equal(image.source_name, 'Wikimedia Commons'); assert.equal(image.author, 'A & B');
  assert.equal(image.license, 'CC BY-SA 4.0'); assert.equal(image.width, 640); assert.equal(image.height, 480);
  assert.equal(calls.length, 2);
  const search = new URL(calls[0].url);
  assert.equal(search.searchParams.get('gsrnamespace'), '6'); assert.equal(search.searchParams.get('gsrlimit'), '5');
  assert.equal(search.searchParams.get('generator'), 'search'); assert.equal(search.searchParams.get('iiurlwidth'), '640');
  assert.match(search.searchParams.get('gsrsearch'), /^apple fruit filetype:bitmap/u);
  for (const { url, init } of calls) {
    assert.equal(init.redirect, 'error'); assert.equal(init.headers.Authorization, undefined);
    assert.equal(init.headers['Accept-Encoding'], 'identity');
    assert.equal(url.includes('private'), false);
  }
});

test('transparently decoded metadata does not use its compressed transfer length as its body length', async () => {
  const { fetchImpl } = source({ search: () => Response.json({ query: { pages: [page()] } }, {
    headers: { 'content-encoding': 'gzip', 'content-length': '180' },
  }) });
  assert.equal((await createWordImageService({ fetchImpl }).lookup(point)).status, 'ready');
});

test('transparently decoded raster bytes retain their signature check without requiring encoded length equality', async () => {
  const { fetchImpl } = source({ media: () => new Response(jpg, {
    headers: { 'content-type': 'image/jpeg', 'content-encoding': 'gzip', 'content-length': '5' },
  }) });
  const result = await createWordImageService({ fetchImpl }).lookup(point);
  assert.equal(result.status, 'ready'); assert.equal(result.data_url, `data:image/jpeg;base64,${jpg.toString('base64')}`);
});

test('decoded metadata remains byte-bounded even if its compressed transfer length is small', async () => {
  const { fetchImpl } = source({ search: () => Response.json({ padding: 'x'.repeat(512 * 1024 + 1) }, {
    headers: { 'content-encoding': 'br', 'content-length': '100' },
  }) });
  assert.equal((await createWordImageService({ fetchImpl }).lookup(point)).status, 'unavailable');
});

test('decoded raster remains byte-bounded even if its compressed transfer length is small', async () => {
  const { fetchImpl } = source({ media: () => new Response(Buffer.alloc(1024 * 1024 + 1), {
    headers: { 'content-type': 'image/jpeg', 'content-encoding': 'gzip', 'content-length': '100' },
  }) });
  assert.equal((await createWordImageService({ fetchImpl }).lookup(point)).status, 'unavailable');
});

test('abstract, figurative and non-lexical items never reach image search', async () => {
  const fetchImpl = async () => assert.fail('No image request expected');
  const service = createWordImageService({ fetchImpl });
  for (const value of [{ ...point, title: 'freedom' }, { ...point, kind: 'grammar' },
    { ...point, meaning: 'Apple, the software company.' }]) assert.equal((await service.lookup(value)).status, 'not_needed');
  assert.equal((await service.lookup({ ...point, title: 'unclassified-word' })).status, 'unavailable');
});

test('current Commons thumbnail host works after known analytics parameters are removed', async () => {
  const { calls, fetchImpl } = source({ pages: [page({ info: {
    thumburl: 'https://thumb.wikimedia.org/wikipedia/commons/thumb/a/a0/Apple.jpg/960px-Apple.jpg?utm_source=commons.wikimedia.org&utm_campaign=imageinfo&utm_content=thumbnail',
  }, meta: { LicenseShortName: { value: 'CC0' }, LicenseUrl: { value: 'http://creativecommons.org/publicdomain/zero/1.0/deed.en' } } })] });
  const image = await createWordImageService({ fetchImpl }).lookup(point);
  assert.equal(image.status, 'ready'); assert.equal(new URL(calls[1].url).hostname, 'thumb.wikimedia.org');
  assert.equal(new URL(calls[1].url).search, ''); assert.equal(new URL(image.license_url).protocol, 'https:');
});

test('the semantic classifier controls abstract decisions and exact visible-sense search terms', async () => {
  const { calls, fetchImpl } = source({ pages: [page({ title: 'File:Person tidying room.jpg',
    meta: { ImageDescription: { value: 'Someone tidying a room.' } } })] });
  const received = [];
  const service = createWordImageService({ fetchImpl, classifier: async target => {
    received.push(target); return target.title === 'tidy up' ? { imageable: true, queries: ['tidying room'] } : { imageable: false, queries: [] };
  } });
  const action = { ...point, kind: 'expression', title: 'tidy up', meaning: '收拾、整理', context: 'private sentence', note: 'private note' };
  assert.equal((await service.lookup(action)).status, 'ready');
  assert.match(new URL(calls[0].url).searchParams.get('gsrsearch'), /^tidying room /u);
  assert.deepEqual(Object.keys(received[0]).sort(), ['kind','language','meaning','sense_key','title']);
  assert.equal((await service.lookup({ ...point, title: 'opportunity' })).status, 'not_needed');
  assert.equal(calls.length, 2);
});

test('search candidates must match all descriptive query tokens instead of another word sense', async () => {
  const { calls, fetchImpl } = source({ pages: [page({ title: 'File:Bank.jpg',
    meta: { ImageDescription: { value: 'A financial bank building.' } } })] });
  const service = createWordImageService({ fetchImpl, classifier: async () => ({ imageable: true, queries: ['river bank'] }) });
  assert.equal((await service.lookup({ ...point, title: 'bank', sense_key: 'river-edge' })).status, 'unavailable');
  assert.equal(calls.length, 1);
});

test('the same sense is coalesced and cached, while edits and different meanings invalidate the key', async () => {
  const { calls, fetchImpl } = source(); let classifications = 0;
  const service = createWordImageService({ fetchImpl, classifier: async () => { classifications++; return { imageable: true, queries: ['apple'] }; } });
  const [first, second] = await Promise.all([service.lookup(point), service.lookup(point)]);
  assert.equal(first, second); assert.equal(await service.lookup(point), first);
  assert.equal(classifications, 1); assert.equal(calls.length, 2);
  await service.lookup({ ...point, sense_key: 'other-sense' });
  await service.lookup({ ...point, meaning: 'A different definition.' });
  assert.equal(classifications, 3); assert.equal(calls.length, 6);
});

test('cache expiration and entry limits allow a real retry rather than persistent unavailable images', async () => {
  let clock = 100;
  const { calls, fetchImpl } = source();
  const service = createWordImageService({ fetchImpl, now: () => clock, maxEntries: 1, cacheTtlMs: 500 });
  await service.lookup(point); await service.lookup({ ...point, sense_key: 'second' }); await service.lookup(point);
  assert.equal(calls.length, 6);
  clock += 501; await service.lookup(point); assert.equal(calls.length, 8);
});

test('an unavailable response is retried after a short backoff', async () => {
  let clock = 0; const { calls, fetchImpl } = source({ pages: [] });
  const service = createWordImageService({ fetchImpl, now: () => clock });
  await service.lookup(point); await service.lookup(point); assert.equal(calls.length, 1);
  clock = 30001; await service.lookup(point); assert.equal(calls.length, 2);
});

test('cached raster bytes obey the total byte budget', async () => {
  const { calls, fetchImpl } = source(); const service = createWordImageService({ fetchImpl, maxCacheBytes: 20 });
  await service.lookup(point); await service.lookup(point); assert.equal(calls.length, 4);
});

for (const [label, invalid] of [
  ['private image host', page({ info: { thumburl: 'https://127.0.0.1/private.jpg' } })],
  ['host suffix attack', page({ info: { thumburl: 'https://upload.wikimedia.org.attacker.example/image.jpg' } })],
  ['unrecognized query parameters', page({ info: { thumburl: 'https://thumb.wikimedia.org/wikipedia/commons/a.jpg?redirect=https://attacker.example' } })],
  ['URL credentials', page({ info: { thumburl: 'https://secret@upload.wikimedia.org/wikipedia/commons/a.jpg' } })],
  ['SVG source', page({ info: { mime: 'image/svg+xml' } })],
  ['unsafe attribution link', page({ info: { descriptionurl: 'javascript:alert(1)' } })],
  ['unknown license', page({ meta: { LicenseShortName: { value: 'All rights reserved' } } })],
  ['unsafe license link', page({ meta: { LicenseUrl: { value: 'https://attacker.example/licenses/by/4.0/' } } })],
  ['missing author', page({ meta: { Artist: { value: '' } } })],
  ['AI generated source', page({ meta: { Categories: { value: 'AI-generated images' } } })],
]) test(`${label} is rejected before media download`, async () => {
  const { calls, fetchImpl } = source({ pages: [invalid] });
  assert.equal((await createWordImageService({ fetchImpl }).lookup(point)).status, 'unavailable');
  assert.equal(calls.length, 1);
});

for (const [label, media] of [
  ['declared oversize', () => new Response(jpg, { headers: { 'content-type': 'image/jpeg', 'content-length': String(2 * 1024 * 1024) } })],
  ['streamed oversize', () => new Response(Buffer.alloc(1024 * 1024 + 1), { headers: { 'content-type': 'image/jpeg' } })],
  ['SVG content', () => new Response('<svg/>', { headers: { 'content-type': 'image/svg+xml' } })],
  ['HTML mislabeled as raster', () => new Response('<script>alert(1)</script>', { headers: { 'content-type': 'image/jpeg' } })],
  ['bad content length', () => new Response(jpg, { headers: { 'content-type': 'image/jpeg', 'content-length': '999' } })],
  ['remote failure', () => new Response('no', { status: 503 })],
]) test(`${label} falls back without returning unusable media`, async () => {
  const { fetchImpl } = source({ media });
  assert.equal((await createWordImageService({ fetchImpl }).lookup(point)).status, 'unavailable');
});

test('search failures, malformed classifications and hostile query operators fall back cleanly', async () => {
  const { fetchImpl } = source({ search: () => new Response('not json', { headers: { 'content-type': 'application/json' } }) });
  assert.equal((await createWordImageService({ fetchImpl }).lookup(point)).status, 'unavailable');
  for (const value of [{}, { imageable: true, queries: [] }, { imageable: true, queries: ['apple OR secret'] },
    { imageable: true, queries: ['https://private.example'] }, { imageable: true, queries: ['apple namespace:0'] }]) {
    assert.equal((await createWordImageService({ classifier: async () => value, fetchImpl: async () => assert.fail('No search') }).lookup(point)).status, 'unavailable');
  }
});

test('one total timeout bounds classification even if an upstream ignores abort', async () => {
  const service = createWordImageService({ timeoutMs: 25, classifier: async () => new Promise(() => {}), fetchImpl: async () => assert.fail('No search') });
  const started = Date.now(); assert.equal((await service.lookup(point)).status, 'unavailable');
  assert.ok(Date.now() - started < 500);
});

test('closing one caller does not abort a lookup shared with another caller', async () => {
  let release; const gate = new Promise(resolve => { release = resolve; });
  const { fetchImpl } = source();
  const service = createWordImageService({ fetchImpl, classifier: async () => { await gate; return { imageable: true, queries: ['apple'] }; } });
  const controller = new AbortController();
  const closed = service.lookup(point, { signal: controller.signal }), active = service.lookup(point);
  controller.abort(); assert.equal((await closed).status, 'unavailable'); release();
  assert.equal((await active).status, 'ready');
});

function modelResponse(content) { return { choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: JSON.stringify(content) } }] }; }
test('the configured text model classifies only, with notes excluded and DeepSeek thinking disabled', async () => {
  let request;
  const classifier = createWordImageClassifier({ provider: 'deepseek', apiKey: 'test-only-key', model: 'test-model',
    fetchImpl: async (url, init) => { request = { url, ...init, body: JSON.parse(init.body) }; return Response.json(modelResponse({ imageable: false, queries: [] })); } });
  assert.deepEqual(await classifier({ ...point, note: 'private note' }), { imageable: false, queries: [] });
  assert.equal(request.url, 'https://api.deepseek.com/chat/completions');
  assert.deepEqual(request.body.thinking, { type: 'disabled' }); assert.equal(request.body.max_tokens, 250);
  assert.equal(JSON.parse(request.body.messages[1].content).note, undefined);
  assert.match(request.body.messages[0].content, /Never generate images/u); assert.equal(request.redirect, 'error');
});

test('OpenAI classification uses strict Responses output and does not store study data', async () => {
  let request; const result = { imageable: true, queries: ['apple fruit'] };
  const classifier = createWordImageClassifier({ provider: 'openai', apiKey: 'test-only-key', model: 'test-model',
    fetchImpl: async (url, init) => { request = { url, body: JSON.parse(init.body) }; return Response.json({ status: 'completed',
      output: [{ type: 'message', content: [{ type: 'output_text', text: JSON.stringify(result) }] }] }); } });
  assert.deepEqual(await classifier(point), result);
  assert.equal(request.url, 'https://api.openai.com/v1/responses'); assert.equal(request.body.store, false);
  assert.equal(request.body.text.format.strict, true);
});

test('a missing model disables semantic classification; provider refusal and truncation are not interpreted as decisions', async () => {
  assert.equal(createWordImageClassifier({ provider: 'deepseek' }), null);
  for (const result of [{ choices: [{ finish_reason: 'length' }] },
    { choices: [{ finish_reason: 'stop', message: { role: 'assistant', refusal: 'no', content: '{}' } }] }]) {
    const classifier = createWordImageClassifier({ apiKey: 'test-only-key', model: 'test-model', fetchImpl: async () => Response.json(result) });
    await assert.rejects(classifier(point));
  }
});

function subjectPage(name, description, categories = '') {
  return page({ title: `File:${name}.jpg`, info: {
    thumburl: `https://upload.wikimedia.org/wikipedia/commons/a/a0/${encodeURIComponent(name)}.jpg`,
    descriptionurl: `https://commons.wikimedia.org/wiki/File:${encodeURIComponent(name)}.jpg`,
  }, meta: { ImageDescription: { value: description }, Categories: { value: categories } } });
}
const grape = { kind: 'word', language: 'en', title: 'grape', sense_key: 'fruit', meaning: '（名词）葡萄，常作水果或酿酒原料。' };

test('grape means the pictured fruit, never a pub named The Bunch of Grapes', async () => {
  const pub = subjectPage('The Bunch of Grapes London', 'The Bunch of Grapes, a pub building in London. Its sign depicts grapes.', 'Grapes fruit in art');
  const fruit = subjectPage('Green grapes fruit', 'A bunch of fresh green grape fruit on a plain background.');
  const { calls, fetchImpl } = source({ pages: [pub, fruit] });
  const image = await createWordImageService({ fetchImpl }).lookup(grape);
  assert.equal(image.status, 'ready'); assert.match(image.source_url, /Green%20grapes%20fruit/u);
  assert.equal(image.verification_policy, WORD_IMAGE_VERIFICATION_POLICY);
  assert.equal(calls.length, 2); assert.equal(calls[1].url.includes('Bunch'), false);
  assert.match(new URL(calls[0].url).searchParams.get('gsrsearch'), /^grapes fruit /u);
});

test('fruit in a category or caption does not make a building an illustration of fruit', async () => {
  const { calls, fetchImpl } = source({ pages: [subjectPage('Bunch of Grapes',
    'A London public house with a grape sign on its facade.', 'Grape fruit')] });
  let verified = false;
  const image = await createWordImageService({ fetchImpl, candidateVerifier: async () => { verified = true; return ['candidate-1']; } }).lookup(grape);
  assert.equal(image.status, 'unavailable'); assert.equal(calls.length, 1); assert.equal(verified, false);
});

test('category membership alone cannot validate a subject without semantic verification', async () => {
  const { calls, fetchImpl } = source({ pages: [subjectPage('Orchard in winter',
    'Bare branches against the sky.', 'Apple fruit')] });
  assert.equal((await createWordImageService({ fetchImpl }).lookup(point)).status, 'unavailable');
  assert.equal(calls.length, 1);
});

test('literal fruit rejects company logos even when every query token is present', async () => {
  const { calls, fetchImpl } = source({ pages: [subjectPage('Apple fruit logo',
    'Apple company logo in the shape of an apple fruit.')] });
  assert.equal((await createWordImageService({ fetchImpl, candidateVerifier: async () => ['candidate-1'] }).lookup(point)).status, 'unavailable');
  assert.equal(calls.length, 1);
});

test('river bank accepts the verified river edge and rejects a financial bank near a river', async () => {
  const river = { ...point, title: 'bank', sense_key: 'river-edge', meaning: 'Land along the edge of a river.' };
  const { calls, fetchImpl } = source({ pages: [
    subjectPage('Bank by river', 'A financial bank building beside a river.'),
    subjectPage('River edge', 'The sloping earth at the edge of a stream.'),
  ] });
  const image = await createWordImageService({ fetchImpl, classifier: async () => ({ imageable: true, queries: ['river bank'] }),
    candidateVerifier: async (target, candidates) => {
      assert.equal(target.sense_key, 'river-edge'); assert.equal(candidates.length, 1);
      assert.equal(candidates[0].title, 'File:River edge.jpg'); return [candidates[0].id];
    } }).lookup(river);
  assert.equal(image.status, 'ready'); assert.match(image.source_url, /River%20edge/u); assert.equal(calls.length, 2);
});

test('a genuine pub target can still use a verified picture of a pub', async () => {
  const { fetchImpl } = source({ pages: [subjectPage('Traditional pub', 'A traditional pub exterior and entrance.')] });
  const image = await createWordImageService({ fetchImpl, classifier: async () => ({ imageable: true, queries: ['traditional pub'] }),
    candidateVerifier: async (_target, candidates) => [candidates[0].id] }).lookup({ ...point, title: 'pub', meaning: 'A place where people buy and drink beer.' });
  assert.equal(image.status, 'ready');
});

test('two searches are verified in one deduplicated batch and only the ranked approved subject is downloaded', async () => {
  const paper = subjectPage('Creased sheet', 'A heavily creased sheet of paper, showing its folds.');
  const shirt = subjectPage('Rumpled shirt', 'A rumpled shirt showing wrinkles in the fabric.');
  const { calls, fetchImpl } = source({ pages: [paper, shirt] }); let verifications = 0;
  const target = { ...point, title: 'wrinkled', sense_key: 'creased', meaning: '有皱纹的，纸张或布料不平整。' };
  const image = await createWordImageService({ fetchImpl,
    classifier: async () => ({ imageable: true, queries: ['wrinkled paper', 'wrinkled shirt'] }),
    candidateVerifier: async (received, candidates) => {
      verifications++; assert.equal(received.title, 'wrinkled'); assert.equal(candidates.length, 2);
      return [candidates[1].id];
    } }).lookup(target);
  assert.equal(image.status, 'ready'); assert.equal(verifications, 1);
  assert.equal(calls.length, 3); assert.match(calls[2].url, /Rumpled%20shirt/u);
});

test('uncertain semantic verification never falls back to keyword matching', async () => {
  for (const candidateVerifier of [async () => [], async () => { throw new Error('uncertain'); },
    async () => ['candidate-999'], async () => ['candidate-1', 'candidate-1']]) {
    const { calls, fetchImpl } = source();
    assert.equal((await createWordImageService({ fetchImpl, candidateVerifier }).lookup(point)).status, 'unavailable');
    assert.equal(calls.length, 1);
  }
});

test('one total deadline also bounds a verifier that never resolves', async () => {
  const { calls, fetchImpl } = source(); const started = Date.now();
  const image = await createWordImageService({ fetchImpl, timeoutMs: 25, candidateVerifier: async () => new Promise(() => {}) }).lookup(point);
  assert.equal(image.status, 'unavailable'); assert.equal(calls.length, 1); assert.ok(Date.now() - started < 500);
});

test('late semantic approval after the deadline cannot download or cache a ready image', async () => {
  const { calls, fetchImpl } = source(); let approve;
  const service = createWordImageService({ fetchImpl, timeoutMs: 25,
    candidateVerifier: async () => new Promise(resolve => { approve = resolve; }) });
  assert.equal((await service.lookup(point)).status, 'unavailable');
  approve(['candidate-1']);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal((await service.lookup(point)).status, 'unavailable'); assert.equal(calls.length, 1);
});

test('the semantic verifier receives only bounded public metadata and the exact meaning, never notes or media URLs', async () => {
  let request;
  const verifier = createWordImageCandidateVerifier({ provider: 'deepseek', apiKey: 'test-only-key', model: 'test-model',
    fetchImpl: async (url, init) => { request = { url, body: JSON.parse(init.body) }; return Response.json(modelResponse({ candidate_ids: ['candidate-2'] })); } });
  const result = await verifier({ ...grape, note: 'private note', context: 'private chat' }, [
    { id: 'candidate-1', title: '<b>The Bunch of Grapes</b>', description: '<script>secret script</script>A pub named Grapes.', categories: 'Pubs' },
    { id: 'candidate-2', title: 'Grapes fruit', description: 'Fresh grapes on a table.', categories: 'Fruit', url: 'https://private.example' },
  ]);
  assert.deepEqual(result, ['candidate-2']);
  assert.equal(request.url, 'https://api.deepseek.com/chat/completions');
  assert.deepEqual(request.body.thinking, { type: 'disabled' }); assert.equal(request.body.max_tokens, 180);
  const data = JSON.parse(request.body.messages[1].content);
  assert.deepEqual(Object.keys(data.target).sort(), ['kind','language','meaning','sense_key','title']);
  assert.equal(data.candidates[0].title, 'The Bunch of Grapes'); assert.equal(data.candidates[0].description, 'A pub named Grapes.');
  assert.equal(JSON.stringify(data).includes('private'), false); assert.equal(JSON.stringify(data).includes('secret script'), false);
  assert.match(request.body.messages[0].content, /principal depicted subject/u);
});

test('semantic output accepts only supplied unique IDs and rejects refusals or extra fields', async () => {
  assert.equal(createWordImageCandidateVerifier({ provider: 'deepseek' }), null);
  const candidates = [{ id: 'candidate-1', title: 'Apple fruit', description: 'An apple.', categories: '' }];
  for (const value of [{ candidate_ids: ['invented'] }, { candidate_ids: ['candidate-1','candidate-1'] },
    { candidate_ids: ['candidate-1'], reason: 'extra' }, { candidate_ids: 'candidate-1' }]) {
    const verifier = createWordImageCandidateVerifier({ apiKey: 'test-only-key', model: 'test-model', fetchImpl: async () => Response.json(modelResponse(value)) });
    await assert.rejects(verifier(point, candidates), /invalid_image_verification/u);
  }
  const verifier = createWordImageCandidateVerifier({ provider: 'openai', apiKey: 'test-only-key', model: 'test-model',
    fetchImpl: async (_url, init) => {
      const body = JSON.parse(init.body); assert.equal(body.text.format.strict, true);
      assert.equal(body.text.format.name, 'word_image_subjects'); assert.equal(body.store, false);
      return Response.json({ status: 'completed', output: [{ type: 'message', content: [{ type: 'output_text', text: '{"candidate_ids":["candidate-1"]}' }] }] });
    } });
  assert.deepEqual(await verifier(point, candidates), ['candidate-1']);
});

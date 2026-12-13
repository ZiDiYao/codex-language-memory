import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { createPool } from '../src/database.js';
import { migrate } from '../src/migration.js';
import { Repository } from '../src/repository.js';
import { createPersistentWordImageService, installWordImageSchema, checkWordImageSchema,
  runWordImageRetryOnce, wordImageSourceHash, wordImageRetryDelay } from '../src/word-image-jobs.js';
import { WORD_IMAGE_VERIFICATION_POLICY } from '../src/word-images.js';

const url = process.env.TEST_DATABASE_URL;
const dbtest = (name, run) => test(name, { skip: !url, timeout: 20000 }, run);
const image = Object.freeze({ status: 'ready', verification_policy: WORD_IMAGE_VERIFICATION_POLICY, data_url: 'data:image/jpeg;base64,/9j/4AAQ/9k=',
  url: 'https://upload.wikimedia.org/wikipedia/commons/a/a0/Apple.jpg', alt: 'Visual clue',
  source_url: 'https://commons.wikimedia.org/wiki/File:Apple.jpg', source_name: 'Wikimedia Commons',
  author: 'A photographer', license: 'CC BY 4.0', license_url: 'https://creativecommons.org/licenses/by/4.0/', width: 640, height: 480 });
async function fixture(t, { legacySchema = false } = {}) {
  const schema = `images_${randomUUID().replaceAll('-', '')}`, admin = createPool(url);
  await admin.query(`CREATE SCHEMA ${schema}`);
  const pool = createPool(url, { options: `-c search_path=${schema}` });
  await migrate(pool);
  if (legacySchema) await pool.query(await readFile(new URL('./fixtures/word-images-v1.sql', import.meta.url), 'utf8'));
  else await installWordImageSchema(pool);
  t.after(async () => { await pool.end(); await admin.query(`DROP SCHEMA ${schema} CASCADE`); await admin.end(); });
  const principal = { issuer: 'https://images.example/', subject: 'alice' }, repo = new Repository(pool, principal);
  const saved = await repo.save(randomUUID(), [{ kind: 'word', language: 'en', title: 'apple', sense_key: 'fruit',
    meaning: 'An edible fruit.', explanation: 'A round fruit.', examples: [{ text: 'Eat an apple.' }, { text: 'Buy an apple.' }] }]);
  const id = saved.results[0].id, point = (await repo.get_point(id)).record;
  const row = async () => (await pool.query('SELECT * FROM lm_word_images WHERE tenant_id=$1 AND point_id=$2', [repo.tenantId, id])).rows[0];
  const due = async () => pool.query("UPDATE lm_word_images SET next_attempt_at=CURRENT_TIMESTAMP-INTERVAL '1 second' WHERE tenant_id=$1 AND point_id=$2", [repo.tenantId, id]);
  return { pool, principal, repo, point, id, row, due };
}

test('retry backoff grows from one minute to an ongoing daily retry', () => {
  assert.deepEqual(Array.from({ length: 8 }, (_, index) => wordImageRetryDelay(index + 1)),
    [60000,300000,1800000,7200000,43200000,86400000,86400000,86400000]);
  assert.throws(() => wordImageRetryDelay(0)); assert.throws(() => wordImageRetryDelay(1.5));
});

test('source fingerprint changes only with the exact image-classification source', () => {
  const point = { kind: 'word', language: 'en', title: 'apple', sense_key: 'fruit', meaning: 'A fruit.' };
  assert.equal(wordImageSourceHash(point), wordImageSourceHash({ ...point, note: 'private text', encounter_count: 100 }));
  for (const key of ['kind','language','title','sense_key','meaning']) assert.notEqual(wordImageSourceHash(point), wordImageSourceHash({ ...point, [key]: 'changed' }));
});

dbtest('image schema installs explicitly, remains idempotent and keeps the base revision unchanged', async t => {
  const { pool } = await fixture(t);
  assert.equal(await checkWordImageSchema(pool), true);
  assert.deepEqual(await installWordImageSchema(pool), { status: 'current', schema_version: 'word-images.v1' });
  assert.equal((await pool.query('SELECT revision FROM lm_node_migrations')).rows[0].revision, '0012_quiz_context');
  await pool.query("UPDATE lm_word_image_migrations SET schema_version='unexpected' ");
  assert.equal(await checkWordImageSchema(pool), false);
  await assert.rejects(installWordImageSchema(pool), /word_image_schema_incomplete/u);
});

dbtest('partial image schema is rejected rather than silently stamped', async t => {
  const { pool } = await fixture(t);
  await pool.query('DROP TABLE lm_word_images');
  assert.equal(await checkWordImageSchema(pool), false);
  await assert.rejects(installWordImageSchema(pool), /word_image_schema_incomplete/u);
});

dbtest('policy upgrade clears old images and leases, queues recovery, and keeps nonvisual decisions and learning evidence', async t => {
  const { pool, principal, repo, point, row } = await fixture(t, { legacySchema: true });
  const legacyImage = { ...image, source_url: 'https://commons.wikimedia.org/wiki/File:The_Bunch_of_Grapes.jpg' };
  delete legacyImage.verification_policy;
  const oldToken = randomUUID();
  const extra = async title => {
    const saved = await repo.save(randomUUID(), [{ kind: 'word', language: 'en', title, sense_key: 'literal',
      meaning: 'A literal use.', explanation: 'A saved word.', examples: [{ text: `This is ${title}.` }, { text: `Look at ${title}.` }] }]);
    return (await repo.get_point(saved.results[0].id)).record;
  };
  const failed = await extra('pear'), processing = await extra('banana'), nonvisual = await extra('although');
  for (const [target,state,token] of [[point,'ready',null],[failed,'unavailable',null],[processing,'processing',oldToken],[nonvisual,'not_needed',null]]) {
    await pool.query(`INSERT INTO lm_word_images(tenant_id,point_id,source_hash,state,image,attempts,next_attempt_at,lease_token,lease_until)
      VALUES($1,$2,$3,$4,$5::jsonb,4,CURRENT_TIMESTAMP+INTERVAL '1 day',$6,$7)`,
    [repo.tenantId,target.id,wordImageSourceHash(target),state,state === 'ready' ? JSON.stringify(legacyImage) : null,
      token,token ? new Date(Date.now() + 60000) : null]);
  }
  const before = await repo.versions(), beforePoint = (await repo.get_point(point.id)).record;
  assert.equal(await checkWordImageSchema(pool), false, 'old schema cannot pass new readiness');
  assert.deepEqual(await installWordImageSchema(pool), { status: 'migrated', schema_version: 'word-images.v1' });
  assert.equal(await checkWordImageSchema(pool), true);
  const rows = (await pool.query('SELECT * FROM lm_word_images ORDER BY point_id')).rows;
  for (const job of rows) {
    assert.equal(job.policy_version, WORD_IMAGE_VERIFICATION_POLICY); assert.equal(job.image, null);
    assert.equal(job.lease_token, null); assert.equal(job.lease_until, null);
    if (job.point_id === nonvisual.id) { assert.equal(job.state, 'not_needed'); assert.equal(job.attempts, 4); }
    else { assert.equal(job.state, 'pending'); assert.equal(job.attempts, 0); assert.ok(new Date(job.next_attempt_at).getTime() <= Date.now()); }
  }
  assert.equal((await pool.query(`UPDATE lm_word_images SET state='ready',image=$2::jsonb,lease_token=NULL,lease_until=NULL
    WHERE lease_token=$1`, [oldToken,JSON.stringify(legacyImage)])).rowCount, 0, 'pre-upgrade completion cannot restore bytes');
  assert.deepEqual(await repo.versions(), before); assert.deepEqual((await repo.get_point(point.id)).record, beforePoint);
  assert.equal((await pool.query('SELECT COUNT(*)::int n FROM lm_encounters')).rows[0].n, 4);
  assert.equal((await pool.query('SELECT COUNT(*)::int n FROM lm_review_events')).rows[0].n, 0);
  let calls = 0;
  assert.equal(await runWordImageRetryOnce(pool, { lookup: async () => { calls++; return image; } }), true);
  assert.equal(calls, 1); assert.equal((await row()).state, 'ready'); assert.deepEqual((await row()).image, image);
  const reader = createPersistentWordImageService({ pool, service: { lookup: async () => { throw new Error('cache must be used'); } } });
  t.after(() => reader.close()); assert.deepEqual(await reader.lookup(principal, point), image);
  const readyBefore = await row();
  assert.equal((await installWordImageSchema(pool)).status, 'current'); assert.deepEqual(await row(), readyBefore, 'rerunning the installer keeps verified results');
});

dbtest('ready policy constraint blocks old or unverified writers and foreground reads reject unverified provider bytes', async t => {
  const { pool, principal, repo, point, row } = await fixture(t);
  const unverified = { ...image }; delete unverified.verification_policy;
  await pool.query(`INSERT INTO lm_word_images(tenant_id,point_id,source_hash) VALUES($1,$2,$3)`,
    [repo.tenantId,point.id,wordImageSourceHash(point)]);
  await assert.rejects(pool.query(`UPDATE lm_word_images SET state='ready',image=$1::jsonb`, [JSON.stringify(unverified)]), { code: '23514' });
  await assert.rejects(pool.query(`UPDATE lm_word_images SET state='ready',image=$1::jsonb`, [JSON.stringify(image)]), { code: '23514' }, 'legacy default cannot label an old writer current');
  const wrapper = createPersistentWordImageService({ pool, service: { lookup: async () => unverified } }); t.after(() => wrapper.close());
  assert.equal((await wrapper.lookup(principal, point)).status, 'unavailable');
  assert.equal((await row()).state, 'unavailable'); assert.equal((await row()).image, null);
  assert.equal((await row()).policy_version, WORD_IMAGE_VERIFICATION_POLICY);
});

dbtest('a partial policy upgrade is rejected without dropping cached jobs', async t => {
  const { pool, principal, point, row } = await fixture(t);
  const wrapper = createPersistentWordImageService({ pool, service: { lookup: async () => image } }); t.after(() => wrapper.close());
  await wrapper.lookup(principal, point); const before = await row();
  await pool.query('ALTER TABLE lm_word_images DROP CONSTRAINT ck_lm_word_image_verified_subject');
  assert.equal(await checkWordImageSchema(pool), false);
  await assert.rejects(installWordImageSchema(pool), /word_image_schema_incomplete/u);
  assert.deepEqual(await row(), before);
});

dbtest('ready results persist across wrapper restarts without new learning evidence or provider calls', async t => {
  const { pool, principal, repo, point, row } = await fixture(t); let calls = 0;
  const service = { lookup: async () => { calls++; return image; } };
  const before = await repo.versions(), first = createPersistentWordImageService({ pool, service });
  assert.deepEqual(await first.lookup(principal, point), image); await first.close();
  const restarted = createPersistentWordImageService({ pool, service }); t.after(() => restarted.close());
  assert.deepEqual(await restarted.lookup(principal, point), image); assert.equal(calls, 1);
  assert.equal((await row()).state, 'ready');
  assert.deepEqual(await repo.versions(), before);
  assert.equal((await pool.query('SELECT COUNT(*)::integer n FROM lm_encounters')).rows[0].n, 1);
  assert.equal((await pool.query('SELECT COUNT(*)::integer n FROM lm_review_events')).rows[0].n, 0);
});

dbtest('failed lookup queues a durable retry; early reads obey backoff and successful worker retry is reused', async t => {
  const { pool, principal, point, row, due } = await fixture(t); let calls = 0;
  const service = { lookup: async () => ++calls === 1 ? { status: 'unavailable' } : image };
  const foreground = createPersistentWordImageService({ pool, service }); t.after(() => foreground.close());
  const response = await foreground.lookup(principal, point);
  assert.equal(response.status, 'unavailable'); assert.ok(new Date(response.retry_after).getTime() > Date.now());
  const failed = await row(); assert.equal(failed.state, 'unavailable'); assert.equal(failed.attempts, 1);
  const delay = new Date(failed.next_attempt_at) - new Date(failed.updated_at);
  assert.ok(delay >= 59900 && delay <= 60100);
  await foreground.close();
  const restarted = createPersistentWordImageService({ pool, service }); t.after(() => restarted.close());
  assert.equal((await restarted.lookup(principal, point)).retry_after, response.retry_after); assert.equal(calls, 1);
  assert.equal(await runWordImageRetryOnce(pool, service), false);
  await due(); assert.equal(await runWordImageRetryOnce(pool, service), true); assert.equal(calls, 2);
  assert.equal((await row()).state, 'ready'); assert.equal((await row()).attempts, 2);
  const finalReader = createPersistentWordImageService({ pool, service }); t.after(() => finalReader.close());
  assert.deepEqual(await finalReader.lookup(principal, point), image); assert.equal(calls, 2);
});

dbtest('intentional abstract decisions persist and never enter the retry worker', async t => {
  const { pool, principal, point, row, due } = await fixture(t); let calls = 0;
  const service = { lookup: async () => { calls++; return { status: 'not_needed' }; } };
  const wrapper = createPersistentWordImageService({ pool, service }); t.after(() => wrapper.close());
  assert.deepEqual(await wrapper.lookup(principal, point), { status: 'not_needed' });
  assert.equal((await row()).state, 'not_needed'); await due();
  assert.equal(await runWordImageRetryOnce(pool, service), false);
  assert.deepEqual(await wrapper.lookup(principal, point), { status: 'not_needed' }); assert.equal(calls, 1);
});

dbtest('concurrent wrappers and workers lease one provider lookup for the owned word', async t => {
  const { pool, principal, point, due } = await fixture(t); let calls = 0, release;
  const gate = new Promise(resolve => { release = resolve; });
  const service = { lookup: async () => { calls++; await gate; return image; } };
  const first = createPersistentWordImageService({ pool, service }), second = createPersistentWordImageService({ pool, service });
  t.after(async () => { await first.close(); await second.close(); });
  const lookup = first.lookup(principal, point);
  while (calls !== 1) await new Promise(resolve => setTimeout(resolve, 5));
  assert.equal((await second.lookup(principal, point)).status, 'unavailable');
  await due(); assert.equal(await runWordImageRetryOnce(pool, service), false);
  release(); assert.deepEqual(await lookup, image); assert.equal(calls, 1);
});

dbtest('an expired lease can recover after process loss and an old completion cannot overwrite it', async t => {
  const { pool, principal, point, row } = await fixture(t); let calls = 0, release;
  const gate = new Promise(resolve => { release = resolve; });
  const service = { lookup: async () => { calls++; if (calls === 1) { await gate; return { status: 'unavailable' }; } return image; } };
  const wrapper = createPersistentWordImageService({ pool, service }); t.after(() => wrapper.close());
  const old = wrapper.lookup(principal, point);
  while (calls !== 1) await new Promise(resolve => setTimeout(resolve, 5));
  await pool.query("UPDATE lm_word_images SET lease_until=CURRENT_TIMESTAMP-INTERVAL '1 second'");
  assert.equal(await runWordImageRetryOnce(pool, service), true); assert.equal(calls, 2);
  release(); assert.deepEqual(await old, { status: 'unavailable' });
  assert.equal((await row()).state, 'ready'); assert.deepEqual((await row()).image, image);
});

dbtest('disabling pictures purges queued/cached rows and blocks an in-flight completion', async t => {
  const { pool, principal, repo, point, row } = await fixture(t); let calls = 0, release;
  const gate = new Promise(resolve => { release = resolve; });
  const service = { lookup: async () => { calls++; await gate; return image; } };
  const wrapper = createPersistentWordImageService({ pool, service }); t.after(() => wrapper.close());
  const active = wrapper.lookup(principal, point);
  while (calls !== 1) await new Promise(resolve => setTimeout(resolve, 5));
  await repo.settings({ word_images_enabled: false }); assert.equal(await row(), undefined);
  release(); assert.deepEqual(await active, { status: 'disabled' });
  assert.deepEqual(await wrapper.lookup(principal, point), { status: 'disabled' });
  assert.equal(await runWordImageRetryOnce(pool, service), false); assert.equal(calls, 1);
});

dbtest('changing the observed source purges its image and prevents stale bytes from being persisted', async t => {
  const { pool, principal, repo, point, id, row } = await fixture(t); let calls = 0, release;
  const gate = new Promise(resolve => { release = resolve; });
  const service = { lookup: async () => { calls++; if (calls === 1) await gate; return image; } };
  const wrapper = createPersistentWordImageService({ pool, service }); t.after(() => wrapper.close());
  const active = wrapper.lookup(principal, point);
  while (calls !== 1) await new Promise(resolve => setTimeout(resolve, 5));
  await repo.update(id, { meaning: 'An updated observed fruit sense.' }); assert.equal(await row(), undefined);
  release(); assert.deepEqual(await active, { status: 'unavailable' }); assert.equal(await row(), undefined);
  assert.deepEqual(await wrapper.lookup(principal, point), { status: 'unavailable' }); assert.equal(calls, 1);
  const current = (await repo.get_point(id)).record;
  assert.deepEqual(await wrapper.lookup(principal, current), image); assert.equal(calls, 2);
});

dbtest('point deletion cascades retry/cache data and other tenants cannot seed its job', async t => {
  const { pool, principal, repo, point, id, row } = await fixture(t); let calls = 0;
  const service = { lookup: async () => { calls++; return image; } };
  const wrapper = createPersistentWordImageService({ pool, service }); t.after(() => wrapper.close());
  const otherPrincipal = { ...principal, subject: 'bob' }; await new Repository(pool, otherPrincipal).settings();
  assert.deepEqual(await wrapper.lookup(otherPrincipal, point), { status: 'unavailable' }); assert.equal(calls, 0);
  await wrapper.lookup(principal, point); assert.equal((await row()).state, 'ready');
  await repo.delete(id); assert.equal(await row(), undefined);
  assert.equal(await runWordImageRetryOnce(pool, service), false);
});

dbtest('the started worker retries a due job and closes without a retained polling timer', async t => {
  const { pool, principal, point, due, row } = await fixture(t); let calls = 0;
  const service = { lookup: async () => ++calls === 1 ? { status: 'unavailable' } : image };
  const wrapper = createPersistentWordImageService({ pool, service, pollMs: 10 }); t.after(() => wrapper.close());
  await wrapper.lookup(principal, point); await due(); wrapper.start();
  while ((await row()).state !== 'ready') await new Promise(resolve => setTimeout(resolve, 5));
  await wrapper.close(); assert.equal(calls, 2);
  assert.deepEqual(await wrapper.lookup(principal, point), { status: 'unavailable' });
});

dbtest('ready-entry retention evicts the oldest picture while preserving failed retry jobs', async t => {
  const { pool, principal, repo, point, row } = await fixture(t);
  const service = { lookup: async target => target.title === 'celery' ? { status: 'unavailable' } : image };
  const wrapper = createPersistentWordImageService({ pool, service, maxReadyEntries: 1 }); t.after(() => wrapper.close());
  await wrapper.lookup(principal, point);
  const save = async title => {
    const saved = await repo.save(randomUUID(), [{ kind: 'word', language: 'en', title, sense_key: 'food', meaning: 'A food.',
      explanation: 'An ordinary food.', examples: [{ text: `Buy ${title}.` }, { text: `Eat ${title}.` }] }]);
    return (await repo.get_point(saved.results[0].id)).record;
  };
  const failed = await save('celery'); await wrapper.lookup(principal, failed);
  const newer = await save('pear'); await wrapper.lookup(principal, newer);
  assert.equal(await row(), undefined);
  const states = (await pool.query('SELECT point_id,state FROM lm_word_images ORDER BY point_id')).rows;
  assert.deepEqual(states, [{ point_id: failed.id, state: 'unavailable' }, { point_id: newer.id, state: 'ready' }]);
});

dbtest('encoded-byte retention can evict an oversize ready cache without deleting a retry job', async t => {
  const { pool, principal, point, row } = await fixture(t);
  const wrapper = createPersistentWordImageService({ pool, service: { lookup: async () => image }, maxReadyBytes: 1 }); t.after(() => wrapper.close());
  assert.deepEqual(await wrapper.lookup(principal, point), image);
  assert.equal(await row(), undefined);
});

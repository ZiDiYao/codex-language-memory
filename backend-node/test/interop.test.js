import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { createPool } from '../src/database.js';
import { migrate } from '../src/migration.js';
import { Repository } from '../src/repository.js';

const enabled = !!(process.env.TEST_DATABASE_URL && process.env.PYTHON_EXECUTABLE);
const root = fileURLToPath(new URL('../../', import.meta.url));
const bridge = fileURLToPath(new URL('./python_bridge.py', import.meta.url));
const principal = { issuer: 'https://interop-issuer.example/', subject: 'shared-learner-ß' };
const point = {
  kind: 'word', language: 'en', title: 'Straße', sense_key: 'street', meaning: '街道',
  explanation: 'A street in a town, used here to exercise Unicode normalization.',
  examples: [{ text: 'This street is quiet.' }, { text: 'They live on the same street.' }],
  scenes: ['City & travel', 'Ｓｔｒａße'],
};

async function isolatedSchema(t) {
  const schema = `node_interop_${randomBytes(8).toString('hex')}`;
  const admin = createPool(process.env.TEST_DATABASE_URL);
  await admin.query(`CREATE SCHEMA "${schema}"`);
  const url = new URL(process.env.TEST_DATABASE_URL.replace(/^postgresql\+psycopg:/, 'postgresql:'));
  url.searchParams.set('options', `-c search_path=${schema}`);
  const pool = createPool(url.href);
  t.after(async () => {
    await pool.end();
    await admin.query(`DROP SCHEMA "${schema}" CASCADE`);
    await admin.end();
  });
  const python = (method, args = [], kwargs = {}) => {
    const child = spawnSync(process.env.PYTHON_EXECUTABLE, [bridge], {
      cwd: root, env: { ...process.env, DATABASE_URL: url.href }, encoding: 'utf8', timeout: 30_000,
      input: JSON.stringify({ method, principal, args, kwargs }),
    });
    // Do not expose database URLs, SQL parameters or learning data from stderr.
    assert.equal(child.status, 0, `Python bridge failed for ${method}`);
    return JSON.parse(child.stdout);
  };
  return { pool, python, repository: new Repository(pool, principal) };
}

test('Shared base migration matches Python; Node extensions preserve Python CRUD compatibility', { skip: !enabled }, async t => {
  const first = await isolatedSchema(t);
  // Check shared metadata before Node adds its independently versioned tables.
  // Python first brings the shared Node-created base up to the favorite head.
  assert.equal((await migrate(first.pool, { baseOnly: true })).status, 'migrated');
  assert.equal(first.python('migrate').status, 'ok');
  assert.equal(first.python('schema_check').status, 'ok');
  assert.equal((await migrate(first.pool)).status, 'migrated');
  assert.equal((await migrate(first.pool)).status, 'current');
  const second = await isolatedSchema(t);
  assert.equal(second.python('migrate').status, 'ok');
  assert.equal((await migrate(second.pool)).status, 'migrated');
  assert.equal((await migrate(second.pool)).status, 'current');
  assert.equal(second.python('settings').enabled, true);
});

test('Node and Python share identities, receipts, revisions, scenes, senses and review cards', { skip: !enabled }, async t => {
  const { pool, python, repository } = await isolatedSchema(t);
  await migrate(pool);
  const saved = await repository.save('interop-capture-node', [point]);
  assert.equal(saved.results[0].status, 'added');
  const id = saved.results[0].id;
  assert.equal((await repository.versions()).latest_point_id, id);
  assert.deepEqual(python('versions'), await repository.versions());
  assert.equal(python('save', ['interop-capture-node', [point]]).replayed, true);
  const fromNode = (await repository.get_point(id)).record;
  const fromPython = python('get_point', [id]).record;
  assert.equal(fromNode.revision, fromPython.revision);
  assert.deepEqual(fromNode.scenes, fromPython.scenes);
  assert.equal(fromNode.note, fromPython.note);
  assert.equal(fromPython.encounter_count, 1);

  const changed = python('update', [id, { note: '# My street note\nRemember this one.', scenes: ['Everyday life'] }, fromNode.revision]);
  assert.equal(changed.status, 'updated');
  assert.equal((await repository.update(id, { note: 'stale edit' }, fromNode.revision)).error, 'edit_conflict');
  assert.equal((await repository.get_point(id)).record.revision, changed.record.revision);
  const nodeEdit = await repository.update(id, { scenes: [] }, changed.record.revision);
  assert.equal(nodeEdit.status, 'updated');
  assert.equal(python('get_point', [id]).record.revision, nodeEdit.record.revision);
  const favorite = python('update', [id, { favorite: true }, nodeEdit.record.revision]);
  assert.equal(favorite.record.favorite, true);
  assert.equal((await repository.get_point(id)).record.revision, favorite.record.revision);
  assert.equal((await repository.get_point(id)).record.encounter_count, 1);
  const clearFavorite = await repository.update(id, { favorite: false }, favorite.record.revision);
  assert.equal(clearFavorite.record.favorite, false);
  assert.equal(python('get_point', [id]).record.favorite, false);
  assert.equal(python('get_point', [id]).record.revision, clearFavorite.record.revision);

  const alternate = { ...point, title: 'STRASSE', sense_key: 'road', meaning: '道路' };
  const pySaved = python('save', ['interop-capture-python', [alternate]]);
  assert.equal(pySaved.results[0].id, id);
  assert.equal((await repository.save('interop-capture-python', [alternate])).replayed, true);
  const both = (await repository.query({ keyword: 'strasse' })).records;
  assert.equal(both.length, 1);
  assert.equal(both[0].encounter_count, 2);
  assert.equal(both[0].additional_senses.length, 1);
  assert.equal(both[0].revision, python('get_point', [id]).record.revision);

  const review = { result: 'correct', prompt: 'What does this mean?', answer: '街道' };
  assert.equal((await repository.record_review(id, 'interop-review-node', review)).scheduled, true);
  assert.equal(python('record_review', [id, 'interop-review-node', review]).replayed, true);
  assert.equal(python('record_review', [id, 'interop-review-python', review]).scheduled, true);
  assert.equal((await repository.record_review(id, 'interop-review-python', review)).replayed, true);
  const queue = await repository.review({ include_upcoming: true });
  assert.equal(queue.records[0].memory.rated_reviews, 2);
  assert.ok(Number.isFinite(queue.records[0].memory.estimated_recall));
  assert.equal(python('review', [], { include_upcoming: true }).records[0].memory.rated_reviews, 2);
  assert.equal(Number((await pool.query('SELECT count(*) FROM lm_review_events')).rows[0].count), 2);

  const avenue = (await repository.save('interop-favorite-avenue', [{ ...point, title: 'avenue' }])).results[0].id;
  const boulevard = (await repository.save('interop-favorite-boulevard', [{ ...point, title: 'boulevard' }])).results[0].id;
  for (const pointId of [id, avenue, boulevard]) await repository.update(pointId, { favorite: true });
  const firstFavorite = await repository.query({ favorite: true, limit: 1 });
  const secondFavorite = python('query', [], { favorite: true, limit: 1, cursor: firstFavorite.next_cursor });
  const thirdFavorite = await repository.query({ favorite: true, limit: 1, cursor: secondFavorite.next_cursor });
  assert.deepEqual(new Set([...firstFavorite.records, ...secondFavorite.records, ...thirdFavorite.records].map(record => record.id)),
    new Set([id, avenue, boulevard]), 'Node and Python can continue each other\'s favorite-scoped cursors');
  assert.equal(thirdFavorite.next_cursor, null);

  const beforeView = (await repository.get_point(id)).record, versionsBeforeView = await repository.versions();
  await repository.record_view(id);
  const firstViewedAt = (await pool.query('SELECT viewed_at FROM lm_point_views WHERE tenant_id=$1 AND point_id=$2', [repository.tenantId, id])).rows[0].viewed_at;
  assert.equal(python('record_view', [id]).viewed, true);
  assert.equal((await pool.query('SELECT viewed_at FROM lm_point_views WHERE tenant_id=$1 AND point_id=$2', [repository.tenantId, id])).rows[0].viewed_at, firstViewedAt);
  assert.deepEqual((await repository.get_point(id)).record, beforeView);
  assert.deepEqual(await repository.versions(), versionsBeforeView);
  python('record_view', [avenue]);
  const advanced = { favorite: true, viewed: true, date_field: 'created_at', start_at: '2000-01-01T00:00:00Z',
    end_at: '2100-01-01T00:00:00Z', min_encounters: 1, max_encounters: 2, limit: 1 };
  const firstViewed = await repository.query(advanced);
  const secondViewed = python('query', [], { ...advanced, start_at: '2000-01-01T00:00:00.000000+00:00', cursor: firstViewed.next_cursor });
  assert.deepEqual(new Set([...firstViewed.records, ...secondViewed.records].map(record => record.id)), new Set([id, avenue]));
  assert.equal(secondViewed.next_cursor, null);
  assert.deepEqual((await repository.query({ viewed: false })).records.map(record => record.id), [boulevard]);
  const countScope = { favorite: true, viewed: true, date_field: 'created_at', start_at: '2000-01-01T00:00:00Z',
    end_at: '2100-01-01T00:00:00Z' };
  assert.deepEqual(await repository.save_counts(countScope), { total: 2, once: 1, repeated: 1 });
  assert.deepEqual(python('save_counts', [], countScope), await repository.save_counts(countScope));
  assert.deepEqual(python('save_counts'), { total: 3, once: 2, repeated: 1 });

  assert.equal((await repository.settings({ explanation_language: 'zh' })).explanation_language, 'zh');
  assert.equal(python('settings').explanation_language, 'zh');
  python('settings', [{ enabled: false }]);
  assert.equal((await repository.settings()).enabled, false);
  const other = new Repository(pool, { ...principal, subject: 'another-learner' });
  assert.deepEqual(await other.versions(), { content: 0, preferences: 0, latest_point_id: 0 });
  assert.deepEqual((await other.query({})).records, []);
  assert.equal((await other.get_point(id)).status, 'not_found');
});

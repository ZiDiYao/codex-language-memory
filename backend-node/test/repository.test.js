import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { after, before, describe, test } from 'node:test';
import { createPool, checkSchema, timestamp, SCHEMA_REVISION } from '../src/database.js';
import { migrate } from '../src/migration.js';
import { Repository } from '../src/repository.js';

const url = process.env.TEST_DATABASE_URL;
const point = {
  kind: 'word', language: 'en', title: 'rinse', sense_key: 'wash', meaning: '冲洗',
  explanation: 'Rinse something with water.',
  examples: [{ text: 'Rinse your mouth.', translation: '漱口。' }, { text: 'Rinse the cup.' }],
  scenes: ['Cleaning & hygiene', 'At home'],
};

describe('PostgreSQL Node repository', { skip: !url, concurrency: false }, () => {
  let admin; let pool;
  const schema = `node_repo_${randomUUID().replaceAll('-', '')}`;
  const principal = (name) => ({ issuer: 'https://identity.example/', subject: `${schema}-${name}` });
  const repo = (name) => new Repository(pool, principal(name));
  const save = async (repository, overrides = {}, requestId = `save-${randomUUID()}`) => {
    const result = await repository.save(requestId, [{ ...point, ...overrides }]);
    assert.equal(result.results[0].status, 'added');
    return result.results[0].id;
  };

  before(async () => {
    admin = createPool(url);
    await admin.query(`CREATE SCHEMA ${schema}`);
    pool = createPool(url, { options: `-c search_path=${schema}` });
    assert.equal((await migrate(pool)).status, 'migrated');
  });
  after(async () => {
    await pool?.end();
    if (admin) {
      await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
      await admin.end();
    }
  });

  test('migration is concurrent-safe, non-destructive, and rejects unknown heads', async () => {
    const repository = repo('migration');
    const id = await save(repository);
    const results = await Promise.all([migrate(pool), migrate(pool), migrate(pool)]);
    assert.ok(results.every((result) => result.status === 'current'));
    assert.equal(await checkSchema(pool), true);
    assert.equal((await repository.getPoint(id)).status, 'found');
    await pool.query("UPDATE alembic_version SET version_num='future_unsupported'");
    await assert.rejects(migrate(pool), /Unsupported/);
    assert.equal((await repository.getPoint(id)).status, 'found');
    await pool.query('UPDATE alembic_version SET version_num=$1', [SCHEMA_REVISION]);
  });

  test('0004 upgrade defaults old favorites to false and safely accepts a Python-first favorite column', async t => {
    for (const pythonFirst of [false, true]) {
      const name = `favorite_upgrade_${randomUUID().replaceAll('-', '')}`;
      await admin.query(`CREATE SCHEMA ${name}`);
      const legacy = createPool(url, { options: `-c search_path=${name}` });
      t.after(async () => { await legacy.end(); await admin.query(`DROP SCHEMA ${name} CASCADE`); });
      for (const migration of ['0001_remote_storage', '0002_desktop_imports', '0003_lightweight_capture', '0004_activity_events'])
        await legacy.query(await readFile(new URL(`../migrations/${migration}.sql`, import.meta.url), 'utf8'));
      const repository = new Repository(legacy, principal(name));
      const id = await save(repository);
      if (pythonFirst) {
        await legacy.query('ALTER TABLE lm_points ADD COLUMN favorite BOOLEAN NOT NULL DEFAULT FALSE');
        await legacy.query('UPDATE lm_points SET favorite=TRUE WHERE tenant_id=$1 AND id=$2', [repository.tenantId, id]);
        await legacy.query("UPDATE alembic_version SET version_num='0002_point_favorite'");
      }
      const before = (await legacy.query('SELECT * FROM lm_points WHERE tenant_id=$1 AND id=$2', [repository.tenantId, id])).rows[0];
      assert.equal(await checkSchema(legacy), false);
      const outcomes = await Promise.all([migrate(legacy), migrate(legacy)]);
      assert.deepEqual(outcomes.map(result => result.status).sort(), ['current', 'migrated']);
      assert.equal(await checkSchema(legacy), true);
      const after = (await legacy.query('SELECT * FROM lm_points WHERE tenant_id=$1 AND id=$2', [repository.tenantId, id])).rows[0];
      assert.deepEqual(after, { ...before, favorite: pythonFirst });
      assert.equal((await repository.getPoint(id)).record.favorite, pythonFirst);
      assert.equal((await legacy.query('SELECT count(*)::integer n FROM lm_encounters')).rows[0].n, 1);
    }
  });

  test('0005 upgrades views additively without inferring any historical expansions', async t => {
    const name = `views_upgrade_${randomUUID().replaceAll('-', '')}`;
    await admin.query(`CREATE SCHEMA ${name}`);
    const legacy = createPool(url, { options: `-c search_path=${name}` });
    t.after(async () => { await legacy.end(); await admin.query(`DROP SCHEMA ${name} CASCADE`); });
    for (const migration of ['0001_remote_storage', '0002_desktop_imports', '0003_lightweight_capture', '0004_activity_events', '0005_point_favorite'])
      await legacy.query(await readFile(new URL(`../migrations/${migration}.sql`, import.meta.url), 'utf8'));
    const repository = new Repository(legacy, principal(name));
    const id = await save(repository);
    const before = (await repository.getPoint(id)).record, versions = await repository.versions();
    const outcomes = await Promise.all([migrate(legacy), migrate(legacy)]);
    assert.deepEqual(outcomes.map(result => result.status).sort(), ['current', 'migrated']);
    assert.equal(await checkSchema(legacy), true);
    assert.deepEqual((await repository.getPoint(id)).record, before);
    assert.deepEqual(await repository.versions(), versions);
    assert.equal((await legacy.query('SELECT count(*)::integer n FROM lm_point_views')).rows[0].n, 0);
    assert.equal((await repository.query({ viewed: false })).records[0].id, id);
  });

  test('principal controls isolation across every query, mutation, and receipt', async () => {
    const alice = repo('alice'); const bob = repo('bob');
    const id = await save(alice, {}, 'identical-request');
    assert.deepEqual((await bob.query()).records, []);
    assert.deepEqual((await bob.scenes()).scenes, []);
    assert.deepEqual((await bob.languages()).languages, []);
    assert.equal((await bob.getPoint(id)).status, 'not_found');
    assert.equal((await bob.update(id, { note: 'stolen' })).status, 'not_found');
    assert.equal((await bob.delete(id)).status, 'not_found');
    assert.equal((await bob.recordReview(id, 'identical-review', { result: 'correct' })).status, 'not_found');
    assert.deepEqual((await bob.review()).records, []);
    const sameSubject = new Repository(pool, { issuer: 'https://different.example/', subject: principal('alice').subject });
    assert.deepEqual((await sameSubject.query()).records, []);
    const forged = new Repository(pool, { ...principal('bob'), user_id: alice.tenantId });
    assert.deepEqual((await forged.query()).records, []);
    const otherId = await save(bob, {}, 'identical-request');
    assert.notEqual(id, otherId);
    await bob.settings({ first_language: 'fr', enabled: false });
    assert.equal((await alice.settings()).enabled, true);
    assert.equal((await alice.settings()).first_language, null);
  });

  test('views record only the first server time without changing points, learning evidence or versions', async () => {
    const repository = repo('views'), other = repo('views-other');
    const id = await save(repository);
    await repository.record_review(id, 'views-review-fixture', { result: 'correct' });
    await repository.update(id, { favorite: true, status: 'mastered' });
    const record = (await repository.getPoint(id)).record;
    const versions = await repository.versions();
    const snapshot = async () => {
      const evidence = {};
      evidence.point = (await pool.query('SELECT * FROM lm_points WHERE tenant_id=$1 AND id=$2', [repository.tenantId, id])).rows;
      for (const table of ['lm_encounters', 'lm_review_events', 'lm_memory_states', 'lm_save_requests', 'lm_review_requests'])
        evidence[table] = (await pool.query(`SELECT * FROM ${table} WHERE tenant_id=$1`, [repository.tenantId])).rows;
      return evidence;
    };
    const before = await snapshot();
    assert.equal((await repository.query({ viewed: true })).records.length, 0, 'reading a point does not fabricate a view');
    assert.deepEqual(await repository.record_view(id), { status: 'recorded', record_id: id, viewed: true });
    const first = (await pool.query('SELECT * FROM lm_point_views WHERE tenant_id=$1 AND point_id=$2', [repository.tenantId, id])).rows[0];
    assert.ok(Number.isFinite(Date.parse(first.viewed_at)));
    const repeats = await Promise.all(Array.from({ length: 6 }, () => repository.record_view(id)));
    assert.ok(repeats.every(result => result.status === 'recorded'));
    assert.deepEqual((await pool.query('SELECT * FROM lm_point_views WHERE tenant_id=$1 AND point_id=$2', [repository.tenantId, id])).rows, [first]);
    assert.deepEqual(await snapshot(), before);
    assert.deepEqual(await repository.versions(), versions);
    assert.deepEqual((await repository.getPoint(id)).record, record, 'view metadata is excluded from serialization and revision');
    assert.equal((await repository.query({ viewed: true })).records[0].id, id);
    assert.equal((await repository.query({ viewed: false })).records.length, 0);
    assert.equal((await repository.query({ viewed: null })).records.length, 1);
    assert.equal((await other.record_view(id)).status, 'not_found');
    assert.equal((await other.query({ viewed: true })).records.length, 0);
    await assert.rejects(pool.query('INSERT INTO lm_point_views(tenant_id,point_id) VALUES($1,$2)', [other.tenantId, id]),
      error => error.code === '23503');
    await repository.delete(id);
    assert.equal((await pool.query('SELECT count(*)::integer n FROM lm_point_views WHERE tenant_id=$1', [repository.tenantId])).rows[0].n, 0);
  });

  test('advanced date/count/viewed filters compose with all existing filters and scoped pagination', async () => {
    const repository = repo('advanced-filter');
    const empty = repo('counts-without-tenant');
    assert.deepEqual(await empty.save_counts(), { total: 0, once: 0, repeated: 0 });
    assert.deepEqual(await empty.save_counts({ needs_enrichment: true }), { total: 0, once: 0, repeated: 0 });
    assert.equal((await pool.query('SELECT count(*)::integer n FROM lm_tenants WHERE id=$1', [empty.tenantId])).rows[0].n, 0,
      'a distribution read does not create an empty tenant');
    const start = '2026-11-01T00:00:00Z', end = '2026-11-04T00:00:00Z';
    const inputs = [
      ['needle start', start, 2, true, 'new', true, 'en', 'Kitchen'],
      ['needle last microsecond', '2026-11-03T23:59:59.999999Z', 3, true, 'new', true, 'en-ca', 'Kitchen'],
      ['needle excluded end', end, 2, true, 'new', true, 'en', 'Kitchen'],
      ['needle excluded before', '2026-10-31T23:59:59.999999Z', 2, true, 'new', true, 'en', 'Kitchen'],
      ['needle low count', '2026-11-02T00:00:00Z', 1, true, 'new', true, 'en', 'Kitchen'],
      ['needle high count', '2026-11-02T00:00:00Z', 4, true, 'new', true, 'en', 'Kitchen'],
      ['needle unviewed', '2026-11-02T00:00:00Z', 2, false, 'new', true, 'en', 'Kitchen'],
      ['needle mastered', '2026-11-02T00:00:00Z', 2, true, 'mastered', true, 'en', 'Kitchen'],
      ['needle unstarred', '2026-11-02T00:00:00Z', 2, true, 'new', false, 'en', 'Kitchen'],
      ['needle French', '2026-11-02T00:00:00Z', 2, true, 'new', true, 'fr', 'Kitchen'],
      ['needle elsewhere', '2026-11-02T00:00:00Z', 2, true, 'new', true, 'en', 'Elsewhere'],
      ['unrelated title', '2026-11-02T00:00:00Z', 2, true, 'new', true, 'en', 'Kitchen'],
    ];
    const ids = [];
    for (const [title, created, count, viewed, status, favorite, language, scene] of inputs) {
      const id = await save(repository, { title, language, scenes: [scene] }); ids.push(id);
      await repository.update(id, { status, favorite });
      await pool.query(`UPDATE lm_points SET created_at=$3,last_seen_at='2026-11-06T00:00:00Z',encounter_count=$4
        WHERE tenant_id=$1 AND id=$2`, [repository.tenantId, id, created, count]);
      if (viewed) await repository.record_view(id);
    }
    const filters = { favorite: true, language: 'en', include_variants: true, kind: 'word', scene: 'Kitchen', status: 'new',
      keyword: 'needle', date_field: 'created_at', start_at: start, end_at: end, min_encounters: 2, max_encounters: 3, viewed: true, limit: 1 };
    const first = await repository.query(filters);
    assert.equal(first.has_more, true);
    const next = await repository.query({ ...filters, start_at: '2026-11-01T00:00:00.000000+00:00', cursor: first.next_cursor });
    assert.deepEqual(new Set([...first.records, ...next.records].map(record => record.id)), new Set([ids[0], ids[1]]));
    assert.equal(next.has_more, false);
    assert.deepEqual((await repository.query({ ...filters, viewed: false })).records.map(record => record.id), [ids[6]]);
    assert.equal((await repository.query({ ...filters, viewed: null, limit: 50 })).records.length, 3);
    assert.equal((await repository.query({ ...filters, date_field: 'last_seen_at' })).records.length, 0);
    assert.equal((await repository.query({ min_encounters: Number.MAX_SAFE_INTEGER })).records.length, 0);
    for (const changed of [{ date_field: 'last_seen_at' }, { start_at: '2026-11-01T00:00:00.000001Z' },
      { end_at: '2026-11-05T00:00:00Z' }, { min_encounters: 1 }, { max_encounters: 4 }, { viewed: false }, { viewed: null }])
      await assert.rejects(repository.query({ ...filters, ...changed, cursor: first.next_cursor }), /invalid_request/);
    for (const invalid of [{ viewed: 'true' }, { min_encounters: true }, { min_encounters: 3, max_encounters: 2 },
      { start_at: end, end_at: start }, { date_field: 'viewed_at' }])
      await assert.rejects(repository.query(invalid), /invalid_request/);
    const countScope = { favorite: true, language: 'en', include_variants: true, kind: 'word', scene: 'Kitchen',
      status: 'new', keyword: 'needle', date_field: 'created_at', start_at: start, end_at: end, viewed: true };
    const other = repo('advanced-count-other'); await save(other, { title: 'needle private' });
    const versions = await repository.versions();
    assert.equal((await repository.query()).records.length, 10, 'the ordinary query is paginated');
    assert.deepEqual(await repository.save_counts(), { total: 12, once: 1, repeated: 11 }, 'counts cover every matching record');
    assert.deepEqual(await other.save_counts(), { total: 1, once: 1, repeated: 0 });
    assert.deepEqual(await repository.save_counts(countScope), { total: 4, once: 1, repeated: 3 });
    assert.deepEqual(await repository.save_counts({ ...countScope, viewed: false }), { total: 1, once: 0, repeated: 1 });
    assert.deepEqual(await repository.save_counts({ ...countScope, viewed: null }), { total: 5, once: 1, repeated: 4 });
    assert.deepEqual(await repository.save_counts({ ...countScope, date_field: 'last_seen_at' }), { total: 0, once: 0, repeated: 0 });
    assert.deepEqual(await repository.save_counts({ ...countScope, favorite: false }), { total: 1, once: 0, repeated: 1 });
    assert.deepEqual(await repository.save_counts({ ...countScope, status: 'mastered' }), { total: 1, once: 0, repeated: 1 });
    assert.deepEqual(await repository.versions(), versions, 'count reads never change the content/preferences feed');
    for (const field of ['min_encounters', 'max_encounters', 'limit', 'offset', 'cursor'])
      await assert.rejects(repository.save_counts({ ...countScope, [field]: 1 }), /invalid_request/);
    assert.deepEqual(await repository.save_counts({ needs_enrichment: true }), { total: 0, once: 0, repeated: 0 });
    await pool.query('UPDATE lm_points SET examples=$3::jsonb WHERE tenant_id=$1 AND id=$2',
      [repository.tenantId, ids[4], JSON.stringify([{ text: 'Same.' }, { text: 'ＳＡＭＥ．' }])]);
    await repository.observe('count-pending-fixture', [{ kind: 'word', language: 'en', title: 'pending count fixture' }]);
    assert.deepEqual(await repository.save_counts({ needs_enrichment: true }), { total: 2, once: 2, repeated: 0 });
    assert.equal((await repository.query({ needs_enrichment: true, limit: 50 })).records.length, 2,
      'readiness counts use the same Unicode-distinct example rule as record queries');
    await repository.update(ids[4], { note: '' });
    assert.deepEqual(await repository.save_counts({ needs_enrichment: true }), { total: 1, once: 1, repeated: 0 });
  });

  test('word senses and retries share one encounter, preserve edits, and cannot resurrect deleted points', async () => {
    const repository = repo('meanings');
    const batch = [point, { ...point, sense_key: 'food rinse', meaning: '冲掉食物杂质', scenes: ['Cooking'] }];
    const result = await repository.save('word-two-meanings', batch);
    assert.deepEqual(result.results.map((r) => r.status), ['added', 'merged']);
    const id = result.results[0].id;
    assert.equal(result.results[1].encounter_count, 1);
    let record = (await repository.getPoint(id)).record;
    assert.equal(record.additional_senses.length, 1);
    assert.deepEqual(record.scenes, ['Cleaning & hygiene', 'At home', 'Cooking']);
    const replay = await repository.save('word-two-meanings', batch);
    assert.equal(replay.replayed, true);
    assert.deepEqual(replay.results, result.results);
    assert.equal((await repository.save('word-two-meanings', [point])).error, 'request_id_conflict');
    await repository.update(id, { note: 'rinse\nMy own note' });
    await repository.save('word-next-encounter', [point]);
    record = (await repository.getPoint(id)).record;
    assert.equal(record.note, 'rinse\nMy own note');
    assert.equal(record.encounter_count, 2);
    await repository.delete(id);
    assert.equal((await repository.save('word-two-meanings', batch)).results[0].deleted, true);
    assert.deepEqual((await repository.query()).records, []);
  });

  test('changes watermark identifies new tenant records without counting merges, edits, reviews or deleted maximum IDs as additions', async () => {
    const alice = repo('watermark-alice'), bob = repo('watermark-bob');
    assert.deepEqual(await alice.versions(), { content: 0, preferences: 0, latest_point_id: 0 });
    assert.equal((await bob.versions()).latest_point_id, 0);
    const first = await save(alice);
    assert.equal((await alice.versions()).latest_point_id, first);
    const bobFirst = await save(bob, { title: 'separate tenant' });
    assert.ok(bobFirst > first);
    assert.equal((await alice.versions()).latest_point_id, first, 'other tenants cannot advance this account watermark');
    const merged = await alice.save('watermark-merge-request', [point]);
    assert.equal(merged.results[0].status, 'merged');
    const initial = await alice.versions();
    assert.equal(initial.latest_point_id, first);
    await alice.update(first, { note: 'An edited learning note.' });
    await alice.recordReview(first, 'watermark-review-request', { result: 'correct' });
    await alice.settings({ ui_language: 'zh' });
    const changed = await alice.versions();
    assert.ok(changed.content > initial.content);
    assert.ok(changed.preferences > initial.preferences);
    assert.equal(changed.latest_point_id, first);
    const second = await save(alice, { title: 'slice' });
    assert.ok(second > first);
    let acknowledged = (await alice.versions()).latest_point_id;
    const previousCount = (await alice.query()).records.length;
    assert.equal(acknowledged, second);
    await alice.delete(second);
    const afterDelete = await alice.versions();
    assert.equal(afterDelete.latest_point_id, first, 'the API reports current maximum, not a historical counter');
    assert.equal(afterDelete.latest_point_id > acknowledged, false, 'deleting the latest record cannot signal an addition');
    acknowledged = Math.max(acknowledged, afterDelete.latest_point_id);
    const replacement = await save(alice, { title: 'chop' });
    assert.equal((await alice.query()).records.length, previousCount, 'net record count alone misses this replacement');
    assert.ok((await alice.versions()).latest_point_id > acknowledged);
    assert.equal((await alice.versions()).latest_point_id, replacement);
    await alice.delete(replacement);
    await alice.delete(first);
    assert.equal((await alice.versions()).latest_point_id, 0);
    assert.equal((await bob.versions()).latest_point_id, bobFirst);
  });

  test('scenes overlap across types and compose with language and kind, including Unicode normalization', async () => {
    const repository = repo('scenes');
    const id = await save(repository);
    await save(repository, { kind: 'expression', title: 'wash your hands', scenes: ['Cleaning & hygiene'] });
    const regional = await save(repository, { language: 'en-CA', title: 'wipe', scenes: ['Cleaning & hygiene'] });
    await save(repository, { language: 'fr', title: 'rincer', scenes: ['Cleaning & hygiene'] });
    assert.equal((await repository.query({ language: 'en', scene: 'cleaning & hygiene' })).records.length, 2);
    assert.deepEqual(new Set((await repository.query({ language: 'en', kind: 'word', scene: 'Cleaning & hygiene', include_variants: true })).records.map((r) => r.id)), new Set([id, regional]));
    const scenes = await repository.scenes({ language: 'en' });
    assert.equal(scenes.total, 2);
    assert.equal(scenes.scenes.reduce((sum, s) => sum + s.count, 0), 3);
    const unicodeId = await save(repository, { title: 'ß'.repeat(80), sense_key: 'ß'.repeat(150), scenes: ['ß'.repeat(80)] });
    assert.equal((await repository.query({ scene: 'ss'.repeat(80) })).records[0].id, unicodeId);
    const repeated = await repository.save('unicode-repeat', [{ ...point, title: 'SS'.repeat(80), scenes: ['ß'.repeat(80)] }]);
    assert.equal(repeated.results[0].id, unicodeId);
  });

  test('optimistic revisions and manual scene edits survive repeated capture', async () => {
    const repository = repo('editing'); const id = await save(repository);
    const revision = (await repository.getPoint(id)).record.revision;
    assert.equal((await repository.update(id, { scenes: ['At home'] }, revision)).status, 'updated');
    assert.equal((await repository.update(id, { note: 'lost edit' }, revision)).error, 'edit_conflict');
    await repository.save('after-manual-subset', [point]);
    assert.deepEqual((await repository.getPoint(id)).record.scenes, ['At home']);
    await repository.update(id, { scenes: [] });
    await repository.save('after-manual-clear', [point]);
    assert.deepEqual((await repository.getPoint(id)).record.scenes, []);
    const second = await save(repository, { title: 'wipe' });
    assert.equal((await repository.update(second, { title: 'rinse', scenes: ['Other'] })).error, 'identity_conflict');
    assert.equal((await repository.getPoint(second)).record.title, 'wipe');
  });

  test('favorite toggles are tenant scoped, revision protected and independent of learning evidence', async () => {
    const repository = repo('favorites'), other = repo('other-favorites');
    const id = await save(repository);
    assert.equal((await repository.getPoint(id)).record.favorite, false);
    await repository.recordReview(id, 'favorite-review-fixture', { result: 'correct', answer: 'rinse' });
    await repository.update(id, { status: 'mastered' });
    const current = (await repository.getPoint(id)).record;
    const snapshot = async () => {
      const point = (await pool.query('SELECT * FROM lm_points WHERE tenant_id=$1 AND id=$2', [repository.tenantId, id])).rows[0];
      const tables = {};
      for (const table of ['lm_encounters', 'lm_review_events', 'lm_memory_states'])
        tables[table] = (await pool.query(`SELECT * FROM ${table} WHERE tenant_id=$1 AND point_id=$2`, [repository.tenantId, id])).rows;
      return { point, tables };
    };
    const before = await snapshot(), versions = await repository.versions();
    const updated = await repository.update(id, { favorite: true }, current.revision);
    assert.equal(updated.status, 'updated'); assert.equal(updated.record.favorite, true);
    assert.notEqual(updated.record.revision, current.revision);
    assert.equal((await repository.query()).records[0].favorite, true);
    const after = await snapshot();
    assert.deepEqual(after.point, { ...before.point, favorite: true }, 'only favorite changes, including encounter/review timestamps and mastery');
    assert.deepEqual(after.tables, before.tables, 'favorite never inserts encounters, reviews or FSRS state');
    assert.deepEqual(await repository.versions(), { ...versions, content: versions.content + 1 });
    assert.equal((await other.update(id, { favorite: false })).status, 'not_found');
    assert.equal((await repository.update(id, { favorite: false }, current.revision)).error, 'edit_conflict');
    assert.equal((await repository.getPoint(id)).record.favorite, true);
    await repository.save('favorite-rich-reencounter', [point]);
    await repository.observe('favorite-minimal-reencounter', [{ kind: point.kind, language: point.language, title: point.title }]);
    const repeated = (await repository.getPoint(id)).record;
    assert.equal(repeated.favorite, true); assert.equal(repeated.encounter_count, current.encounter_count + 2);
    assert.equal(repeated.status, 'mastered');
    const beforeClear = await snapshot();
    assert.equal((await repository.update(id, { favorite: false }, repeated.revision)).record.favorite, false);
    const cleared = await snapshot();
    assert.deepEqual(cleared.point, { ...beforeClear.point, favorite: false });
    assert.deepEqual(cleared.tables, beforeClear.tables);
  });

  test('favorite filters combine with learning filters and bind pagination cursors to their own scope', async () => {
    const repository = repo('favorite-filter'), other = repo('favorite-filter-other');
    const inputs = [
      ['needle one', 'en', 'Kitchen', 'new', true],
      ['needle two', 'en-ca', 'Kitchen', 'new', true],
      ['needle three', 'en', 'Kitchen', 'mastered', true],
      ['needle quatre', 'fr', 'Kitchen', 'new', true],
      ['needle five', 'en', 'Kitchen', 'new', false],
      ['needle six', 'en', 'Elsewhere', 'new', true],
      ['unrelated seven', 'en', 'Kitchen', 'new', true],
      ['needle eight', 'en', 'Kitchen', 'new', true],
      ['needle nine', 'en', 'Kitchen', 'new', false],
    ];
    const ids = [];
    for (const [title, language, scene, status, favorite] of inputs) {
      const id = await save(repository, { title, language, scenes: [scene] });
      await repository.update(id, { status, favorite }); ids.push(id);
    }
    const otherId = await save(other, { title: 'needle other', scenes: ['Kitchen'] });
    await other.update(otherId, { favorite: true });
    assert.equal((await repository.query({ favorite: true })).records.length, 7);
    assert.deepEqual(new Set((await repository.query({ favorite: false })).records.map(record => record.id)), new Set([ids[4], ids[8]]));
    assert.equal((await repository.query({ favorite: null })).records.length, 9);
    assert.equal((await repository.query()).records.length, 9);
    const filters = { favorite: true, language: 'en', include_variants: true, kind: 'word',
      scene: 'Kitchen', status: 'new', keyword: 'needle', limit: 1 };
    const found = []; let cursor = null;
    do {
      const page = await repository.query({ ...filters, cursor });
      assert.ok(page.records.every(record => record.favorite === true && record.status === 'new'));
      found.push(...page.records.map(record => record.id)); cursor = page.next_cursor;
    } while (cursor);
    assert.equal(found.length, 3); assert.deepEqual(new Set(found), new Set([ids[0], ids[1], ids[7]]));
    assert.deepEqual((await repository.query({ ...filters, status: 'mastered' })).records.map(record => record.id), [ids[2]]);
    const starred = await repository.query({ favorite: true, limit: 1 });
    for (const favorite of [false, null])
      await assert.rejects(repository.query({ favorite, limit: 1, cursor: starred.next_cursor }), /invalid_request/);
    await assert.rejects(repository.query({ limit: 1, cursor: starred.next_cursor }), /invalid_request/);
    const unstarred = await repository.query({ favorite: false, limit: 1 });
    await assert.rejects(repository.query({ favorite: true, limit: 1, cursor: unstarred.next_cursor }), /invalid_request/);
    const all = await repository.query({ favorite: null, limit: 1 });
    assert.equal((await repository.query({ limit: 1, cursor: all.next_cursor })).records.length, 1,
      'omitted and null favorites share the unfiltered cursor scope');
    await assert.rejects(repository.query({ favorite: true, limit: 1, cursor: all.next_cursor }), /invalid_request/);
    await assert.rejects(repository.query({ favorite: 'true' }), /invalid_request/);
  });

  test('concurrent saves and reviews commit once while mastery remains user controlled', async () => {
    const repository = repo('concurrency');
    const saves = await Promise.all(Array.from({ length: 6 }, () => repository.save('concurrent-save', [point])));
    assert.equal(saves.filter((r) => !r.replayed).length, 1);
    const id = saves[0].results[0].id;
    const assisted = await repository.recordReview(id, 'assisted-review', { result: 'correct', assisted: true, answer: 'rinse' });
    assert.equal(assisted.scheduled, false);
    const partial = await repository.recordReview(id, 'partial-review', { result: 'partial', answer: 'wash' });
    assert.equal(partial.rating, 1);
    const reviews = await Promise.all(Array.from({ length: 6 }, () => repository.recordReview(id, 'concurrent-review', { result: 'correct', answer: 'rinse' })));
    assert.equal(reviews.filter((r) => !r.replayed).length, 1);
    assert.equal(new Set(reviews.map((r) => r.event_id)).size, 1);
    assert.equal(reviews[0].memory.rated_reviews, 2);
    assert.equal((await repository.getPoint(id)).record.status, 'new');
    await repository.update(id, { status: 'mastered' });
    await repository.recordReview(id, 'failed-after-mastery', { result: 'incorrect', answer: '?' });
    assert.equal((await repository.getPoint(id)).record.status, 'mastered');
    assert.deepEqual((await repository.review({ include_upcoming: true })).records, []);
    await repository.delete(id);
    assert.equal((await repository.recordReview(id, 'concurrent-review', { result: 'correct', answer: 'rinse' })).deleted, true);
  });

  test('microsecond keyset cursors do not drop Python-origin rows', async () => {
    const repository = repo('cursor');
    const ids = [];
    for (let i = 0; i < 3; i++) ids.push(await save(repository, { title: `item ${i}` }));
    for (const [index, id] of ids.entries()) {
      await pool.query('UPDATE lm_points SET last_seen_at=$3 WHERE tenant_id=$1 AND id=$2',
        [repository.tenantId, id, `2026-11-22T12:00:00.12345${index}+00:00`]);
    }
    const found = [];
    let cursor = null;
    do {
      const page = await repository.query({ limit: 1, cursor });
      found.push(...page.records.map((r) => r.id));
      cursor = page.next_cursor;
    } while (cursor);
    assert.deepEqual(found, [...ids].reverse());
    assert.equal((await repository.getPoint(ids[0])).record.last_seen_at, '2026-11-22T12:00:00.123450+00:00');
    assert.equal(timestamp(new Date('2026-11-22T12:00:00.123Z')), '2026-11-22T12:00:00.123000+00:00');
  });

  test('partial invalid capture is idempotent and cross-tenant composite foreign keys hold', async () => {
    const repository = repo('invalid'); const other = repo('invalid-other');
    const items = [{ ...point, meaning: 'bad\u0000text' }, { kind: 'word' }, point];
    const result = await repository.save('partial-invalid-batch', items);
    assert.deepEqual(result.results.map((r) => r.status), ['failed', 'failed', 'added']);
    assert.equal((await repository.save('partial-invalid-batch', items)).replayed, true);
    const id = result.results[2].id;
    await save(other, { scenes: ['Private'] });
    await assert.rejects(pool.query(`INSERT INTO lm_point_scenes(tenant_id,point_id,scene_key,position)
      VALUES($1,$2,'private',0)`, [other.tenantId, id]), (error) => error.code === '23503');
    assert.deepEqual((await repository.getPoint(id)).record.scenes, point.scenes);
  });
});

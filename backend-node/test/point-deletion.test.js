import assert from 'node:assert/strict';
import test from 'node:test';
import { randomUUID } from 'node:crypto';
import { deletedCaptureResults, scrubImportArchive } from '../src/point-deletion.js';
import { createPool } from '../src/database.js';
import { migrate } from '../src/migration.js';
import { Repository } from '../src/repository.js';

const point = { kind: 'word', language: 'en', title: 'deleted fixture', sense_key: 'fixture', meaning: 'Fixture only.',
  explanation: 'Temporary deletion regression fixture.', examples: [{ text: 'Fixture example one.' }, { text: 'Fixture example two.' }], scenes: ['Shared fixture'] };
const url = process.env.TEST_DATABASE_URL;

test('receipt cleanup keeps unrelated results and anonymous retry protection', () => {
  const retained = { index: 1, id: 2, status: 'added', encounter_count: 3 };
  assert.deepEqual(deletedCaptureResults([{ index: 0, id: 1, encounter_count: 7 }, retained], new Set([1])),
    [{ index: 0, status: 'deleted', deleted: true }, retained]);
});

test('import cleanup removes exact mapped point payloads, evidence, private prompts and scoped receipts only', () => {
  const snapshot = { tables: {
    knowledge: [{ id: 1, title: 'private payload' }, { id: 2, title: 'retained payload' }],
    encounters: [{ id: 11, record_id: 1, context: 'private context' }, { id: 12, record_id: 2 }],
    review_events: [{ id: 21, record_id: 1, answer: 'private answer' }], memory_states: [{ record_id: 1, card: 'private progress' }],
    study_items: [{ session_id: 'private-round', record_id: 1, prompt: 'private prompt' },
      { session_id: 'mixed-round', record_id: 1 }, { session_id: 'mixed-round', record_id: 2 }],
    study_sessions: [{ id: 'private-round' }, { id: 'mixed-round' }], study_answers: [{ session_id: 'private-round' }, { session_id: 'mixed-round' }],
    export_receipts: [{ scope: JSON.stringify({ record_ids: [1] }), data: 'private export' },
      { scope: JSON.stringify({ record_ids: [2] }), data: 'retained export' }],
  } };
  const result = { point_id_map: { 1: 101, 2: 102 }, encounter_id_map: { 11: 111, 12: 112 },
    review_id_map: { 21: 121 }, conflicts: [{ cloud_id: 101 }, { cloud_id: 102 }] };
  const before = structuredClone([snapshot, result]);
  const cleaned = scrubImportArchive(snapshot, result, 101);
  assert.deepEqual([snapshot, result], before);
  assert.doesNotMatch(JSON.stringify(cleaned.snapshot), /private/u);
  assert.deepEqual(cleaned.result.point_id_map, { 2: 102 });
  assert.deepEqual(cleaned.result.encounter_id_map, { 12: 112 });
  assert.deepEqual(cleaned.result.review_id_map, {});
  assert.deepEqual(cleaned.snapshot.tables.study_sessions, [{ id: 'mixed-round' }]);
  assert.equal(scrubImportArchive(snapshot, result, 999), null);
});

test('PostgreSQL deletion clears all point children and payload receipts without crossing tenant or word boundaries',
  { skip: !url, timeout: 20000 }, async t => {
    const schema = `delete_${randomUUID().replaceAll('-', '')}`, admin = createPool(url);
    await admin.query(`CREATE SCHEMA ${schema}`);
    const pool = createPool(url, { options: `-c search_path=${schema}` });
    t.after(async () => { await pool.end(); await admin.query(`DROP SCHEMA ${schema} CASCADE`); await admin.end(); });
    await migrate(pool);
    const principal = { issuer: 'https://delete-fixture.invalid', subject: 'alice' };
    const repo = new Repository(pool, principal), other = new Repository(pool, { ...principal, subject: 'bob' });
    const batch = [point, { ...point, title: 'retained fixture' }];
    const ids = (await repo.save('mixed-capture', batch)).results.map(item => item.id);
    const otherId = (await other.save('mixed-capture', [point])).results[0].id;
    await repo.observe('private-observation', [{ kind: 'word', language: 'en', title: point.title, context: 'private context' }]);
    await repo.recordReview(ids[0], 'private-review', { result: 'incorrect', answer: 'private answer', prompt: 'private prompt' });
    await repo.record_view(ids[0]);
    await repo.update(ids[0], { favorite: true, note: 'private note' });
    const beforeOther = await other.getPoint(otherId), kept = await repo.getPoint(ids[1]);
    assert.equal((await other.delete(ids[0])).status, 'not_found');
    const snapshot = { tables: { knowledge: [{ id: 7, title: 'private archived word' }, { id: 8, title: 'kept archive' }],
      encounters: [{ id: 17, record_id: 7, context: 'private archive context' }] } };
    const archiveResult = { point_id_map: { 7: ids[0], 8: ids[1] }, encounter_id_map: { 17: 170 }, review_id_map: {}, conflicts: [] };
    const sourceId = randomUUID();
    for (const tenant of [repo.tenantId, other.tenantId]) await pool.query(`INSERT INTO lm_desktop_imports
      (tenant_id,source_id,payload_sha,schema_version,snapshot,result) VALUES($1,$2,$3,1,$4::jsonb,$5::jsonb)`,
    [tenant, sourceId, 'a'.repeat(64), JSON.stringify(snapshot), JSON.stringify(archiveResult)]);
    assert.equal((await repo.delete(ids[0])).status, 'deleted');
    assert.equal((await repo.getPoint(ids[0])).status, 'not_found');
    for (const table of ['lm_encounters', 'lm_review_events', 'lm_memory_states', 'lm_point_views', 'lm_point_scenes', 'lm_enrichment_jobs'])
      assert.equal((await pool.query(`SELECT COUNT(*)::integer n FROM ${table} WHERE tenant_id=$1 AND point_id=$2`,
        [repo.tenantId, ids[0]])).rows[0].n, 0, table);
    const capture = (await pool.query('SELECT results FROM lm_save_requests WHERE tenant_id=$1 AND request_id=$2', [repo.tenantId, 'mixed-capture'])).rows[0];
    assert.deepEqual(capture.results[0], { index: 0, status: 'deleted', deleted: true });
    assert.equal(capture.results[1].id, ids[1]);
    const review = (await pool.query('SELECT result FROM lm_review_requests WHERE tenant_id=$1', [repo.tenantId])).rows[0];
    assert.deepEqual(review.result, { status: 'deleted', deleted: true });
    const ownArchive = (await pool.query('SELECT snapshot,result,payload_sha FROM lm_desktop_imports WHERE tenant_id=$1', [repo.tenantId])).rows[0];
    assert.doesNotMatch(JSON.stringify(ownArchive.snapshot), /private/u);
    assert.deepEqual(ownArchive.result.point_id_map, { 8: ids[1] });
    assert.equal(ownArchive.payload_sha, 'a'.repeat(64));
    assert.deepEqual((await pool.query('SELECT snapshot FROM lm_desktop_imports WHERE tenant_id=$1', [other.tenantId])).rows[0].snapshot, snapshot);
    assert.deepEqual(await repo.getPoint(ids[1]), kept);
    assert.deepEqual(await other.getPoint(otherId), beforeOther);
    assert.equal((await repo.save('mixed-capture', batch)).results[0].deleted, true);
    assert.equal((await repo.query()).records.length, 1);
    // Simulate an old release that deleted only the primary row.
    await pool.query('DELETE FROM lm_points WHERE tenant_id=$1 AND id=$2', [repo.tenantId, ids[1]]);
    assert.equal((await repo.delete(ids[1])).status, 'not_found');
    const finalReceipt = (await pool.query('SELECT results FROM lm_save_requests WHERE tenant_id=$1 AND request_id=$2', [repo.tenantId, 'mixed-capture'])).rows[0];
    assert.deepEqual(finalReceipt.results[1], { index: 1, status: 'deleted', deleted: true });
    const finalArchive = (await pool.query('SELECT result FROM lm_desktop_imports WHERE tenant_id=$1', [repo.tenantId])).rows[0];
    assert.deepEqual(finalArchive.result.point_id_map, {});
    assert.equal((await repo.save('mixed-capture', batch)).results.every(item => item.deleted), true);
    assert.equal((await repo.query()).records.length, 0);
  });

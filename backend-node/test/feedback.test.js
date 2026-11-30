import assert from 'node:assert/strict';
import test from 'node:test';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { feedbackContact, readFeedbackContact } from '../src/feedback.js';
import { createPool, checkSchema, NODE_SCHEMA_REVISION } from '../src/database.js';
import { migrate } from '../src/migration.js';
import { Repository } from '../src/repository.js';

test('feedback links contain one bounded validated recipient and a fixed encoded subject', () => {
  for (const email of ['owner@example.test', 'Owner+feedback@example.test', 'a_b.c-d@sub.example.test',
    `${'a'.repeat(64)}@example.test`])
    assert.deepEqual(feedbackContact(email), { status: 'ready', href: `mailto:${encodeURIComponent(email)}?subject=Sayrove%20feedback` });
  for (const email of [undefined, null, '', 1, {}, ' owner@example.test', 'owner@example.test ',
    'owner@example.test\r\nBcc:other@example.test', 'owner@example.test\n', 'owner\0@example.test',
    'mailto:owner@example.test', 'Owner <owner@example.test>', 'owner@example.test,other@example.test',
    'owner@example.test;other@example.test', 'owner@example.test?subject=changed', 'owner@example.test#fragment',
    'owner@example.test&bcc=other@example.test', 'owner%0d%0a@example.test', 'owner+tag?bcc=other@example.test',
    'owner@@example.test', 'owner@example..test', '.owner@example.test', 'owner.@example.test',
    'ow..ner@example.test', 'owner@-example.test', 'owner@example-.test', 'owner@localhost',
    '用户@example.test', 'owner@例子.test', 'owner@example.t', `${'a'.repeat(65)}@example.test`,
    `a@${'b'.repeat(64)}.test`, `a@${['b'.repeat(63), 'c'.repeat(63), 'd'.repeat(63), 'e'.repeat(63), 'test'].join('.')}`])
    assert.deepEqual(feedbackContact(email), { status: 'unavailable' });
});

test('contact reads return only the validated public link and never database metadata or a guessed default', async () => {
  let calls = 0;
  for (const rows of [[], [{ email: null, secret_metadata: 'not public' }], [{ email: 'bad?recipient@example.test' }]])
    assert.deepEqual(await readFeedbackContact({ async query(sql) {
      calls++; assert.equal(sql, "SELECT email FROM lm_feedback_contacts WHERE key='feedback'"); return { rows };
    } }), { status: 'unavailable' });
  assert.equal(calls, 3);
});

const url = process.env.TEST_DATABASE_URL;
async function fixture(t, { legacy = false } = {}) {
  const schema = `feedback_${randomUUID().replaceAll('-', '')}`, admin = createPool(url);
  await admin.query(`CREATE SCHEMA ${schema}`);
  const pool = createPool(url, { options: `-c search_path=${schema}` });
  t.after(async () => { await pool.end(); await admin.query(`DROP SCHEMA ${schema} CASCADE`); await admin.end(); });
  if (legacy) for (const name of ['0001_remote_storage', '0002_desktop_imports', '0003_lightweight_capture',
    '0004_activity_events', '0005_point_favorite', '0006_point_views', '0007_quiz', '0008_quiz_attempts',
    '0009_quiz_lifecycle', '0010_quiz_review'])
    await pool.query(await readFile(new URL(`../migrations/${name}.sql`, import.meta.url), 'utf8'));
  else await migrate(pool);
  const repo = new Repository(pool, { issuer: 'https://feedback.example/', subject: 'alice' });
  const other = new Repository(pool, { issuer: 'https://feedback.example/', subject: 'bob' });
  return { repo, other, pool };
}
const dbtest = (name, run) => test(name, { skip: !url, timeout: 20000 }, run);

dbtest('feedback config starts unset, is global rather than per-user, and reads create no tenants or learning state', async t => {
  const f = await fixture(t);
  const initial = (await f.pool.query('SELECT key,email,updated_at FROM lm_feedback_contacts')).rows;
  assert.equal(initial.length, 1); assert.equal(initial[0].key, 'feedback'); assert.equal(initial[0].email, null);
  assert.deepEqual(await f.repo.feedback_contact(), { status: 'unavailable' });
  await f.pool.query("UPDATE lm_feedback_contacts SET email='owner+feedback@example.test' WHERE key='feedback'");
  const expected = { status: 'ready', href: 'mailto:owner%2Bfeedback%40example.test?subject=Sayrove%20feedback' };
  assert.deepEqual(await f.repo.feedback_contact(), expected); assert.deepEqual(await f.other.feedback_contact(), expected);
  for (const table of ['lm_tenants', 'lm_points', 'lm_encounters', 'lm_review_events', 'lm_quiz_attempts'])
    assert.equal((await f.pool.query(`SELECT COUNT(*)::integer n FROM ${table}`)).rows[0].n, 0);
  await f.pool.query("UPDATE lm_feedback_contacts SET email=$1 WHERE key='feedback'", ['owner@example.test\r\nbcc:other@example.test']);
  assert.deepEqual(await f.repo.feedback_contact(), { status: 'unavailable' });
  await f.pool.query('DELETE FROM lm_feedback_contacts');
  assert.deepEqual(await f.repo.feedback_contact(), { status: 'unavailable' });
});

dbtest('0010 upgrade adds only nullable application contact config and is safe under concurrent migrators', async t => {
  const f = await fixture(t, { legacy: true });
  const before = (await f.pool.query('SELECT * FROM lm_tenants')).rows;
  const migrated = await Promise.all([migrate(f.pool), migrate(f.pool)]);
  assert.deepEqual(migrated.map(item => item.status).sort(), ['current', 'migrated']);
  assert.ok(migrated.every(item => item.node_revision === NODE_SCHEMA_REVISION)); assert.equal(await checkSchema(f.pool), true);
  assert.deepEqual((await f.pool.query('SELECT * FROM lm_tenants')).rows, before);
  assert.deepEqual((await f.pool.query('SELECT key,email FROM lm_feedback_contacts')).rows, [{ key: 'feedback', email: null }]);
  assert.deepEqual(await f.repo.feedback_contact(), { status: 'unavailable' });
  await f.pool.query('ALTER TABLE lm_feedback_contacts RENAME COLUMN email TO missing_email'); assert.equal(await checkSchema(f.pool), false);
  await f.pool.query('ALTER TABLE lm_feedback_contacts RENAME COLUMN missing_email TO email'); assert.equal(await checkSchema(f.pool), true);
  await f.pool.query('ALTER TABLE lm_feedback_contacts RENAME TO missing_feedback_contacts'); assert.equal(await checkSchema(f.pool), false);
});

dbtest('0010 migration rejects orphan contact tables without stamping or modifying existing configuration', async t => {
  const f = await fixture(t, { legacy: true });
  await f.pool.query('CREATE TABLE lm_feedback_contacts(marker TEXT)');
  await f.pool.query("INSERT INTO lm_feedback_contacts VALUES('existing orphan row')");
  await assert.rejects(migrate(f.pool), /Unversioned feedback contact table/);
  assert.equal((await f.pool.query('SELECT revision FROM lm_node_migrations')).rows[0].revision, '0010_quiz_review');
  assert.deepEqual((await f.pool.query('SELECT * FROM lm_feedback_contacts')).rows, [{ marker: 'existing orphan row' }]);
});

dbtest('unversioned contact configuration is never adopted or overwritten as a fresh database', async t => {
  const schema = `feedback_orphan_${randomUUID().replaceAll('-', '')}`, admin = createPool(url);
  await admin.query(`CREATE SCHEMA ${schema}`);
  const pool = createPool(url, { options: `-c search_path=${schema}` });
  t.after(async () => { await pool.end(); await admin.query(`DROP SCHEMA ${schema} CASCADE`); await admin.end(); });
  await pool.query('CREATE TABLE lm_feedback_contacts(marker TEXT)');
  await assert.rejects(migrate(pool), /Unversioned database contains language memory tables/);
  assert.equal((await pool.query("SELECT to_regclass('alembic_version') AS name")).rows[0].name, null);
});

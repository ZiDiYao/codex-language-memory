import assert from 'node:assert/strict';
import test from 'node:test';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { createPool, checkSchema } from '../src/database.js';
import { migrate } from '../src/migration.js';
import { Repository } from '../src/repository.js';
import { quizSource } from '../src/quiz.js';
import { fingerprint } from '../src/parity.js';
import { parse } from '../src/schemas.js';

const url = process.env.TEST_DATABASE_URL;
const word = title => ({ kind: 'word', language: 'en', title, sense_key: 'fixture', meaning: 'A useful item for an isolated test.',
  explanation: 'A saved word for testing the round lifecycle.', examples: [{ text: `Use ${title}.` }, { text: `Remember ${title}.` }] });
const options = count => ({ scope: {}, mode: 'meaning', count, request_id: randomUUID() });
async function fixture(t, { legacy = false } = {}) {
  const schema = `quiz_lifecycle_${randomUUID().replaceAll('-', '')}`, admin = createPool(url);
  await admin.query(`CREATE SCHEMA ${schema}`);
  const pool = createPool(url, { options: `-c search_path=${schema}` });
  t.after(async () => { await pool.end(); await admin.query(`DROP SCHEMA ${schema} CASCADE`); await admin.end(); });
  if (legacy) for (const name of ['0001_remote_storage','0002_desktop_imports','0003_lightweight_capture','0004_activity_events',
    '0005_point_favorite','0006_point_views','0007_quiz','0008_quiz_attempts'])
    await pool.query(await readFile(new URL(`../migrations/${name}.sql`, import.meta.url), 'utf8'));
  else await migrate(pool);
  const repo = new Repository(pool, { issuer: 'https://lifecycle.example/', subject: 'alice' });
  const other = new Repository(pool, { issuer: 'https://lifecycle.example/', subject: 'bob' });
  const save = async title => (await repo.save(randomUUID(), [word(title)])).results[0].id;
  const state = async id => (await pool.query('SELECT state,completed_at,completed_question_count FROM lm_quiz_sessions WHERE id=$1', [id])).rows[0];
  return { pool, repo, other, save, state };
}
const dbtest = (name, run) => test(name, { skip: !url, timeout: 20000 }, run);

test('abandon accepts only a strict empty payload', () => {
  assert.deepEqual(parse('quizAbandon', {}), {});
  for (const input of [{ request_id: randomUUID() }, { tenant_id: 'other' }, { answer: 'word' }, { question_id: randomUUID() }])
    assert.throws(() => parse('quizAbandon', input), /invalid_request/);
});

dbtest('last actual answer proves completion before Results and keeps its fact after close, edits and word deletion', async t => {
  const { repo, other, pool, save, state } = await fixture(t), pointId = await save('celery');
  const round = (await repo.quiz_start(options(10))).session;
  assert.equal((await state(round.id)).completed_at, null);
  const feedback = (await repo.quiz_answer(round.id, { question_id: round.question.id, request_id: randomUUID(), answer_kind: 'unknown' })).session;
  assert.equal(feedback.phase, 'feedback'); assert.equal(feedback.status, 'active');
  const completed = await state(round.id);
  assert.ok(completed.completed_at); assert.equal(completed.completed_question_count, 1);
  assert.equal((await other.quiz_abandon(round.id)).status, 'not_found');
  assert.deepEqual(await repo.quiz_abandon(round.id), { status: 'complete', session_id: round.id });
  assert.deepEqual(await repo.quiz_abandon(round.id), { status: 'complete', session_id: round.id });
  await repo.update(pointId, { title: 'renamed-word' }); await repo.delete(pointId);
  assert.equal((await state(round.id)).completed_at, completed.completed_at);
  assert.equal((await state(round.id)).completed_question_count, 1);
  assert.equal((await pool.query('SELECT COUNT(*)::integer n FROM lm_quiz_attempts')).rows[0].n, 0);
});

dbtest('abandon retains partial real responses and an unsent close is enforced by the next new round', async t => {
  const { repo, pool, save, state } = await fixture(t); await save('celery'); await save('carrot');
  const first = (await repo.quiz_start(options(2))).session;
  await repo.quiz_answer(first.id, { question_id: first.question.id, request_id: randomUUID(), answer: 'actual typo' });
  assert.equal((await state(first.id)).completed_at, null);
  assert.deepEqual(await repo.quiz_abandon(first.id), { status: 'abandoned', session_id: first.id });
  assert.deepEqual(await repo.quiz_abandon(first.id), { status: 'abandoned', session_id: first.id });
  const savedAttempt = (await pool.query('SELECT * FROM lm_quiz_attempts')).rows[0];
  assert.equal((await repo.quiz_read(first.id)).session.status, 'abandoned');
  const activeOptions = options(2), next = (await repo.quiz_start(activeOptions)).session;
  const replacement = (await repo.quiz_start(options(2))).session;
  assert.equal((await state(next.id)).state, 'abandoned'); assert.equal((await state(replacement.id)).state, 'active');
  assert.equal((await repo.quiz_start(activeOptions)).session.status, 'abandoned', 'an old retry cannot revive an abandoned round');
  assert.deepEqual((await pool.query('SELECT * FROM lm_quiz_attempts')).rows[0], savedAttempt);
  assert.equal('resume_session' in await repo.quiz_preview({}), false);
});

dbtest('skip-only, deleted, empty, preparing and abandoned rounds never become completed quizzes by reading them', async t => {
  const { repo, pool, save, state } = await fixture(t), id = await save('celery');
  const deleted = (await repo.quiz_start(options(1))).session;
  await repo.delete(id);
  assert.equal((await repo.quiz_read(deleted.id)).session.status, 'complete');
  assert.equal((await state(deleted.id)).completed_at, null);
  const empty = (await repo.quiz_start(options(1))).session;
  assert.equal(empty.status, 'empty'); assert.equal((await state(empty.id)).completed_at, null);
  const observed = await repo.observe(randomUUID(), [{ kind: 'word', language: 'en', title: 'unprepared' }]);
  const preparing = (await repo.quiz_start(options(1))).session;
  assert.equal(preparing.status, 'preparing'); await repo.quiz_abandon(preparing.id);
  assert.equal((await state(preparing.id)).completed_at, null);
  await repo.delete(observed.results[0].id);
  const changedId = await save('changed');
  const changed = (await repo.quiz_start(options(1))).session;
  await repo.update(changedId, { title: 'new-source' });
  assert.equal((await repo.quiz_read(changed.id)).session.status, 'complete');
  assert.equal((await state(changed.id)).completed_at, null);
  assert.equal((await pool.query('SELECT COUNT(*)::integer n FROM lm_quiz_sessions WHERE completed_at IS NOT NULL')).rows[0].n, 0);
});

dbtest('invalid future questions may be excluded only when a real last available response establishes completion', async t => {
  const { repo, pool, save, state } = await fixture(t); await save('one'); await save('two');
  const round = (await repo.quiz_start(options(2))).session;
  const future = (await pool.query('SELECT point_id FROM lm_quiz_questions WHERE session_id=$1 AND id<>$2', [round.id, round.question.id])).rows[0];
  await repo.update(future.point_id, { title: 'different source' });
  assert.equal((await state(round.id)).completed_at, null);
  await repo.quiz_answer(round.id, { question_id: round.question.id, request_id: randomUUID(), answer_kind: 'unknown' });
  assert.ok((await state(round.id)).completed_at); assert.equal((await state(round.id)).completed_question_count, 1);
});

async function legacyRound(f, { requested, actual = requested, answered = actual, state = 'complete', skipped = false }) {
  const id = randomUUID(), points = [];
  await f.repo.settings();
  await f.pool.query(`INSERT INTO lm_quiz_sessions(id,tenant_id,request_id,fingerprint,options,state)
    VALUES($1,$2,$3,$4,$5::jsonb,$6)`, [id, f.repo.tenantId, randomUUID(), 'a'.repeat(64), JSON.stringify(options(requested)), state]);
  for (let ordinal = 0; ordinal < actual; ordinal++) {
    const pointId = await f.save('legacy-' + randomUUID()), qid = randomUUID(), requestId = randomUUID(), response = 'old actual response';
    const source = quizSource(await f.repo.point(f.pool, pointId)), attempted = ordinal < answered;
    await f.pool.query(`INSERT INTO lm_quiz_questions(id,tenant_id,session_id,point_id,ordinal,source,mode,modes,prompt,expected_answer,
      answer_value,answer_correct,answer_kind,answer_request_id,answer_fingerprint,answered_at,advanced,skipped)
      VALUES($1,$2,$3,$4,$5,$6::jsonb,'meaning','["meaning"]','{"meaning":"An old clue"}',$7,$8,$9,$10,$11,$12,$13,$14,$15)`,
    [qid, f.repo.tenantId, id, pointId, ordinal, JSON.stringify(source), source.title, attempted ? response : null, attempted ? false : null,
      attempted ? 'typed' : null, attempted ? requestId : null, attempted ? fingerprint([qid, response]) : null,
      attempted ? `2026-11-29T00:00:0${ordinal}Z` : null, attempted, skipped]);
    if (attempted) await f.pool.query(`INSERT INTO lm_quiz_attempts(tenant_id,point_id,session_id,question_id,request_id,fingerprint,
      answer_kind,answer,outcome,source,attempted_at) VALUES($1,$2,$3,$4,$5,$6,'typed',$7,'incorrect',$8::jsonb,$9)`,
    [f.repo.tenantId, pointId, id, qid, requestId, fingerprint([qid, response]), response, JSON.stringify(source), `2026-11-29T00:00:0${ordinal}Z`]);
    points.push(pointId);
  }
  return { id, points };
}

dbtest('0008 upgrade backfills only full provable old completions and cannot mistake a surviving answered prefix for a finished round', async t => {
  const f = await fixture(t, { legacy: true });
  const proven = await legacyRound(f, { requested: 2 });
  const prefix = await legacyRound(f, { requested: 3, answered: 2 }); await f.repo.delete(prefix.points[2]);
  const underfilled = await legacyRound(f, { requested: 10, actual: 1 });
  const skipped = await legacyRound(f, { requested: 2, answered: 0, skipped: true });
  const active = await legacyRound(f, { requested: 2, state: 'active' });
  const empty = await legacyRound(f, { requested: 1, actual: 0 });
  const before = (await f.pool.query('SELECT * FROM lm_quiz_attempts ORDER BY id')).rows;
  const migrations = await Promise.all([migrate(f.pool), migrate(f.pool)]);
  assert.deepEqual(migrations.map(reply => reply.status).sort(), ['current', 'migrated']);
  assert.equal(await checkSchema(f.pool), true);
  assert.ok((await f.state(proven.id)).completed_at); assert.equal((await f.state(proven.id)).completed_question_count, 2);
  for (const item of [prefix, underfilled, skipped, active, empty]) assert.equal((await f.state(item.id)).completed_at, null);
  assert.deepEqual((await f.pool.query('SELECT * FROM lm_quiz_attempts ORDER BY id')).rows, before);
  const stamp = (await f.state(proven.id)).completed_at;
  for (const pointId of proven.points) await f.repo.delete(pointId);
  assert.equal((await f.state(proven.id)).completed_at, stamp);
  await f.pool.query('ALTER TABLE lm_quiz_sessions RENAME COLUMN completed_at TO missing_completed_at');
  assert.equal(await checkSchema(f.pool), false);
});

import assert from 'node:assert/strict';
import test from 'node:test';
import { randomUUID } from 'node:crypto';
import { createPool } from '../src/database.js';
import { migrate } from '../src/migration.js';
import { Repository } from '../src/repository.js';
import { readActivity, recordActivityEvents } from '../src/activity.js';

const url = process.env.TEST_DATABASE_URL;
const dbtest = (name, run) => test(name, { skip: !url, timeout: 20000 }, run);
const word = title => ({ kind: 'word', language: 'en', title, sense_key: 'fixture', meaning: 'A useful isolated learning word.',
  explanation: 'A word for a disposable Profile test.', examples: [{ text: `Use ${title}.` }, { text: `Remember ${title}.` }] });
async function fixture(t) {
  const schema = `profile_summary_${randomUUID().replaceAll('-', '')}`, admin = createPool(url);
  await admin.query(`CREATE SCHEMA ${schema}`);
  const pool = createPool(url, { options: `-c search_path=${schema}` }); await migrate(pool);
  t.after(async () => { await pool.end(); await admin.query(`DROP SCHEMA ${schema} CASCADE`); await admin.end(); });
  const repo = name => new Repository(pool, { issuer: 'https://profile-summary.example/', subject: name });
  return { pool, repo };
}
const read = (repo, timezone, now, year) => repo.transaction(false, client => readActivity(client, repo.tenantId,
  { timezone, ...(year === undefined ? {} : { year }) }, new Date(now)));
const activity = (repo, instant, kind = 'button') => repo.transaction(true, client => recordActivityEvents(client, repo.tenantId,
  [{ event_id: randomUUID(), kind, occurred_at: instant }], new Date(instant)));

 dbtest('empty Profile summary is truthful zero and raw reads or Quiz setup do not establish a learning day', async t => {
  const { repo } = await fixture(t), empty = repo('empty');
  const result = await read(empty, 'America/Toronto', '2026-11-30T17:00:00Z', 2024);
  assert.deepEqual(result.summary, { total_records: 0, current_streak: 0, active_learning_days: 0, completed_quizzes: 0 });
  assert.equal(result.totals.quiz_count, 0); assert.equal(result.totals.learning_count, 0);
  const round = await empty.quiz_start({ mode: 'meaning', count: 10, scope: {}, request_id: randomUUID() });
  assert.equal(round.session.status, 'empty');
  assert.deepEqual((await read(empty, 'America/Toronto', '2026-11-30T17:00:00Z')).summary, result.summary);
});

dbtest('lifetime totals include all owned library kinds and variants regardless of bookmark or selected heatmap year', async t => {
  const { repo, pool } = await fixture(t), alice = repo('alice'), bob = repo('bob');
  const items = [word('one'), word('two'), { ...word('one'), language: 'en-ca' },
    { ...word('a grammar point'), kind: 'grammar' }, { ...word('an expression'), kind: 'expression' }];
  const ids = (await alice.save(randomUUID(), items)).results.map(result => result.id);
  await alice.update(ids[0], { favorite: true });
  await bob.save(randomUUID(), [word('someone-else')]);
  await pool.query('UPDATE lm_encounters SET occurred_at=$2 WHERE tenant_id=$1', [alice.tenantId, '2020-01-01T12:00:00Z']);
  const past = await read(alice, 'UTC', '2026-11-30T17:00:00Z', 2024);
  const current = await read(alice, 'UTC', '2026-11-30T17:00:00Z', 2026);
  assert.equal(past.summary.total_records, 5); assert.deepEqual(past.summary, current.summary);
  assert.equal(past.summary.active_learning_days, 1); assert.equal(past.summary.current_streak, 0);
  assert.equal(past.totals.learning_count, 0); assert.equal(current.totals.learning_count, 0);
  assert.equal((await read(bob, 'UTC', '2026-11-30T17:00:00Z')).summary.total_records, 1);
});

dbtest('Toronto streak uses local calendar days across the repeated DST hour and ignores later-today future evidence', async t => {
  const { repo } = await fixture(t), alice = repo('fall-dst'), bob = repo('other');
  for (const instant of ['2026-10-31T16:00:00Z', '2026-11-01T05:30:00Z', '2026-11-01T06:30:00Z', '2026-11-02T06:00:00Z'])
    await activity(alice, instant);
  await activity(bob, '2026-11-02T05:10:00Z');
  const early = await read(alice, 'America/Toronto', '2026-11-02T05:30:00Z');
  assert.equal(early.today, '2026-11-02'); assert.equal(early.summary.current_streak, 2);
  assert.equal(early.summary.active_learning_days, 2);
  assert.equal(early.days.find(day => day.date === '2026-11-02').interaction_count, 0);
  const later = await read(alice, 'America/Toronto', '2026-11-02T07:00:00Z');
  assert.equal(later.summary.current_streak, 3); assert.equal(later.summary.active_learning_days, 3);
  assert.equal((await read(alice, 'America/Toronto', '2026-11-04T17:00:00Z')).summary.current_streak, 0);
});

dbtest('spring DST and New Year streaks stay consecutive without 24-hour arithmetic or selected-year truncation', async t => {
  const { repo } = await fixture(t), spring = repo('spring'), year = repo('year');
  for (const instant of ['2026-03-07T17:00:00Z', '2026-03-08T06:30:00Z', '2026-03-08T07:30:00Z']) await activity(spring, instant, 'pronunciation');
  const yesterdayAnchor = await read(spring, 'America/Toronto', '2026-03-09T04:30:00Z', 2024);
  assert.equal(yesterdayAnchor.summary.current_streak, 2); assert.equal(yesterdayAnchor.summary.active_learning_days, 2);
  await activity(spring, '2026-03-09T04:05:00Z');
  assert.equal((await read(spring, 'America/Toronto', '2026-03-09T04:30:00Z')).summary.current_streak, 3);
  for (const instant of ['2026-12-30T17:00:00Z', '2026-12-31T18:00:00Z', '2027-01-01T05:10:00Z']) await activity(year, instant);
  const previousDisplayYear = await read(year, 'America/Toronto', '2027-01-01T05:15:00Z', 2025);
  assert.equal(previousDisplayYear.summary.current_streak, 3); assert.equal(previousDisplayYear.totals.active_days, 0);
  assert.equal((await read(year, 'UTC', '2027-01-01T05:15:00Z')).summary.current_streak, 3);
});

dbtest('actual Quiz responses contribute separate heatmap activity and streaks, while completion survives later source deletion', async t => {
  const { repo, pool } = await fixture(t), alice = repo('quiz-only'), bob = repo('quiz-other');
  const ids = (await alice.save(randomUUID(), [word('celery'), word('carrot')])).results.map(result => result.id);
  await pool.query('UPDATE lm_encounters SET occurred_at=$2 WHERE tenant_id=$1', [alice.tenantId, '2020-01-01T12:00:00Z']);
  const scope = { scope: {}, mode: 'meaning', count: 2 };
  const opened = (await alice.quiz_start({ ...scope, request_id: randomUUID() })).session;
  const before = await read(alice, 'America/Toronto', '2026-11-30T17:00:00Z');
  assert.equal(before.summary.current_streak, 0); assert.equal(before.totals.quiz_count, 0);
  await alice.quiz_answer(opened.id, { question_id: opened.question.id, request_id: randomUUID(), answer_kind: 'unknown' });
  await pool.query('UPDATE lm_quiz_attempts SET attempted_at=$2 WHERE session_id=$1', [opened.id, '2026-11-29T15:00:00Z']);
  await alice.quiz_abandon(opened.id);
  const round = (await alice.quiz_start({ ...scope, request_id: randomUUID() })).session;
  await alice.quiz_answer(round.id, { question_id: round.question.id, request_id: randomUUID(), answer: 'actual wrong response' });
  await pool.query('UPDATE lm_quiz_attempts SET attempted_at=$2 WHERE question_id=$1', [round.question.id, '2026-11-30T15:00:00Z']);
  const second = (await alice.quiz_next(round.id, { question_id: round.question.id, request_id: randomUUID() })).session;
  await alice.quiz_answer(round.id, { question_id: second.question.id, request_id: randomUUID(), answer_kind: 'unknown' });
  await pool.query('UPDATE lm_quiz_attempts SET attempted_at=$2 WHERE question_id=$1', [second.question.id, '2026-11-30T16:00:00Z']);
  await pool.query('UPDATE lm_quiz_sessions SET completed_at=$2 WHERE id=$1', [round.id, '2026-11-30T16:00:00Z']);
  const data = await read(alice, 'America/Toronto', '2026-11-30T17:00:00Z', 2026);
  assert.equal(data.summary.current_streak, 2); assert.equal(data.summary.active_learning_days, 3);
  assert.equal(data.summary.completed_quizzes, 1); assert.equal(data.summary.total_records, 2);
  assert.equal(data.totals.learning_count, 0); assert.equal(data.totals.quiz_count, 3);
  const quizDay = data.days.find(day => day.date === '2026-11-30');
  assert.equal(quizDay.learning_count, 0); assert.equal(quizDay.quiz_count, 2); assert.equal(quizDay.score, 28);
  const oldYear = await read(alice, 'America/Toronto', '2026-11-30T17:00:00Z', 2024);
  assert.deepEqual(oldYear.summary, data.summary); assert.equal(oldYear.totals.quiz_count, 0);
  assert.equal((await pool.query('SELECT COUNT(*)::integer n FROM lm_encounters WHERE tenant_id=$1', [alice.tenantId])).rows[0].n, 2);
  assert.equal((await pool.query('SELECT COUNT(*)::integer n FROM lm_review_events')).rows[0].n, 0);
  assert.deepEqual((await read(bob, 'America/Toronto', '2026-11-30T17:00:00Z')).summary,
    { total_records: 0, current_streak: 0, active_learning_days: 0, completed_quizzes: 0 });
  for (const id of ids) await alice.delete(id);
  const afterDeletion = await read(alice, 'America/Toronto', '2026-11-30T17:00:00Z');
  assert.deepEqual(afterDeletion.summary, { total_records: 0, current_streak: 1, active_learning_days: 1, completed_quizzes: 1 });
  assert.equal(afterDeletion.totals.learning_count, 0); assert.equal(afterDeletion.totals.quiz_count, 0);
  assert.deepEqual((await read(alice, 'America/Toronto', '2026-11-30T15:30:00Z')).summary,
    { total_records: 0, current_streak: 0, active_learning_days: 0, completed_quizzes: 0 }, 'a future completion later today is not evidence yet');
});

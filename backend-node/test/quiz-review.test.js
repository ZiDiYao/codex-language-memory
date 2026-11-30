import assert from 'node:assert/strict';
import test from 'node:test';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { createPool, checkSchema } from '../src/database.js';
import { migrate } from '../src/migration.js';
import { Repository } from '../src/repository.js';
import { parse } from '../src/schemas.js';
import { prepareClue, prepareQuizBatch, quizSource } from '../src/quiz.js';
import { claimEnrichment, completeEnrichment } from '../src/enrichment.js';
import { fingerprint } from '../src/parity.js';

const url = process.env.TEST_DATABASE_URL;
const content = (kind, title) => ({ kind, language: 'en', title, sense_key: 'fixture',
  meaning: 'To postpone a decision until a later time.', explanation: 'Used when delaying a planned action.',
  scenes: [`Study ${title}`], examples: [{ text: `We can ${title} until tomorrow.`, translation: '明天再处理。' },
    { text: `Please ${title} for now.` }, { text: `They might ${title} again.` }] });
const options = (scope = {}) => ({ scope, mode: 'meaning', count: 10, request_id: randomUUID() });
async function fixture(t, { legacy = false } = {}) {
  const schema = `quiz_review_${randomUUID().replaceAll('-', '')}`, admin = createPool(url);
  await admin.query(`CREATE SCHEMA ${schema}`);
  const pool = createPool(url, { options: `-c search_path=${schema}` });
  t.after(async () => { await pool.end(); await admin.query(`DROP SCHEMA ${schema} CASCADE`); await admin.end(); });
  if (legacy) for (const name of ['0001_remote_storage', '0002_desktop_imports', '0003_lightweight_capture',
    '0004_activity_events', '0005_point_favorite', '0006_point_views', '0007_quiz', '0008_quiz_attempts', '0009_quiz_lifecycle'])
    await pool.query(await readFile(new URL(`../migrations/${name}.sql`, import.meta.url), 'utf8'));
  else await migrate(pool);
  const repo = new Repository(pool, { issuer: 'https://quiz-review.example/', subject: 'alice' });
  const other = new Repository(pool, { issuer: 'https://quiz-review.example/', subject: 'bob' });
  const save = async (kind, title) => (await repo.save(randomUUID(), [content(kind, title)])).results[0].id;
  const round = async title => (await repo.quiz_start(options({ scene: `Study ${title}` }))).session;
  const answer = async (title, input) => {
    const session = await round(title), request = { question_id: session.question.id, request_id: randomUUID(), ...input };
    return { session, request, response: await repo.quiz_answer(session.id, request) };
  };
  const pending = async () => (await pool.query('SELECT * FROM lm_quiz_review_items ORDER BY point_id')).rows;
  return { repo, other, pool, save, round, answer, pending };
}
const dbtest = (name, run) => test(name, { skip: !url, timeout: 20000 }, run);

test('review and kind scopes are strict without changing omitted legacy options or fingerprints', () => {
  const original = parse('quizStart', options());
  assert.equal('review' in original.scope, false); assert.equal('kinds' in original.scope, false);
  assert.deepEqual(parse('quizPreview', { scope: { review: 'missed', kinds: ['expression', 'word'] } }).scope.kinds,
    ['expression', 'word']);
  for (const scope of [{ review: null }, { review: 'all' }, { review: 'incorrect' }, { kinds: null }, { kinds: [] },
    { kinds: ['word', 'word'] }, { kinds: ['grammar'] }, { kinds: ['word', 'expression', 'word'] }])
    assert.throws(() => parse('quizPreview', { scope }), /invalid_request/);
  assert.equal(prepareClue(content('expression', 'put it off')), content('expression', 'put it off').meaning);
  assert.equal(prepareClue({ ...content('expression', 'put it off'), meaning: 'Put it off means delaying a decision.' }),
    '____ means delaying a decision.');
});

dbtest('both words and expressions enter missed review; later correct removes only membership and retries never re-add older mistakes', async t => {
  const f = await fixture(t), word = await f.save('word', 'postpone'), expression = await f.save('expression', 'put it off');
  const before = (await f.pool.query('SELECT * FROM lm_points ORDER BY id')).rows, versions = await f.repo.versions();
  const wrong = await f.answer('postpone', { answer: 'postpon' });
  const unknown = await f.answer('put it off', { answer_kind: 'unknown' });
  assert.equal(wrong.response.newly_accepted, true); assert.equal(unknown.response.newly_accepted, true);
  assert.deepEqual((await f.pending()).map(row => [row.point_id, row.outcome]), [[word, 'incorrect'], [expression, 'unknown']]);
  assert.equal((await f.repo.quiz_preview({ scope: { review: 'missed' } })).eligible_count, 2);
  assert.equal((await f.repo.quiz_preview({ scope: { review: 'missed', kinds: ['expression'] } })).eligible_count, 1);
  const corrected = await f.answer('postpone', { answer: 'POSTPONE' });
  assert.equal(corrected.response.newly_accepted, true);
  assert.deepEqual((await f.pending()).map(row => row.point_id), [expression]);
  assert.equal((await f.repo.quiz_answer(wrong.session.id, wrong.request)).newly_accepted, false);
  assert.equal((await f.repo.quiz_answer(corrected.session.id, corrected.request)).newly_accepted, false);
  assert.deepEqual((await f.pending()).map(row => row.point_id), [expression]);
  const missedAgain = await f.answer('postpone', { answer_kind: 'unknown' });
  const snapshot = await f.pending();
  const retries = await Promise.all(Array.from({ length: 4 }, () => f.repo.quiz_answer(missedAgain.session.id, missedAgain.request)));
  assert.ok(retries.every(result => result.newly_accepted === false));
  await f.repo.quiz_preview({ scope: { review: 'missed' } }); await f.repo.quiz_read(missedAgain.session.id);
  assert.deepEqual(await f.pending(), snapshot);
  assert.deepEqual((await f.pool.query('SELECT * FROM lm_points ORDER BY id')).rows, before);
  assert.deepEqual(await f.repo.versions(), versions);
  assert.deepEqual((await f.pool.query('SELECT outcome FROM lm_quiz_attempts ORDER BY id')).rows.map(row => row.outcome),
    ['incorrect', 'unknown', 'correct', 'unknown']);
  assert.equal((await f.pool.query('SELECT COUNT(*)::integer n FROM lm_encounters')).rows[0].n, 2);
  for (const table of ['lm_review_events', 'lm_memory_states']) assert.equal((await f.pool.query(`SELECT COUNT(*)::integer n FROM ${table}`)).rows[0].n, 0);
});

dbtest('expressions prepare on save, background repair and enrichment, obey combined scope, and retain exact bound audio', async t => {
  const f = await fixture(t), expression = await f.save('expression', 'put it off'); await f.save('word', 'postpone');
  await f.repo.save(randomUUID(), [content('grammar', 'future tense')]);
  assert.equal((await f.repo.quiz_preview({})).eligible_count, 2);
  assert.equal((await f.repo.quiz_preview({ scope: { kinds: ['expression'] } })).ready_count, 1);
  await f.pool.query('DELETE FROM lm_quiz_materials WHERE point_id=$1', [expression]);
  assert.equal(await prepareQuizBatch(f.pool, { limit: 1 }), 1);
  await f.repo.update(expression, { favorite: true, note: '# Custom heading\n\nSaved details' });
  await f.pool.query('UPDATE lm_points SET created_at=$2 WHERE id=$1', [expression, '2026-11-28T05:00:00Z']);
  const scope = { kinds: ['expression'], favorite: true, language: 'en', scene: 'Study put it off',
    start_at: '2026-11-28T05:00:00Z', end_at: '2026-11-29T05:00:00Z' };
  assert.equal((await f.repo.quiz_preview({ scope })).ready_count, 1);
  const audio = (await f.repo.quiz_start({ ...options(scope), mode: 'audio' })).session;
  assert.equal(audio.question.record_id, expression);
  assert.equal((await f.other.quiz_audio_point(audio.id, audio.question.id)).status, 'not_found');
  const bound = await f.repo.quiz_audio_point(audio.id, audio.question.id);
  assert.equal(bound.status, 'found'); assert.equal(bound.record.note_title, 'put it off'); assert.equal(bound.record.kind, 'expression');
  await f.repo.update(expression, { title: 'put this off' });
  assert.equal((await f.repo.quiz_audio_point(audio.id, audio.question.id)).error, 'stale_question');
  const observed = await f.repo.observe(randomUUID(), [{ kind: 'expression', language: 'en', title: 'take a break' }]);
  const job = await claimEnrichment(f.pool);
  assert.equal((await completeEnrichment(job, content('expression', 'take a break'))).status, 'ready');
  assert.equal((await f.pool.query('SELECT state FROM lm_quiz_materials WHERE point_id=$1', [observed.results[0].id])).rows[0].state, 'ready');
});

dbtest('wrong and unknown feedback show saved meanings and at most two examples only after actual answers', async t => {
  const f = await fixture(t), id = await f.save('expression', 'put it off');
  const session = await f.round('put it off');
  assert.equal(session.feedback, null); assert.equal(JSON.stringify(session).includes('We can'), false);
  assert.equal((await f.repo.quiz_read(session.id)).newly_accepted, false);
  const reply = await f.repo.quiz_answer(session.id, { question_id: session.question.id, request_id: randomUUID(), answer: 'wrong' });
  assert.equal(reply.session.feedback.meaning, content('expression', 'put it off').meaning);
  assert.deepEqual(reply.session.feedback.examples, content('expression', 'put it off').examples.slice(0, 2));
  assert.equal((await f.repo.quiz_read(session.id)).newly_accepted, false);
  await f.repo.update(id, { examples: [] });
  const unknown = await f.answer('put it off', { answer_kind: 'unknown' });
  assert.deepEqual(unknown.response.session.feedback.examples, []);
  const correct = await f.answer('put it off', { answer: 'put it off' });
  assert.equal('examples' in correct.response.session.feedback, false); assert.equal('meaning' in correct.response.session.feedback, false);
  await f.repo.update(id, { title: 'changed expression' });
  const stale = (await f.repo.quiz_read(correct.session.id)).session;
  assert.equal(stale.feedback, null); assert.equal(stale.question, null);
});

dbtest('review pool is tenant-owned and source-linked, survives edits and abandonment, and cascades only on real point deletion', async t => {
  const f = await fixture(t), id = await f.save('expression', 'put it off');
  const missed = await f.answer('put it off', { answer_kind: 'unknown' });
  const foreign = (await f.other.save(randomUUID(), [content('expression', 'put it off')])).results[0].id;
  assert.equal((await f.other.quiz_preview({ scope: { review: 'missed' } })).eligible_count, 0);
  const item = (await f.pending())[0];
  await assert.rejects(f.pool.query(`INSERT INTO lm_quiz_review_items(tenant_id,point_id,latest_attempt_id,outcome,last_attempted_at)
    VALUES($1,$2,$3,'unknown',CURRENT_TIMESTAMP)`, [f.other.tenantId, foreign, item.latest_attempt_id]), { code: '23503' });
  await f.repo.quiz_abandon(missed.session.id); await f.repo.update(id, { title: 'put this off' });
  assert.equal((await f.repo.quiz_preview({ scope: { review: 'missed' } })).eligible_count, 1);
  assert.equal((await f.repo.quiz_read(missed.session.id)).session.feedback, null);
  assert.equal((await f.pending()).length, 1);
  await f.repo.delete(id);
  assert.deepEqual(await f.pending(), []);
  assert.equal((await f.pool.query('SELECT COUNT(*)::integer n FROM lm_quiz_attempts')).rows[0].n, 0);
  assert.equal((await f.other.get_point(foreign)).status, 'found');
});

// Legacy/backfill fixtures deliberately insert actual attempt rows directly in
// their own disposable schema, allowing explicit event-time and tie ordering.
async function insertAttempt(f, pointId, outcome, attemptedAt, beforeInsert = async () => {}) {
  const sessionId = randomUUID(), questionId = randomUUID(), requestId = randomUUID();
  const point = await f.repo.point(f.pool, pointId), source = JSON.stringify(quizSource(point));
  await f.pool.query(`INSERT INTO lm_quiz_sessions(id,tenant_id,request_id,fingerprint,options,state)
    VALUES($1,$2,$3,$4,$5::jsonb,'abandoned')`, [sessionId, f.repo.tenantId, randomUUID(), 'a'.repeat(64), JSON.stringify(options())]);
  await f.pool.query(`INSERT INTO lm_quiz_questions(id,tenant_id,session_id,point_id,ordinal,source,mode,modes,prompt,expected_answer)
    VALUES($1,$2,$3,$4,0,$5::jsonb,'meaning','["meaning"]','{"meaning":"An isolated clue"}',$6)`,
  [questionId, f.repo.tenantId, sessionId, pointId, source, point.title]);
  await beforeInsert();
  return (await f.pool.query(`INSERT INTO lm_quiz_attempts(tenant_id,point_id,session_id,question_id,request_id,
    fingerprint,answer_kind,answer,outcome,source,attempted_at) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10::jsonb,$11) RETURNING *`,
  [f.repo.tenantId, pointId, sessionId, questionId, requestId, fingerprint([questionId, outcome]),
    outcome === 'unknown' ? 'unknown' : 'typed', outcome === 'unknown' ? null : outcome === 'correct' ? point.title : 'wrong',
    outcome, source, attemptedAt])).rows[0];
}

dbtest('0009 migration ranks all actual outcomes before backfill, is repeatable, and preserves history', async t => {
  const f = await fixture(t, { legacy: true }), cleared = await f.save('word', 'postpone'), missed = await f.save('expression', 'put it off');
  const time = '2026-11-28T12:00:00Z';
  await insertAttempt(f, cleared, 'incorrect', time); await insertAttempt(f, cleared, 'correct', time);
  await insertAttempt(f, missed, 'correct', time); const latest = await insertAttempt(f, missed, 'unknown', time);
  const before = (await f.pool.query('SELECT * FROM lm_quiz_attempts ORDER BY id')).rows;
  const migrations = await Promise.all([migrate(f.pool), migrate(f.pool)]);
  assert.deepEqual(migrations.map(item => item.status).sort(), ['current', 'migrated']); assert.equal(await checkSchema(f.pool), true);
  assert.deepEqual((await f.pending()).map(row => [row.point_id, row.latest_attempt_id, row.outcome]), [[missed, latest.id, 'unknown']]);
  assert.deepEqual((await f.pool.query('SELECT * FROM lm_quiz_attempts ORDER BY id')).rows, before);
  assert.equal((await f.repo.quiz_preview({ scope: { review: 'missed', kinds: ['expression'] } })).eligible_count, 1);
  await f.pool.query('ALTER TABLE lm_quiz_review_items RENAME TO missing_review_items'); assert.equal(await checkSchema(f.pool), false);
});

dbtest('older delayed attempts cannot resurrect a cleared item and equal-time newer ids determine current membership', async t => {
  const f = await fixture(t), id = await f.save('word', 'postpone');
  await insertAttempt(f, id, 'incorrect', '2026-11-27T12:00:00Z');
  await insertAttempt(f, id, 'correct', '2026-11-28T12:00:00Z');
  await insertAttempt(f, id, 'unknown', '2026-11-26T12:00:00Z');
  assert.deepEqual(await f.pending(), []);
  const newest = await insertAttempt(f, id, 'unknown', '2026-11-28T12:00:00Z');
  assert.equal((await f.pending())[0].latest_attempt_id, newest.id);
  await insertAttempt(f, id, 'incorrect', '2026-11-27T13:00:00Z');
  assert.equal((await f.pending())[0].latest_attempt_id, newest.id);
  await insertAttempt(f, id, 'correct', '2026-11-28T12:00:00Z'); assert.deepEqual(await f.pending(), []);
});

dbtest('concurrent direct attempt inserts serialize membership by actual event order rather than commit order', async t => {
  const f = await fixture(t), id = await f.save('expression', 'put it off');
  let ready = 0, release;
  const barrier = new Promise(resolve => { release = resolve; });
  const beforeInsert = async () => { if (++ready === 3) release(); await barrier; };
  await Promise.all([
    insertAttempt(f, id, 'unknown', '2026-11-28T12:00:00Z', beforeInsert),
    insertAttempt(f, id, 'correct', '2026-11-29T12:00:00Z', beforeInsert),
    insertAttempt(f, id, 'incorrect', '2026-11-27T12:00:00Z', beforeInsert),
  ]);
  assert.deepEqual(await f.pending(), []);
  assert.equal((await f.pool.query('SELECT COUNT(*)::integer n FROM lm_quiz_attempts')).rows[0].n, 3);
});

dbtest('a review-pool failure rolls back the entire actual answer and completion; retry commits once', async t => {
  const f = await fixture(t); await f.save('word', 'postpone');
  const round = await f.round('postpone'), answer = { question_id: round.question.id, request_id: randomUUID(), answer_kind: 'unknown' };
  await f.pool.query(`CREATE FUNCTION reject_review_item() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN RAISE EXCEPTION 'isolated review-pool failure'; END $$`);
  await f.pool.query('CREATE TRIGGER reject_review_item BEFORE INSERT ON lm_quiz_review_items FOR EACH ROW EXECUTE FUNCTION reject_review_item()');
  await assert.rejects(f.repo.quiz_answer(round.id, answer));
  assert.equal((await f.pool.query('SELECT answered_at FROM lm_quiz_questions WHERE id=$1', [round.question.id])).rows[0].answered_at, null);
  assert.equal((await f.pool.query('SELECT completed_at FROM lm_quiz_sessions WHERE id=$1', [round.id])).rows[0].completed_at, null);
  assert.equal((await f.pool.query('SELECT COUNT(*)::integer n FROM lm_quiz_attempts')).rows[0].n, 0);
  await f.pool.query('DROP TRIGGER reject_review_item ON lm_quiz_review_items');
  assert.equal((await f.repo.quiz_answer(round.id, answer)).newly_accepted, true);
  assert.equal((await f.repo.quiz_answer(round.id, answer)).newly_accepted, false);
  assert.equal((await f.pending()).length, 1);
});

dbtest('0009 upgrade refuses orphan review tables without changing attempts or the current schema head', async t => {
  const f = await fixture(t, { legacy: true }), id = await f.save('word', 'postpone');
  await insertAttempt(f, id, 'unknown', '2026-11-28T12:00:00Z');
  const before = (await f.pool.query('SELECT * FROM lm_quiz_attempts')).rows;
  await f.pool.query('CREATE TABLE lm_quiz_review_items(marker TEXT)');
  await assert.rejects(migrate(f.pool), /Unversioned quiz review table/);
  assert.equal((await f.pool.query('SELECT revision FROM lm_node_migrations')).rows[0].revision, '0009_quiz_lifecycle');
  assert.deepEqual((await f.pool.query('SELECT * FROM lm_quiz_attempts')).rows, before);
});

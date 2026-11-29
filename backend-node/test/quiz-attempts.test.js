import assert from 'node:assert/strict';
import test from 'node:test';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { createPool, checkSchema } from '../src/database.js';
import { migrate } from '../src/migration.js';
import { Repository } from '../src/repository.js';
import { parse } from '../src/schemas.js';
import { quizSource, QUIZ_OUTCOME_RANKS } from '../src/quiz.js';
import { fingerprint } from '../src/parity.js';

const url = process.env.TEST_DATABASE_URL;
const word = { kind: 'word', language: 'en', title: 'celery', sense_key: 'vegetable', meaning: 'A green vegetable used in soup.',
  explanation: 'A vegetable with long green stalks.', examples: [{ text: 'Buy some celery.' }, { text: 'Put celery in soup.' }] };
const options = () => ({ scope: {}, mode: 'meaning', count: 10, request_id: randomUUID() });
async function fixture(t, { legacy = false } = {}) {
  const schema = `quiz_attempts_${randomUUID().replaceAll('-', '')}`, admin = createPool(url);
  await admin.query(`CREATE SCHEMA ${schema}`);
  const pool = createPool(url, { options: `-c search_path=${schema}` });
  t.after(async () => { await pool.end(); await admin.query(`DROP SCHEMA ${schema} CASCADE`); await admin.end(); });
  if (legacy) {
    for (const name of ['0001_remote_storage', '0002_desktop_imports', '0003_lightweight_capture', '0004_activity_events',
      '0005_point_favorite', '0006_point_views', '0007_quiz'])
      await pool.query(await readFile(new URL(`../migrations/${name}.sql`, import.meta.url), 'utf8'));
  } else await migrate(pool);
  const principal = { issuer: 'https://quiz-attempts.example/', subject: 'alice' };
  const repo = new Repository(pool, principal), other = new Repository(pool, { ...principal, subject: 'bob' });
  const save = async (title = 'celery') => (await repo.save(randomUUID(), [{ ...word, title }])).results[0].id;
  const round = async () => (await repo.quiz_start(options())).session;
  return { pool, repo, other, save, round, principal };
}
const dbtest = (name, run) => test(name, { skip: !url, timeout: 20000 }, run);

test('typed compatibility and unknown intent are strict, disjoint answer shapes', () => {
  const identity = { question_id: randomUUID(), request_id: randomUUID() };
  assert.deepEqual(parse('quizAnswer', { ...identity, answer: 'celery' }), { ...identity, answer_kind: 'typed', answer: 'celery' });
  assert.deepEqual(parse('quizAnswer', { ...identity, answer_kind: 'typed', answer: 'celery' }), { ...identity, answer_kind: 'typed', answer: 'celery' });
  assert.deepEqual(parse('quizAnswer', { ...identity, answer_kind: 'unknown' }), { ...identity, answer_kind: 'unknown' });
  for (const answer of ['', null, undefined, 'unknown', 'celery'])
    assert.throws(() => parse('quizAnswer', { ...identity, answer_kind: 'unknown', answer }), /invalid_request/);
  for (const extra of [{}, { answer_kind: 'typed' }, { answer_kind: null }, { answer_kind: 'incorrect' },
    { answer_kind: 'unknown', outcome: 'correct' }, { answer_kind: 'unknown', knowledge_rank: 2 }])
    assert.throws(() => parse('quizAnswer', { ...identity, ...extra }), /invalid_request/);
  assert.deepEqual(QUIZ_OUTCOME_RANKS, { unknown: 0, incorrect: 1, correct: 2 });
});

dbtest('unknown, wrong and correct persist as separate word-linked outcomes with ordered ranks and exact aggregate counts', async t => {
  const { repo, pool, save, round } = await fixture(t), id = await save();
  const vocabulary = (await repo.get_point(id)).record, versions = await repo.versions();
  const examples = [
    { input: { answer_kind: 'unknown' }, outcome: 'unknown', rank: 0, answer: null },
    { input: { answer: 'I don’t know' }, outcome: 'incorrect', rank: 1, answer: 'I don’t know' },
    { input: { answer: ' ＣＥＬＥＲＹ ' }, outcome: 'correct', rank: 2, answer: ' ＣＥＬＥＲＹ ' },
  ];
  let last;
  for (const example of examples) {
    const session = await round();
    const response = await repo.quiz_answer(session.id, { question_id: session.question.id, request_id: randomUUID(), ...example.input });
    const feedback = response.session.feedback;
    assert.equal(feedback.outcome, example.outcome); assert.equal(feedback.knowledge_rank, example.rank);
    assert.equal(feedback.correct, example.outcome === 'correct'); assert.equal(feedback.answer, example.answer);
    assert.equal(response.session[example.outcome], 1); assert.equal(response.session.answered, 1);
    last = response.session;
  }
  const rows = (await pool.query('SELECT point_id,outcome,answer,knowledge_rank,source,attempted_at FROM lm_quiz_attempts ORDER BY id')).rows;
  assert.deepEqual(rows.map(row => [row.point_id, row.outcome, row.knowledge_rank, row.answer]), examples.map(example => [id, example.outcome, example.rank, example.answer]));
  assert.ok(rows.every(row => row.source.title === 'celery' && row.attempted_at));
  assert.deepEqual(last.feedback.word_stats, { attempts: 3, correct_count: 1, incorrect_count: 1, unknown_count: 1,
    last_outcome: 'correct', last_knowledge_rank: 2 });
  assert.deepEqual((await repo.get_point(id)).record, vocabulary); assert.deepEqual(await repo.versions(), versions);
  assert.equal((await pool.query('SELECT COUNT(*)::integer n FROM lm_encounters')).rows[0].n, 1);
  for (const table of ['lm_review_events', 'lm_memory_states']) assert.equal((await pool.query(`SELECT COUNT(*)::integer n FROM ${table}`)).rows[0].n, 0);
});

dbtest('unknown replay, restart, resume and next remain idempotent and cannot change into a typed answer under the same key', async t => {
  const { repo, pool, save, round, principal } = await fixture(t); await save();
  const session = await round(), answer = { question_id: session.question.id, request_id: randomUUID(), answer_kind: 'unknown' };
  const first = (await repo.quiz_answer(session.id, answer)).session;
  const duplicate = await Promise.all(Array.from({ length: 5 }, () => repo.quiz_answer(session.id, answer)));
  assert.ok(duplicate.every(reply => reply.session.unknown === 1 && reply.session.answered === 1));
  assert.equal((await pool.query('SELECT COUNT(*)::integer n FROM lm_quiz_attempts')).rows[0].n, 1);
  const old = (await pool.query('SELECT attempted_at FROM lm_quiz_attempts')).rows[0].attempted_at;
  const resumed = new Repository(pool, principal);
  assert.deepEqual((await resumed.quiz_read(session.id)).session, first);
  const preview = await resumed.quiz_preview({});
  assert.equal(preview.resume_session.unknown, 1); assert.equal(preview.resume_session.incorrect, 0);
  assert.equal((await resumed.quiz_answer(session.id, { ...answer, answer_kind: 'typed', answer: 'celery' })).error, 'request_id_conflict');
  assert.equal((await resumed.quiz_answer(session.id, { ...answer, request_id: randomUUID() })).error, 'question_answered');
  const completed = (await resumed.quiz_next(session.id, { question_id: answer.question_id, request_id: randomUUID() })).session;
  assert.equal(completed.status, 'complete'); assert.equal(completed.unknown, 1); assert.equal(completed.incorrect, 0);
  assert.equal((await resumed.quiz_answer(session.id, answer)).session.unknown, 1);
  assert.equal((await pool.query('SELECT attempted_at FROM lm_quiz_attempts')).rows[0].attempted_at, old);
});

dbtest('concurrent different intents with one request key commit exactly one immutable outcome', async t => {
  const { repo, pool, save, round } = await fixture(t); await save();
  const session = await round(), identity = { question_id: session.question.id, request_id: randomUUID() };
  const replies = await Promise.all([
    repo.quiz_answer(session.id, { ...identity, answer_kind: 'unknown' }),
    repo.quiz_answer(session.id, { ...identity, answer: 'wrong' }),
  ]);
  const accepted = replies.find(reply => reply.session);
  assert.equal(replies.filter(reply => reply.session).length, 1);
  assert.equal(replies.filter(reply => reply.error === 'request_id_conflict').length, 1);
  const rows = (await pool.query('SELECT outcome FROM lm_quiz_attempts')).rows;
  assert.equal(rows.length, 1); assert.equal(rows[0].outcome, accepted.session.feedback.outcome);
  assert.equal(accepted.session.unknown + accepted.session.incorrect + accepted.session.correct, 1);
});

dbtest('word result history survives source edits and skipped questions, but a real word deletion removes its retained Quiz data', async t => {
  const { repo, pool, save, round } = await fixture(t), id = await save();
  const session = await round(), answer = { question_id: session.question.id, request_id: randomUUID(), answer_kind: 'unknown' };
  await repo.quiz_answer(session.id, answer);
  const before = (await pool.query('SELECT * FROM lm_quiz_attempts')).rows[0];
  await repo.update(id, { title: 'new-title' });
  const skipped = (await repo.quiz_read(session.id)).session;
  assert.equal(skipped.skipped, 1); assert.equal(skipped.feedback, null);
  assert.deepEqual((await pool.query('SELECT * FROM lm_quiz_attempts')).rows[0], before);
  const updated = await round();
  const another = (await repo.quiz_answer(updated.id, { question_id: updated.question.id, request_id: randomUUID(), answer: 'typo' })).session;
  assert.equal(another.feedback.word_stats.unknown_count, 1); assert.equal(another.feedback.word_stats.incorrect_count, 1);
  assert.equal(another.feedback.word_stats.attempts, 2);
  await repo.delete(id);
  assert.equal((await pool.query('SELECT COUNT(*)::integer n FROM lm_quiz_attempts')).rows[0].n, 0);
  assert.equal((await pool.query('SELECT COUNT(*)::integer n FROM lm_quiz_questions')).rows[0].n, 0);
  assert.equal((await repo.quiz_answer(session.id, answer)).error, 'stale_question');
});

dbtest('Quiz results enforce tenant, source-word and question links independently of supplied identifiers', async t => {
  const { repo, other, pool, save, round } = await fixture(t), id = await save();
  const session = await round(), answer = { question_id: session.question.id, request_id: randomUUID(), answer_kind: 'unknown' };
  assert.equal((await other.quiz_answer(session.id, answer)).status, 'not_found');
  assert.equal((await pool.query('SELECT COUNT(*)::integer n FROM lm_quiz_attempts')).rows[0].n, 0);
  await repo.quiz_answer(session.id, answer);
  const foreignId = (await other.save(randomUUID(), [{ ...word, title: 'another-word' }])).results[0].id;
  const unattempted = await round();
  const row = (await pool.query('SELECT * FROM lm_quiz_attempts')).rows[0];
  await assert.rejects(pool.query(`INSERT INTO lm_quiz_attempts(tenant_id,point_id,session_id,question_id,request_id,fingerprint,answer_kind,outcome,source)
    VALUES($1,$2,$3,$4,$5,$6,'unknown','unknown',$7::jsonb)`,
  [other.tenantId, foreignId, session.id, row.question_id, randomUUID(), row.fingerprint, JSON.stringify(row.source)]), { code: '23503' });
  await assert.rejects(pool.query(`INSERT INTO lm_quiz_attempts(tenant_id,point_id,session_id,question_id,request_id,fingerprint,answer_kind,outcome,source)
    VALUES($1,$2,$3,$4,$5,$6,'unknown','unknown',$7::jsonb)`,
  [repo.tenantId, foreignId, unattempted.id, unattempted.question.id, randomUUID(), row.fingerprint, JSON.stringify(row.source)]), { code: '23503' });
  const observed = (await repo.quiz_read(session.id)).session.feedback.word_stats;
  assert.equal(observed.attempts, 1); assert.equal(observed.unknown_count, 1);
  assert.equal((await other.quiz_preview({})).resume_session, null);
  assert.equal((await pool.query('SELECT point_id FROM lm_quiz_attempts')).rows[0].point_id, id);
});

dbtest('0007 migration backfills only actual old typed outcomes and is safe to rerun without altering vocabulary', async t => {
  const { repo, pool, save } = await fixture(t, { legacy: true }), pointId = await save();
  const record = (await repo.get_point(pointId)).record;
  const rawPoint = await repo.point(pool, pointId);
  const sessionId = randomUUID(), req = randomUUID();
  await pool.query(`INSERT INTO lm_quiz_sessions(id,tenant_id,request_id,fingerprint,options,state)
    VALUES($1,$2,$3,$4,$5::jsonb,'active')`, [sessionId, repo.tenantId, randomUUID(), 'a'.repeat(64), JSON.stringify(options())]);
  const questionIds = [randomUUID(), randomUUID(), randomUUID()];
  for (const [ordinal, id] of questionIds.entries()) {
    const value = ordinal === 0 ? 'celery' : ordinal === 1 ? 'typo' : null;
    await pool.query(`INSERT INTO lm_quiz_questions(id,tenant_id,session_id,point_id,ordinal,source,mode,modes,prompt,expected_answer,
      answer_value,answer_correct,answer_request_id,answer_fingerprint,answered_at)
      VALUES($1,$2,$3,$4,$5,$6::jsonb,'meaning','["meaning"]','{"meaning":"Green vegetable"}','celery',$7,$8,$9,$10,$11)`,
    [id, repo.tenantId, sessionId, pointId, ordinal, JSON.stringify(quizSource(rawPoint)), value, ordinal < 2 ? ordinal === 0 : null,
      ordinal < 2 ? ordinal === 0 ? req : randomUUID() : null, ordinal < 2 ? fingerprint([id, value]) : null,
      ordinal < 2 ? `2026-11-29T00:00:0${ordinal}Z` : null]);
  }
  const outcomes = await Promise.all([migrate(pool), migrate(pool)]);
  assert.deepEqual(outcomes.map(result => result.status).sort(), ['current', 'migrated']);
  assert.equal(await checkSchema(pool), true);
  const history = (await pool.query('SELECT answer_kind,outcome,knowledge_rank,attempted_at FROM lm_quiz_attempts ORDER BY id')).rows;
  assert.deepEqual(history.map(row => [row.answer_kind, row.outcome, row.knowledge_rank]), [['typed', 'correct', 2], ['typed', 'incorrect', 1]]);
  assert.equal(history[0].attempted_at, '2026-11-29T00:00:00.000000+00:00');
  assert.equal((await pool.query("SELECT COUNT(*)::integer n FROM lm_quiz_attempts WHERE outcome='unknown'")).rows[0].n, 0);
  assert.deepEqual((await repo.get_point(pointId)).record, record);
  const restored = (await repo.quiz_read(sessionId)).session;
  assert.equal(restored.feedback.outcome, 'correct'); assert.equal(restored.feedback.answer_kind, 'typed');
  assert.equal(restored.incorrect, 1); assert.equal(restored.unknown, 0); assert.equal(restored.answered, 2);
  assert.equal((await repo.quiz_answer(sessionId, { question_id: questionIds[0], request_id: req, answer: 'celery' })).session.correct, 1);
  assert.equal((await pool.query('SELECT COUNT(*)::integer n FROM lm_quiz_attempts')).rows[0].n, 2);
  await pool.query('ALTER TABLE lm_quiz_attempts RENAME TO missing_attempts');
  assert.equal(await checkSchema(pool), false);
});

dbtest('a ledger failure rolls back the question response and a retry can commit the actual intent once', async t => {
  const { repo, pool, save, round } = await fixture(t); await save();
  const session = await round(), answer = { question_id: session.question.id, request_id: randomUUID(), answer_kind: 'unknown' };
  await pool.query(`CREATE FUNCTION reject_quiz_attempt() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN RAISE EXCEPTION 'isolated Quiz failure'; END $$`);
  await pool.query('CREATE TRIGGER reject_attempt BEFORE INSERT ON lm_quiz_attempts FOR EACH ROW EXECUTE FUNCTION reject_quiz_attempt()');
  await assert.rejects(repo.quiz_answer(session.id, answer));
  const question = (await pool.query('SELECT answered_at,answer_kind,answer_value FROM lm_quiz_questions WHERE id=$1', [answer.question_id])).rows[0];
  assert.deepEqual(question, { answered_at: null, answer_kind: null, answer_value: null });
  assert.equal((await pool.query('SELECT COUNT(*)::integer n FROM lm_quiz_attempts')).rows[0].n, 0);
  await pool.query('DROP TRIGGER reject_attempt ON lm_quiz_attempts');
  const accepted = (await repo.quiz_answer(session.id, answer)).session;
  assert.equal(accepted.unknown, 1); assert.equal(accepted.answered, 1);
});

dbtest('database constraints enforce kind/outcome coherence and derive the rank independently of clients', async t => {
  const { repo, pool, save, round } = await fixture(t), pointId = await save(), session = await round();
  const source = quizSource(await repo.point(pool, pointId));
  for (const [kind, answer, outcome] of [['unknown', 'fake answer', 'unknown'], ['unknown', null, 'incorrect'],
    ['typed', null, 'incorrect'], ['typed', 'celery', 'unknown']]) {
    await assert.rejects(pool.query(`INSERT INTO lm_quiz_attempts(tenant_id,point_id,session_id,question_id,request_id,
      fingerprint,answer_kind,answer,outcome,source) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10::jsonb)`,
    [repo.tenantId, pointId, session.id, session.question.id, randomUUID(), 'a'.repeat(64), kind, answer, outcome, JSON.stringify(source)]), { code: '23514' });
  }
  await assert.rejects(pool.query(`INSERT INTO lm_quiz_attempts(tenant_id,point_id,session_id,question_id,request_id,
    fingerprint,answer_kind,outcome,source,knowledge_rank) VALUES($1,$2,$3,$4,$5,$6,'unknown','unknown',$7::jsonb,2)`,
  [repo.tenantId, pointId, session.id, session.question.id, randomUUID(), 'a'.repeat(64), JSON.stringify(source)]), { code: '428C9' });
  assert.equal((await pool.query('SELECT COUNT(*)::integer n FROM lm_quiz_attempts')).rows[0].n, 0);
});

dbtest('0007 migration refuses an orphan attempts table without modifying existing source data', async t => {
  const { repo, pool, save } = await fixture(t, { legacy: true }), pointId = await save();
  const before = (await repo.get_point(pointId)).record;
  await pool.query('CREATE TABLE lm_quiz_attempts(marker TEXT)');
  await assert.rejects(migrate(pool), /Unversioned quiz attempts/);
  assert.equal((await pool.query('SELECT revision FROM lm_node_migrations')).rows[0].revision, '0007_quiz');
  assert.deepEqual((await repo.get_point(pointId)).record, before);
  assert.equal((await pool.query(`SELECT COUNT(*)::integer n FROM information_schema.columns
    WHERE table_schema=current_schema() AND table_name='lm_quiz_questions' AND column_name='answer_kind'`)).rows[0].n, 0);
});

dbtest('an old server finishing a typed answer after migration still records only its actual typed result', async t => {
  const { repo, pool, save, round } = await fixture(t); await save();
  const session = await round(), id = session.question.id, requestId = randomUUID();
  assert.equal((await pool.query('SELECT answer_kind FROM lm_quiz_questions WHERE id=$1', [id])).rows[0].answer_kind, null);
  await pool.query(`UPDATE lm_quiz_questions SET answer_value='legacy typo',answer_correct=false,
    answer_request_id=$2,answer_fingerprint=$3,answered_at=CURRENT_TIMESTAMP WHERE id=$1`,
  [id, requestId, fingerprint([id, 'legacy typo'])]);
  const stored = (await pool.query('SELECT answer_kind,outcome,knowledge_rank FROM lm_quiz_attempts')).rows;
  assert.deepEqual(stored, [{ answer_kind: 'typed', outcome: 'incorrect', knowledge_rank: 1 }]);
  const result = (await repo.quiz_read(session.id)).session;
  assert.equal(result.incorrect, 1); assert.equal(result.unknown, 0); assert.equal(result.feedback.answer_kind, 'typed');
  assert.equal((await repo.quiz_answer(session.id, { question_id: id, request_id: requestId, answer: 'legacy typo' })).session.incorrect, 1);
  assert.equal((await pool.query('SELECT COUNT(*)::integer n FROM lm_quiz_attempts')).rows[0].n, 1);
});

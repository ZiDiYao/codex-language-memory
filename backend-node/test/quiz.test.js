import assert from 'node:assert/strict';
import test from 'node:test';
import { randomUUID } from 'node:crypto';
import { createPool, checkSchema } from '../src/database.js';
import { migrate } from '../src/migration.js';
import { Repository } from '../src/repository.js';
import { prepareClue, prepareQuizBatch } from '../src/quiz.js';
import { claimEnrichment, completeEnrichment } from '../src/enrichment.js';
import { parse } from '../src/schemas.js';

const url = process.env.TEST_DATABASE_URL;
const word = (title = 'celery') => ({ kind: 'word', language: 'en', title, sense_key: 'vegetable', meaning: '一种可以放进汤里的绿色蔬菜',
  explanation: 'A green vegetable used in soup.', examples: [{ text: `Buy some ${title}.` }, { text: `Put ${title} in soup.` }], scenes: ['Food & cooking'] });
const request = (patch = {}) => ({ scope: {}, mode: 'meaning', count: 10, request_id: randomUUID(), ...patch });
async function fixture(t) {
  const schema = `quiz_${randomUUID().replaceAll('-', '')}`, admin = createPool(url);
  await admin.query(`CREATE SCHEMA ${schema}`);
  const pool = createPool(url, { options: `-c search_path=${schema}` });
  await migrate(pool);
  t.after(async () => { await pool.end(); await admin.query(`DROP SCHEMA ${schema} CASCADE`); await admin.end(); });
  const principal = { issuer: 'https://quiz.example/', subject: 'alice' }, repo = new Repository(pool, principal);
  const other = new Repository(pool, { ...principal, subject: 'bob' });
  const save = async (title = 'celery', patch = {}) => (await repo.save(randomUUID(), [{ ...word(title), ...patch }])).results[0].id;
  return { pool, repo, other, principal, save };
}
const dbtest = (name, run) => test(name, { skip: !url, timeout: 20000 }, run);

 test('quiz schemas reject forged scope, ambiguous modes, unsafe dates and oversized answers', () => {
  assert.equal(parse('quizStart', request()).scope.date_field, 'created_at');
  for (const patch of [{ count: 51 }, { scope: { tenant_id: 'other' } }, { scope: { kind: 'grammar' } },
    { scope: { date_field: 'last_seen_at' } }, { scope: { start_at: '2026-11-29', end_at: null } },
    { scope: { start_at: '2026-11-29T00:00:00Z', end_at: '2026-11-28T00:00:00Z' } },
    { mode: 'combined', modes: ['image'] }, { modes: ['image', 'image'] }])
    assert.throws(() => parse('quizStart', request(patch)), /invalid_request/);
  assert.throws(() => parse('quizStart', { scope: {} }), /invalid_request/);
  const input = { question_id: randomUUID(), request_id: randomUUID(), answer: '😀'.repeat(500) };
  assert.equal([...parse('quizAnswer', input).answer].length, 500);
  assert.throws(() => parse('quizAnswer', { ...input, answer: '😀'.repeat(501) }), /invalid_request/);
});

test('prepared meanings mask explicit answers in English and unspaced CJK without mangling unrelated words', () => {
  assert.equal(prepareClue(word('celery')), word().meaning);
  assert.equal(prepareClue({ ...word('celery'), meaning: 'Celery is a green vegetable. CELERY grows in stalks.' }), '____ is a green vegetable. ____ grows in stalks.');
  assert.equal(prepareClue({ ...word('in'), meaning: 'Inside a thing.' }), 'Inside a thing.');
  assert.equal(prepareClue({ ...word('苹果'), meaning: '苹果是一种水果。' }), '____是一种水果。');
  assert.equal(prepareClue({ ...word('りんご'), meaning: 'りんごは果物です。' }), '____は果物です。');
  assert.equal(prepareClue({ ...word('Straße'), meaning: 'STRASSE is the German word for street.', explanation: 'A road in a town.' }), 'A road in a town.');
  assert.equal(prepareClue({ ...word('Straße'), meaning: 'STRASSE is the answer.', explanation: '' }), null);
  assert.equal(prepareClue({ ...word('ﬃ'), meaning: 'FFI is a typographic ligature.' }), '____ is a typographic ligature.');
  assert.equal(prepareClue({ ...word(), meaning: '', explanation: '' }), null);
  assert.equal(prepareClue({ ...word(), kind: 'grammar' }), null);
});

dbtest('rich saves prepare persistent clues without another encounter and preview never writes learning state', async t => {
  const { repo, pool, save } = await fixture(t);
  const id = await save();
  const before = await repo.versions();
  assert.equal((await pool.query('SELECT state FROM lm_quiz_materials WHERE point_id=$1', [id])).rows[0].state, 'ready');
  const preview = await repo.quiz_preview({ scope: {}, mode: 'image', count: 10 });
  assert.deepEqual(preview, { eligible_count: 1, ready_count: 1, preparing_count: 0, audio_available: true });
  assert.deepEqual(await repo.versions(), before);
  assert.equal((await pool.query('SELECT COUNT(*)::integer n FROM lm_encounters')).rows[0].n, 1);
  assert.equal((await pool.query('SELECT COUNT(*)::integer n FROM lm_review_events')).rows[0].n, 0);
  assert.equal(await checkSchema(pool), true);
});

dbtest('minimal observations become quiz-ready after backend enrichment and the same preparing start can retry', async t => {
  const { repo, pool } = await fixture(t);
  const observed = await repo.observe(randomUUID(), [{ kind: 'word', language: 'en', title: 'celery', context: 'A word from cooking.' }]);
  const id = observed.results[0].id, start = request();
  assert.equal((await repo.quiz_preview({})).preparing_count, 1);
  const pending = (await repo.quiz_start(start)).session;
  assert.equal(pending.status, 'preparing'); assert.equal(pending.question, null);
  const job = await claimEnrichment(pool);
  assert.equal((await completeEnrichment(job, word())).status, 'ready');
  const ready = (await repo.quiz_start(start)).session;
  assert.equal(ready.id, pending.id); assert.equal(ready.status, 'active');
  assert.equal(ready.total, 1); assert.equal(ready.question.mode, 'meaning');
  assert.equal((await pool.query('SELECT COUNT(*)::integer n FROM lm_encounters WHERE point_id=$1', [id])).rows[0].n, 1);
});

dbtest('whole-library scoping reaches words beyond the first page and combines Saved, scene, language and dates', async t => {
  const { repo, pool } = await fixture(t);
  let later;
  for (let batch = 0; batch < 3; batch++) {
    const result = await repo.save(randomUUID(), Array.from({ length: 20 }, (_, i) => word(`vegetable-${batch * 20 + i}`)));
    later = result.results.at(-1).id;
  }
  await repo.update(later, { favorite: true });
  await pool.query('UPDATE lm_points SET created_at=$2 WHERE id=$1', [later, '2026-11-28T05:00:00Z']);
  const scope = { favorite: true, language: 'en', scene: 'Food & cooking', start_at: '2026-11-28T05:00:00Z', end_at: '2026-11-29T05:00:00Z' };
  assert.equal((await repo.quiz_preview({ scope })).eligible_count, 1);
  const round = (await repo.quiz_start(request({ scope, mode: 'audio' }))).session;
  assert.equal(round.total, 1); assert.equal(round.question.record_id, later);
  assert.equal((await repo.quiz_preview({ scope: { ...scope, end_at: '2026-11-28T05:00:00Z', start_at: null } })).eligible_count, 0);
  assert.equal((await repo.quiz_preview({ scope: { ...scope, language: 'fr' } })).eligible_count, 0);
});

dbtest('server answers and progression are durable and idempotent without revealing the target before an attempt', async t => {
  const { repo, pool, save, principal } = await fixture(t);
  await save(); const start = request({ mode: 'image' });
  const initial = (await repo.quiz_start(start)).session;
  assert.equal(initial.phase, 'question'); assert.equal(initial.feedback, null);
  assert.equal(initial.question.prompt.image.status, 'placeholder');
  assert.ok(initial.question.prompt.meaning);
  assert.equal('record_id' in initial.question, false);
  assert.equal(JSON.stringify(initial).toLowerCase().includes('celery'), false);
  assert.equal((await repo.quiz_next(initial.id, { question_id: initial.question.id, request_id: randomUUID() })).error, 'answer_required');
  const answer = { question_id: initial.question.id, answer: ' ＣＥＬＥＲＹ ', request_id: randomUUID() };
  const feedback = (await repo.quiz_answer(initial.id, answer)).session;
  assert.deepEqual(feedback.feedback, { correct: true, outcome: 'correct', answer_kind: 'typed', knowledge_rank: 2,
    answer: answer.answer, expected_answer: 'celery', word_stats: { attempts: 1, correct_count: 1,
      incorrect_count: 0, unknown_count: 0, last_outcome: 'correct', last_knowledge_rank: 2 } });
  assert.equal(feedback.answered, 1); assert.equal(feedback.correct, 1); assert.equal(feedback.phase, 'feedback');
  assert.deepEqual((await repo.quiz_answer(initial.id, answer)).session, feedback);
  assert.equal((await repo.quiz_answer(initial.id, { ...answer, answer: 'wrong' })).error, 'request_id_conflict');
  assert.equal((await repo.quiz_answer(initial.id, { ...answer, request_id: randomUUID() })).error, 'question_answered');
  const resumed = new Repository(pool, principal);
  assert.deepEqual((await resumed.quiz_read(initial.id)).session, feedback);
  const preview = await resumed.quiz_preview({ scope: { favorite: true } });
  assert.equal('resume_session' in preview, false);
  assert.equal(JSON.stringify(preview).includes('celery'), false);
  const next = { question_id: initial.question.id, request_id: randomUUID() };
  const finished = (await repo.quiz_next(initial.id, next)).session;
  assert.equal(finished.status, 'complete'); assert.equal(finished.question, null); assert.equal(finished.correct, 1);
  assert.deepEqual((await repo.quiz_next(initial.id, next)).session, finished);
  assert.equal((await repo.quiz_start(start)).session.status, 'complete');
  assert.equal((await repo.quiz_start({ ...start, count: 2 })).error, 'request_id_conflict');
  assert.equal((await pool.query('SELECT COUNT(*)::integer n FROM lm_review_events')).rows[0].n, 0);
  assert.equal((await pool.query('SELECT COUNT(*)::integer n FROM lm_memory_states')).rows[0].n, 0);
});

dbtest('tenant ownership applies to sessions, replay keys, answers and resume discovery', async t => {
  const { repo, other, save } = await fixture(t); await save();
  const args = request(), session = (await repo.quiz_start(args)).session;
  assert.equal('resume_session' in await other.quiz_preview({}), false);
  assert.equal((await other.quiz_read(session.id)).status, 'not_found');
  assert.equal((await other.quiz_answer(session.id, { question_id: session.question.id, answer: 'celery', request_id: randomUUID() })).status, 'not_found');
  assert.equal((await other.quiz_next(session.id, { question_id: session.question.id, request_id: randomUUID() })).status, 'not_found');
  assert.equal((await other.quiz_start(args)).session.status, 'empty');
});

dbtest('a typo remains incorrect while concurrent answer retries can count only one actual attempt', async t => {
  const { repo, save } = await fixture(t); await save();
  const session = (await repo.quiz_start(request())).session;
  const answers = await Promise.all(Array.from({ length: 4 }, () => repo.quiz_answer(session.id, {
    question_id: session.question.id, answer: 'celeryy', request_id: randomUUID() })));
  assert.equal(answers.filter(item => item.session).length, 1);
  assert.equal(answers.filter(item => item.error === 'question_answered').length, 3);
  const result = (await repo.quiz_read(session.id)).session;
  assert.equal(result.correct, 0); assert.equal(result.answered, 1); assert.equal(result.feedback.correct, false);
});

dbtest('random excludes unavailable audio, explicit audio reports unavailable and combined co-presents selected cues', async t => {
  const { repo, save } = await fixture(t); await save();
  assert.equal((await repo.quiz_start(request({ mode: 'audio' }), { audioAvailable: false })).error, 'quiz_audio_unavailable');
  assert.equal((await repo.quiz_start(request({ mode: 'combined', modes: ['audio', 'meaning'] }), { audioAvailable: false })).error, 'quiz_audio_unavailable');
  const combined = (await repo.quiz_start(request({ mode: 'combined', modes: ['image', 'meaning'] }))).session;
  assert.deepEqual(combined.question.modes, ['image', 'meaning']);
  assert.ok(combined.question.prompt.meaning); assert.ok(combined.question.prompt.image);
  const random = (await repo.quiz_start(request({ mode: 'random' }), { audioAvailable: false })).session;
  assert.ok(['image', 'meaning'].includes(random.question.mode)); assert.equal('record_id' in random.question, false);
});

dbtest('deleting a word erases its prepared and quiz payloads; edited targets are skipped and cannot be graded against old audio', async t => {
  const { repo, pool, save } = await fixture(t); const id = await save();
  const session = (await repo.quiz_start(request({ mode: 'audio' }))).session;
  await repo.update(id, { title: 'new-title' });
  const changed = (await repo.quiz_read(session.id)).session;
  assert.equal(changed.status, 'complete'); assert.equal(changed.skipped, 1); assert.equal(changed.question, null);
  const question = (await pool.query('SELECT expected_answer,prompt FROM lm_quiz_questions WHERE session_id=$1', [session.id])).rows[0];
  assert.equal(question.expected_answer, ''); assert.deepEqual(question.prompt, {});
  await repo.delete(id);
  assert.equal((await pool.query('SELECT COUNT(*)::integer n FROM lm_quiz_questions')).rows[0].n, 0);
  assert.equal((await pool.query('SELECT COUNT(*)::integer n FROM lm_quiz_materials')).rows[0].n, 0);
  assert.equal((await repo.quiz_read(session.id)).session.total, 0);
});

dbtest('bounded background backfill repairs imported/stale material without recording an encounter', async t => {
  const { repo, pool, save } = await fixture(t); const id = await save();
  await pool.query('DELETE FROM lm_quiz_materials WHERE point_id=$1', [id]);
  assert.equal((await repo.quiz_preview({})).ready_count, 0);
  assert.equal(await prepareQuizBatch(pool, { limit: 1 }), 1);
  assert.equal(await prepareQuizBatch(pool, { limit: 1 }), 0);
  await pool.query('UPDATE lm_points SET meaning=$2 WHERE id=$1', [id, 'Fresh imported definition']);
  assert.equal((await repo.quiz_preview({})).ready_count, 0);
  assert.equal(await prepareQuizBatch(pool), 1);
  assert.equal((await repo.quiz_preview({})).ready_count, 1);
  assert.equal((await pool.query('SELECT COUNT(*)::integer n FROM lm_encounters')).rows[0].n, 1);
});

dbtest('audio authorization is bound to the owned current question and its unchanged saved target', async t => {
  const { repo, other, save } = await fixture(t), id = await save();
  await repo.update(id, { note: '# An editable heading that is not the word\n\nA custom study note.' });
  const session = (await repo.quiz_start(request({ mode: 'audio' }))).session;
  assert.equal(session.question.language, 'en');
  const allowed = await repo.quiz_audio_point(session.id, session.question.id);
  assert.equal(allowed.status, 'found'); assert.equal(allowed.record.id, id);
  assert.equal(allowed.record.note_title, 'celery', 'Quiz audio must ignore an editable note heading');
  assert.equal((await other.quiz_audio_point(session.id, session.question.id)).status, 'not_found');
  assert.equal((await repo.quiz_audio_point(session.id, randomUUID())).error, 'stale_question');
  const meaning = (await repo.quiz_start(request())).session;
  assert.equal((await repo.quiz_audio_point(meaning.id, meaning.question.id)).error, 'stale_question');
  await repo.update(id, { title: 'changed-audio-target' });
  const stale = await repo.quiz_audio_point(session.id, session.question.id);
  assert.equal(stale.error, 'stale_question'); assert.equal('record' in stale, false);
});

dbtest('scope and per-word voice support prevent unsupported languages from becoming unanswerable audio questions', async t => {
  const { repo, save } = await fixture(t);
  await save('celery'); await save('bonjour', { language: 'fr', meaning: 'A French greeting.' });
  const audioOptions = { audioAvailable: true, audioLanguages: ['en', 'zh'] };
  const french = await repo.quiz_preview({ scope: { language: 'fr' }, mode: 'audio' }, audioOptions);
  assert.equal(french.eligible_count, 1); assert.equal(french.ready_count, 0);
  assert.equal(french.preparing_count, 0); assert.equal(french.audio_available, false);
  const all = await repo.quiz_preview({ mode: 'audio' }, audioOptions);
  assert.equal(all.eligible_count, 2); assert.equal(all.ready_count, 1); assert.equal(all.audio_available, true);
  const audio = (await repo.quiz_start(request({ mode: 'audio' }), audioOptions)).session;
  assert.equal(audio.total, 1);
  assert.equal((await repo.quiz_audio_point(audio.id, audio.question.id)).record.language, 'en');
  const random = (await repo.quiz_start(request({ scope: { language: 'fr' }, mode: 'random' }), audioOptions)).session;
  assert.ok(['meaning', 'image'].includes(random.question.mode));
  assert.equal((await repo.quiz_start(request({ scope: { language: 'fr' }, mode: 'audio' }), audioOptions)).session.status, 'empty');
});

dbtest('image authorization binds the owned current unanswered cue and persists supplied assistance without learning writes', async t => {
  const { repo, other, pool, save } = await fixture(t);
  const pointId = await save();
  const session = (await repo.quiz_start(request({ mode: 'image', difficulty: 2 }))).session;
  const questionId = session.question.id;
  const before = await repo.versions();
  assert.equal((await other.quiz_image_point(session.id, questionId)).status, 'not_found');
  assert.equal((await repo.quiz_image_point(session.id, randomUUID())).error, 'stale_question');
  const authorized = await repo.quiz_image_point(session.id, questionId);
  assert.equal(authorized.record.id, pointId);
  assert.equal(authorized.record.title, 'celery');
  await repo.quiz_image_point(session.id, questionId, 'unavailable');
  assert.equal((await repo.quiz_read(session.id)).session.question.prompt.image.status, 'unavailable');
  await repo.quiz_image_point(session.id, questionId, 'ready');
  await repo.quiz_image_point(session.id, questionId, 'disabled');
  const prompt = (await repo.quiz_read(session.id)).session.question.prompt;
  assert.deepEqual(prompt.image, { status: 'ready' }, 'retain prior image assistance without image bytes or external metadata');
  assert.deepEqual(await repo.versions(), before);
  assert.equal((await pool.query('SELECT COUNT(*)::integer n FROM lm_encounters')).rows[0].n, 1);
  assert.equal((await pool.query('SELECT COUNT(*)::integer n FROM lm_review_events')).rows[0].n, 0);
  assert.equal((await pool.query('SELECT COUNT(*)::integer n FROM lm_quiz_attempts')).rows[0].n, 0);
  await repo.quiz_answer(session.id, { question_id: questionId, answer: 'celery', request_id: randomUUID() });
  assert.equal((await repo.quiz_image_point(session.id, questionId, 'ready')).error, 'stale_question');
});

dbtest('image authorization rejects other modes, abandoned rounds, and edited targets', async t => {
  const { repo, save } = await fixture(t);
  const pointId = await save();
  const meaning = (await repo.quiz_start(request({ mode: 'meaning' }))).session;
  assert.equal((await repo.quiz_image_point(meaning.id, meaning.question.id)).error, 'stale_question');
  const abandoned = (await repo.quiz_start(request({ mode: 'image' }))).session;
  await repo.quiz_abandon(abandoned.id);
  assert.equal((await repo.quiz_image_point(abandoned.id, abandoned.question.id)).error, 'stale_question');
  const edited = (await repo.quiz_start(request({ mode: 'image' }))).session;
  await repo.update(pointId, { title: 'carrot' });
  assert.equal((await repo.quiz_image_point(edited.id, edited.question.id)).error, 'stale_question');
});

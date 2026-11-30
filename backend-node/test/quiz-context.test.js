import assert from 'node:assert/strict';
import test from 'node:test';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { createPool, checkSchema, NODE_SCHEMA_REVISION } from '../src/database.js';
import { migrate } from '../src/migration.js';
import { Repository } from '../src/repository.js';
import { parse } from '../src/schemas.js';
import { prepareContext, spellingHint, prepareQuizBatch, MAX_QUIZ_CONTEXT_LENGTH } from '../src/quiz.js';

const point = (title = 'apple', examples) => ({ kind: 'word', language: 'en', title, sense_key: 'fixture',
  meaning: 'A fruit with crisp flesh.', explanation: 'A common fruit used in pies.', scenes: [`Context ${title}`],
  examples: examples ?? [{ text: `I would like to eat an ${title} after lunch.`, translation: title }, { text: `I ate an ${title}.` }] });
const options = (extra = {}) => ({ scope: {}, mode: 'meaning', count: 10, difficulty: 2, request_id: randomUUID(), ...extra });
const context = (title, texts) => prepareContext(point(title, texts.map(text => ({ text }))));

test('difficulty is an optional strict integer and omitted legacy request digests retain their shape', () => {
  for (const difficulty of [1, 2, 3, 4]) assert.equal(parse('quizStart', options({ difficulty })).difficulty, difficulty);
  for (const difficulty of [null, true, '2', 0, 5, 1.5]) assert.throws(() => parse('quizPreview', { difficulty }), /invalid_request/);
  assert.equal('difficulty' in parse('quizPreview', {}), false);
});

test('four hints are nested, hide whole-target interiors at level3, and never reveal short answers', () => {
  assert.deepEqual([1, 2, 3, 4].map(level => spellingHint('apple', level)), ['AP_LE', 'A__LE', 'A___E', '_____']);
  assert.equal(spellingHint('expression', 3), 'E________N');
  assert.deepEqual([1, 2, 3, 4].map(level => spellingHint('put it off', level)),
    ['PUT __ OFF', 'PU_ __ _FF', 'P__ __ __F', '___ __ ___']);
  for (const title of ['expression', 'put it off', 'a', 'it', 'ápple']) {
    let previous = [];
    for (const level of [1, 2, 3, 4]) {
      const hint = [...spellingHint(title, level)], hidden = hint.flatMap((char, index) => char === '_' ? [index] : []);
      assert.ok(hidden.length > 0); assert.ok(previous.every(index => hidden.includes(index))); previous = hidden;
    }
  }
  assert.equal(spellingHint('ápple', 1), 'ÁP_LE');
  assert.equal(spellingHint('a', 3), '_'); assert.equal(spellingHint('it', 3), 'I_');
});

test('contexts use the shortest bounded actual matching example and mask all exact occurrences', () => {
  assert.equal(context('apple', ['I would like an apple after lunch.', 'I ate an APPLE.']), 'I ate an ____.');
  assert.equal(context('apple', ['An apple and another APPLE are on the table.']), 'An ____ and another ____ are on the table.');
  assert.equal(context('apple', ['I like pineapple and apples.']), null);
  assert.equal(context('put it off', ['We put  it\toff until tomorrow.']), 'We ____ until tomorrow.');
  assert.equal(context('Straße', ['I walked down STRASSE this morning.']), 'I walked down ____ this morning.');
  assert.equal(context('ﬃ', ['The FFI is a typographic ligature.']), 'The ____ is a typographic ligature.');
  assert.equal(context('苹果', ['我今天吃了苹果，也买了苹果。']), '我今天吃了____,也买了____。');
  assert.equal(context("Don't cut me off.", ["Don't cut me off."]), null);
  assert.equal(context("Don't cut me off.", ['My manager said "Don\'t cut me off." during the call.']),
    'My manager said "____" during the call.');
  assert.equal(context('a', ['I chose a small room.']), 'I chose ____ small room.');
  for (const title of ['---', '😀', '_']) assert.equal(context(title, [`We used ${title} today.`]), null);
  assert.equal(context('apple', ['An apple is here ____ already.']), null);
  assert.equal(context('apple', ['An apple is here. ' + 'x'.repeat(MAX_QUIZ_CONTEXT_LENGTH)]), null);
  assert.equal(context('apple', []), null);
});

const url = process.env.TEST_DATABASE_URL;
async function fixture(t, { legacy = false } = {}) {
  const schema = `quiz_context_${randomUUID().replaceAll('-', '')}`, admin = createPool(url);
  await admin.query(`CREATE SCHEMA ${schema}`);
  const pool = createPool(url, { options: `-c search_path=${schema}` });
  t.after(async () => { await pool.end(); await admin.query(`DROP SCHEMA ${schema} CASCADE`); await admin.end(); });
  if (legacy) for (const name of ['0001_remote_storage', '0002_desktop_imports', '0003_lightweight_capture',
    '0004_activity_events', '0005_point_favorite', '0006_point_views', '0007_quiz', '0008_quiz_attempts',
    '0009_quiz_lifecycle', '0010_quiz_review', '0011_feedback_contact'])
    await pool.query(await readFile(new URL(`../migrations/${name}.sql`, import.meta.url), 'utf8'));
  else await migrate(pool);
  const repo = new Repository(pool, { issuer: 'https://quiz-context.example/', subject: 'alice' });
  const other = new Repository(pool, { issuer: 'https://quiz-context.example/', subject: 'bob' });
  const save = async (title = 'apple', examples, patch = {}) => (await repo.save(randomUUID(), [{ ...point(title, examples), ...patch }])).results[0].id;
  return { repo, other, pool, save };
}
const dbtest = (name, run) => test(name, { skip: !url, timeout: 20000 }, run);

dbtest('difficulty rounds return only server-interpolated actual context, with no expected answer or translation before submission', async t => {
  const f = await fixture(t), id = await f.save(), before = await f.repo.versions();
  for (const difficulty of [1, 2, 3, 4]) {
    const reply = await f.repo.quiz_start(options({ difficulty })), session = reply.session;
    assert.equal(session.difficulty, difficulty); assert.equal(session.total, 1);
    assert.equal(session.question.prompt.context, `I ate an ${spellingHint('apple', difficulty)}.`);
    assert.equal(session.question.prompt.spelling_hint, spellingHint('apple', difficulty));
    assert.ok([...session.question.prompt.context].length <= MAX_QUIZ_CONTEXT_LENGTH);
    assert.equal(session.feedback, null); assert.equal(JSON.stringify(session).toLowerCase().includes('apple'), false);
    assert.equal(JSON.stringify(session.question).includes('translation'), false); assert.equal('context_source' in session.question, false);
    assert.equal((await f.other.quiz_read(session.id)).status, 'not_found');
    assert.equal((await f.other.quiz_answer(session.id, { question_id: session.question.id, request_id: randomUUID(), answer: 'apple' })).status, 'not_found');
  }
  assert.deepEqual(await f.repo.versions(), before);
  assert.equal((await f.pool.query('SELECT COUNT(*)::integer n FROM lm_encounters WHERE point_id=$1', [id])).rows[0].n, 1);
});

dbtest('context-unavailable records are honest and stable, while stale snapshots alone are preparing until bounded repair', async t => {
  const f = await fixture(t), ready = await f.save(), unavailable = await f.save('pear', [
    { text: 'They cooked some pears.' }, { text: 'This fruit is juicy.' }]);
  const before = (await f.pool.query('SELECT * FROM lm_quiz_materials ORDER BY point_id')).rows;
  assert.deepEqual(await f.repo.quiz_preview(options()), { eligible_count: 2, ready_count: 1, preparing_count: 0,
    context_unavailable_count: 1, audio_available: true });
  assert.deepEqual((await f.pool.query('SELECT * FROM lm_quiz_materials ORDER BY point_id')).rows, before);
  assert.equal((await f.repo.quiz_preview({})).ready_count, 2); assert.equal('context_unavailable_count' in await f.repo.quiz_preview({}), false);
  const empty = await f.repo.quiz_start(options({ scope: { scene: 'Context pear' } }));
  assert.equal(empty.session.status, 'empty'); assert.equal(empty.session.difficulty, 2); assert.equal(empty.session.question, null);
  await f.pool.query('UPDATE lm_points SET examples=$2::jsonb WHERE id=$1', [unavailable, JSON.stringify([{ text: 'I ate a pear.' }])]);
  const stale = await f.repo.quiz_preview(options()); assert.equal(stale.preparing_count, 1); assert.equal(stale.context_unavailable_count, 0);
  assert.equal(await prepareQuizBatch(f.pool, { limit: 1 }), 1); assert.equal(await prepareQuizBatch(f.pool, { limit: 1 }), 0);
  assert.equal((await f.repo.quiz_preview(options())).ready_count, 2);
  await f.repo.update(ready, { meaning: null, explanation: null });
  assert.equal((await f.repo.quiz_preview(options())).ready_count, 2, 'actual examples suffice even before a usable definition');
});

dbtest('new difficulty is part of start idempotency while omitted legacy requests keep compatible prompts and retries', async t => {
  const f = await fixture(t); await f.save();
  const request = options(), first = await f.repo.quiz_start(request);
  assert.deepEqual(await f.repo.quiz_start(request), first);
  assert.equal((await f.repo.quiz_start({ ...request, difficulty: 3 })).error, 'request_id_conflict');
  const legacy = options(); delete legacy.difficulty;
  const old = await f.repo.quiz_start(legacy);
  assert.equal('difficulty' in old.session, false); assert.equal('context' in old.session.question.prompt, false);
  assert.equal('spelling_hint' in old.session.question.prompt, false); assert.deepEqual(await f.repo.quiz_start(legacy), old);
});

dbtest('contextual expression audio is bound to saved example snapshots and stale examples cannot be answered or heard', async t => {
  const f = await fixture(t), id = await f.save('put it off', [{ text: 'We should put it off until tomorrow.' }, { text: 'Please put it off now.' }], { kind: 'expression' });
  const session = (await f.repo.quiz_start(options({ mode: 'audio', difficulty: 3 }))).session;
  assert.equal(session.question.prompt.context, 'Please P__ __ __F now.');
  assert.equal((await f.repo.quiz_audio_point(session.id, session.question.id)).record.note_title, 'put it off');
  await f.repo.update(id, { examples: [{ text: 'We put it off yesterday.' }] });
  assert.equal((await f.repo.quiz_audio_point(session.id, session.question.id)).error, 'stale_question');
  assert.equal((await f.repo.quiz_answer(session.id, { question_id: session.question.id, request_id: randomUUID(), answer: 'put it off' })).error, 'stale_question');
  assert.equal((await f.pool.query('SELECT COUNT(*)::integer n FROM lm_quiz_attempts')).rows[0].n, 0);
  assert.equal((await f.pool.query('SELECT completed_at FROM lm_quiz_sessions WHERE id=$1', [session.id])).rows[0].completed_at, null);
});

dbtest('actual contextual results retain independent history after examples change and completion excludes stale future contexts', async t => {
  const f = await fixture(t); await f.save('apple'); await f.save('pear');
  const session = (await f.repo.quiz_start(options({ count: 2 }))).session;
  const rows = (await f.pool.query('SELECT id,point_id,expected_answer FROM lm_quiz_questions WHERE session_id=$1 ORDER BY ordinal', [session.id])).rows;
  await f.repo.update(rows[1].point_id, { examples: [] });
  const answer = { question_id: rows[0].id, request_id: randomUUID(), answer_kind: 'unknown' };
  const accepted = await f.repo.quiz_answer(session.id, answer);
  assert.equal(accepted.session.feedback.outcome, 'unknown'); assert.equal(accepted.newly_accepted, true);
  const completion = (await f.pool.query('SELECT completed_at,completed_question_count FROM lm_quiz_sessions WHERE id=$1', [session.id])).rows[0];
  assert.ok(completion.completed_at); assert.equal(completion.completed_question_count, 1);
  await f.repo.update(rows[0].point_id, { examples: [] });
  assert.equal((await f.repo.quiz_read(session.id)).session.question, null);
  assert.equal((await f.pool.query('SELECT COUNT(*)::integer n FROM lm_quiz_attempts')).rows[0].n, 1);
  assert.equal((await f.pool.query('SELECT COUNT(*)::integer n FROM lm_quiz_review_items')).rows[0].n, 1);
  assert.equal((await f.repo.quiz_answer(session.id, answer)).newly_accepted, false);
});

dbtest('literal replacement metacharacters in an actual target never expand the surrounding sentence', async t => {
  const f = await fixture(t); await f.save('a$&b', [{ text: 'We say a$&b today.' }, { text: 'They say a$&b very often.' }]);
  const session = (await f.repo.quiz_start(options({ difficulty: 1 }))).session;
  assert.equal(session.question.prompt.spelling_hint, 'A$&_'); assert.equal(session.question.prompt.context, 'We say A$&_ today.');
});

dbtest('every cue mode retains required masked context and actual unknown/correct results keep missed-review semantics', async t => {
  const f = await fixture(t); await f.save();
  for (const mode of ['random', 'image', 'audio', 'meaning', 'combined']) {
    const session = (await f.repo.quiz_start(options({ mode, ...(mode === 'combined' ? { modes: ['audio', 'meaning'] } : {}) }))).session;
    assert.equal(session.question.prompt.context, 'I ate an A__LE.');
    assert.equal(JSON.stringify(session).toLowerCase().includes('apple'), false);
  }
  const unknown = (await f.repo.quiz_start(options())).session;
  await f.repo.quiz_answer(unknown.id, { question_id: unknown.question.id, request_id: randomUUID(), answer_kind: 'unknown' });
  assert.equal((await f.repo.quiz_preview({ ...options(), scope: { review: 'missed' } })).ready_count, 1);
  const correct = (await f.repo.quiz_start(options({ scope: { review: 'missed' }, difficulty: 4 }))).session;
  const answer = { question_id: correct.question.id, request_id: randomUUID(), answer: 'APPLE' };
  assert.equal((await f.repo.quiz_answer(correct.id, answer)).session.feedback.outcome, 'correct');
  assert.equal((await f.repo.quiz_answer(correct.id, answer)).newly_accepted, false);
  assert.equal((await f.repo.quiz_preview({ ...options(), scope: { review: 'missed' } })).eligible_count, 0);
  assert.deepEqual((await f.pool.query('SELECT outcome FROM lm_quiz_attempts ORDER BY id')).rows.map(row => row.outcome), ['unknown', 'correct']);
  assert.equal((await f.pool.query('SELECT COUNT(*)::integer n FROM lm_encounters')).rows[0].n, 1);
});

dbtest('0011 upgrade prepares context in a bounded worker, preserves legacy answers, and supports explicit rollback/re-upgrade', async t => {
  const f = await fixture(t, { legacy: true }), id = await f.save();
  const old = (await f.pool.query('SELECT * FROM lm_quiz_materials WHERE point_id=$1', [id])).rows[0];
  const migrations = await Promise.all([migrate(f.pool), migrate(f.pool)]);
  assert.deepEqual(migrations.map(reply => reply.status).sort(), ['current', 'migrated']); assert.equal(await checkSchema(f.pool), true);
  assert.equal((await f.repo.quiz_preview({})).ready_count, 1);
  assert.equal((await f.repo.quiz_preview(options())).preparing_count, 1);
  assert.equal(await prepareQuizBatch(f.pool, { limit: 1 }), 1);
  const prepared = (await f.pool.query('SELECT * FROM lm_quiz_materials WHERE point_id=$1', [id])).rows[0];
  assert.equal(prepared.version, old.version); assert.deepEqual(prepared.source, old.source); assert.equal(prepared.meaning, old.meaning);
  const round = (await f.repo.quiz_start(options())).session;
  await f.repo.quiz_answer(round.id, { question_id: round.question.id, request_id: randomUUID(), answer_kind: 'unknown' });
  const attempts = (await f.pool.query('SELECT * FROM lm_quiz_attempts')).rows;
  await f.pool.query(await readFile(new URL('../migrations/rollback/0012_quiz_context.sql', import.meta.url), 'utf8'));
  assert.equal((await f.pool.query('SELECT revision FROM lm_node_migrations')).rows[0].revision, '0011_feedback_contact');
  assert.deepEqual((await f.pool.query('SELECT * FROM lm_quiz_attempts')).rows, attempts);
  assert.equal((await f.pool.query('SELECT state FROM lm_quiz_sessions WHERE id=$1', [round.id])).rows[0].state, 'complete');
  assert.equal((await migrate(f.pool)).node_revision, NODE_SCHEMA_REVISION); assert.equal(await checkSchema(f.pool), true);
  await f.pool.query('ALTER TABLE lm_quiz_questions RENAME COLUMN context_source TO missing_context_source'); assert.equal(await checkSchema(f.pool), false);
});

dbtest('0011 migration refuses partial context columns without changing source records or schema head', async t => {
  const f = await fixture(t, { legacy: true }), id = await f.save();
  const before = (await f.repo.get_point(id)).record;
  await f.pool.query('ALTER TABLE lm_quiz_materials ADD COLUMN context TEXT');
  await assert.rejects(migrate(f.pool), /Unversioned quiz context columns/);
  assert.equal((await f.pool.query('SELECT revision FROM lm_node_migrations')).rows[0].revision, '0011_feedback_contact');
  assert.deepEqual((await f.repo.get_point(id)).record, before);
});

/** Prepared clues and durable, tenant-bound quiz rounds. No model runs on a quiz request. */
import { randomInt, randomUUID } from 'node:crypto';
import { encode, fingerprint, normalized } from './parity.js';
import { parse } from './schemas.js';

export const QUIZ_MATERIAL_VERSION = 1;
export const QUIZ_CONTEXT_VERSION = 1;
export const MAX_QUIZ_CONTEXT_LENGTH = 320;
export const QUIZ_OUTCOME_RANKS = Object.freeze({ unknown: 0, incorrect: 1, correct: 2 });
const CUES = ['image', 'audio', 'meaning'];
const QUIZ_KINDS = ['word', 'expression'];
const json = value => JSON.stringify(value);
export const quizSource = point => Object.fromEntries(['kind', 'language', 'title', 'meaning', 'explanation', 'note']
  .map(key => [key, point[key] ?? null]));
const sourceSql = `jsonb_build_object('kind',p.kind,'language',p.language,'title',p.title,
  'meaning',p.meaning,'explanation',p.explanation,'note',p.note)`;
const graphemes = new Intl.Segmenter('und', { granularity: 'grapheme' });
const escaped = value => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Map full Unicode casefold matches back to their original display spans. */
function foldedSpans(source) {
  let text = '', pending = null;
  const spans = [];
  for (let start = 0; start < source.length;) {
    const char = String.fromCodePoint(source.codePointAt(start)), end = start + char.length, folded = normalized(char);
    if (!folded) pending = pending ? { start: pending.start, end } : { start, end };
    else {
      if (pending && text) { text += ' '; spans.push(pending); }
      pending = null;
      text += folded;
      for (let index = 0; index < folded.length; index++) spans.push({ start, end });
    }
    start = end;
  }
  return { text, spans };
}

/** Only actual saved sentences containing the exact target can become cloze cues. */
export function prepareContext(point) {
  if (!QUIZ_KINDS.includes(point.kind)) return null;
  const target = normalized(String(point.title ?? ''));
  if (!target || !/[\p{L}\p{N}]/u.test(target)) return null;
  const unspaced = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u.test(target);
  const literal = escaped(target), pattern = new RegExp(unspaced ? literal : `(?<![\\p{L}\\p{N}_])${literal}(?![\\p{L}\\p{N}_])`, 'gu');
  const candidates = (Array.isArray(point.examples) ? point.examples : [])
    .filter(example => typeof example?.text === 'string').map(example => example.text.normalize('NFKC').trim())
    .filter(source => source && !source.includes('____') && [...source].length <= MAX_QUIZ_CONTEXT_LENGTH)
    .sort((left, right) => [...left].length - [...right].length);
  for (const source of candidates) {
    pattern.lastIndex = 0;
    const folded = foldedSpans(source), matches = [...folded.text.matchAll(pattern)];
    if (!matches.length) continue;
    let masked = source;
    for (const match of matches.reverse()) {
      const start = folded.spans[match.index].start, end = folded.spans[match.index + match[0].length - 1].end;
      masked = masked.slice(0, start) + '____' + masked.slice(end);
    }
    // Do not turn a whole saved utterance into an unanswerable empty mask.
    if (masked.replaceAll('____', '').replace(/[^\p{L}\p{N}]/gu, '').length < 2) continue;
    if ([...masked.replaceAll('____', () => spellingHint(point.title, 1))].length > MAX_QUIZ_CONTEXT_LENGTH) continue;
    pattern.lastIndex = 0;
    if (pattern.test(normalized(masked))) continue;
    return masked;
  }
  return null;
}

/** Nested masking preserves word boundaries; level 3 keeps the target's ends. */
export function spellingHint(title, difficulty) {
  const text = String(title).normalize('NFKC').trim().replace(/\s+/gu, ' ');
  const chars = [...graphemes.segment(text)].map(part => part.segment);
  let indices = chars.flatMap((char, index) => /[\p{L}\p{N}\p{Extended_Pictographic}]/u.test(char) ? [index] : []);
  if (!indices.length) indices = chars.flatMap((char, index) => /\s/u.test(char) ? [] : [index]);
  const interior = indices.length > 2 ? indices.slice(1, -1) : indices.slice(-1);
  const center = Math.floor(interior.length / 2), order = [center];
  for (let distance = 1; order.length < interior.length; distance++) {
    if (center - distance >= 0) order.push(center - distance);
    if (center + distance < interior.length) order.push(center + distance);
  }
  const count = difficulty === 3 ? interior.length : Math.max(1, Math.ceil(interior.length * (difficulty === 1 ? .25 : .6)));
  const hidden = new Set(difficulty === 4 ? indices : order.slice(0, count).map(index => interior[index]));
  return chars.map((char, index) => hidden.has(index) ? '_' : char.toUpperCase()).join('');
}

export function prepareClue(point) {
  if (!QUIZ_KINDS.includes(point.kind)) return null;
  const target = String(point.title ?? '').normalize('NFKC').trim();
  if (!target) return null;
  const escaped = target.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/\s+/g, '\\s+');
  // CJK words are commonly embedded in a sentence without whitespace. Requiring
  // Latin-style word boundaries there would leave the answer visible.
  const unspaced = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u.test(target);
  const pattern = new RegExp(unspaced ? escaped : `(?<![\\p{L}\\p{N}_])${escaped}(?![\\p{L}\\p{N}_])`, 'giu');
  const foldedTarget = normalized(target).replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/\s+/g, '\\s+');
  const foldedLeak = new RegExp(unspaced ? foldedTarget : `(?<![\\p{L}\\p{N}_])${foldedTarget}(?![\\p{L}\\p{N}_])`, 'u');
  for (const value of [point.meaning, point.explanation]) {
    if (typeof value !== 'string' || !value.trim()) continue;
    const clue = [...value.normalize('NFKC').replace(pattern, '____').trim()].slice(0, 2000).join('');
    // JS /iu is not full Unicode casefold (for example Straße/STRASSE).
    // Fall back to another saved definition rather than leak a matching answer.
    if (foldedLeak.test(normalized(clue))) continue;
    // An empty mask is not a usable image/definition question.
    if (clue.replaceAll('____', '').replace(/[^\p{L}\p{N}]/gu, '').length >= 2) return clue;
  }
  return null;
}

export async function prepareQuizMaterial(client, tenantId, point, { contextAvailable = true } = {}) {
  if (!QUIZ_KINDS.includes(point.kind)) return;
  const clue = prepareClue(point);
  await client.query(`INSERT INTO lm_quiz_materials(tenant_id,point_id,version,source,state,meaning)
    VALUES($1,$2,$3,$4::jsonb,$5,$6) ON CONFLICT(tenant_id,point_id) DO UPDATE
    SET version=EXCLUDED.version,source=EXCLUDED.source,state=EXCLUDED.state,
      meaning=EXCLUDED.meaning,prepared_at=CURRENT_TIMESTAMP`,
  [tenantId, point.id, QUIZ_MATERIAL_VERSION, json(quizSource(point)), clue ? 'ready' : 'pending', clue ?? '']);
  if (contextAvailable) await client.query(`UPDATE lm_quiz_materials SET context_version=$3,context_source=$4::jsonb,context=$5
    WHERE tenant_id=$1 AND point_id=$2`, [tenantId, point.id, QUIZ_CONTEXT_VERSION, json(point.examples ?? []), prepareContext(point)]);
}

/** Bounded background backfill also repairs imports that bypassed persistPoint. */
export async function prepareQuizBatch(pool, { limit = 25 } = {}) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    // Lock ordering matches every point edit/capture: tenant, then child rows.
    const tenant = (await client.query(`SELECT t.id FROM lm_tenants t WHERE EXISTS (
      SELECT 1 FROM lm_points p LEFT JOIN lm_quiz_materials m ON m.tenant_id=p.tenant_id AND m.point_id=p.id
      WHERE p.tenant_id=t.id AND p.kind IN ('word','expression') AND (m.point_id IS NULL OR m.version<>$1 OR m.source<>${sourceSql}
        OR m.context_version<>$2 OR m.context_source IS DISTINCT FROM p.examples))
      ORDER BY t.id FOR UPDATE OF t SKIP LOCKED LIMIT 1`, [QUIZ_MATERIAL_VERSION, QUIZ_CONTEXT_VERSION])).rows[0];
    if (!tenant) { await client.query('COMMIT'); return 0; }
    const points = (await client.query(`SELECT p.* FROM lm_points p LEFT JOIN lm_quiz_materials m
      ON m.tenant_id=p.tenant_id AND m.point_id=p.id WHERE p.tenant_id=$1 AND p.kind IN ('word','expression')
      AND (m.point_id IS NULL OR m.version<>$2 OR m.source<>${sourceSql}
        OR m.context_version<>$3 OR m.context_source IS DISTINCT FROM p.examples) ORDER BY p.id LIMIT $4`,
    [tenant.id, QUIZ_MATERIAL_VERSION, QUIZ_CONTEXT_VERSION, limit])).rows;
    for (const point of points) await prepareQuizMaterial(client, tenant.id, point);
    await client.query('COMMIT');
    return points.length;
  } catch (error) { await client.query('ROLLBACK').catch(() => {}); throw error; }
  finally { client.release(); }
}

export function startQuizWorker({ pool, logger = console, pollMs = 2000 }) {
  let closed = false, timer, wake;
  const loop = (async () => {
    while (!closed) {
      try { if (await prepareQuizBatch(pool)) continue; }
      catch { logger.error('quiz_preparation_failed'); }
      if (!closed) await new Promise(resolve => { wake = resolve; timer = setTimeout(resolve, pollMs); timer.unref(); });
    }
  })();
  return { async close() { closed = true; clearTimeout(timer); wake?.(); await loop; } };
}

function scopeFilter(repository, options) {
  const filter = repository.filters({ ...options.scope, include_variants: true });
  const { clauses, add } = filter;
  clauses.push(`p.kind=ANY(${add(options.scope.kinds ?? QUIZ_KINDS)}::text[])`);
  if (options.scope.review === 'missed') clauses.push(`EXISTS(SELECT 1 FROM lm_quiz_review_items ri
    WHERE ri.tenant_id=p.tenant_id AND ri.point_id=p.id)`);
  if (options.scope.start_at) clauses.push(`p.created_at>=${add(options.scope.start_at)}::timestamptz`);
  if (options.scope.end_at) clauses.push(`p.created_at<${add(options.scope.end_at)}::timestamptz`);
  return filter;
}
const readySql = `m.state='ready' AND m.version=${QUIZ_MATERIAL_VERSION} AND m.source=${sourceSql}`;
const currentContextSql = `m.version=${QUIZ_MATERIAL_VERSION} AND m.source=${sourceSql}
  AND m.context_version=${QUIZ_CONTEXT_VERSION} AND m.context_source=p.examples`;
const contextReadySql = `(${currentContextSql}) AND m.context IS NOT NULL`;
const readinessSql = options => options.difficulty === undefined ? readySql : contextReadySql;
function needsAudio(options) {
  const modes = options.modes ?? CUES;
  return options.mode === 'audio' || (options.mode === 'combined' && modes.includes('audio'))
    || (options.mode === 'random' && modes.length === 1 && modes[0] === 'audio');
}
function audioCondition(filter, { audioAvailable = true, audioLanguages = null } = {}) {
  if (!audioAvailable) return 'FALSE';
  return audioLanguages === null ? 'TRUE' : `split_part(p.language,'-',1)=ANY(${filter.add(audioLanguages)}::text[])`;
}
async function counts(repository, client, options, audioOptions = {}) {
  const filter = scopeFilter(repository, options), { clauses, values } = filter;
  const audio = audioCondition(filter, audioOptions), usable = needsAudio(options) ? audio : 'TRUE';
  const ready = readinessSql(options), current = options.difficulty === undefined ? readySql : currentContextSql;
  const row = (await client.query(`SELECT COUNT(*)::integer AS eligible_count,
    COUNT(*) FILTER (WHERE ${ready} AND ${usable})::integer AS ready_count,
    COUNT(*) FILTER (WHERE NOT COALESCE((${current}),false) AND ${usable})::integer AS preparing_count,
    ${options.difficulty === undefined ? '' : `COUNT(*) FILTER (WHERE (${currentContextSql}) AND m.context IS NULL AND ${usable})::integer AS context_unavailable_count,`}
    (COUNT(*) FILTER (WHERE ${audio})>0) AS audio_available
    FROM lm_points p LEFT JOIN lm_quiz_materials m ON m.tenant_id=p.tenant_id AND m.point_id=p.id
    WHERE ${clauses.join(' AND ')}`, values)).rows[0];
  return row;
}

function availableModes(options, audioAvailable) {
  const modes = options.mode === 'random' || options.mode === 'combined' ? options.modes ?? CUES : [options.mode];
  if (!audioAvailable && modes.includes('audio') && options.mode !== 'random') return null;
  return modes.filter(mode => audioAvailable || mode !== 'audio');
}
function promptFor(modes, material, difficulty) {
  const prompt = {};
  if (difficulty !== undefined) {
    prompt.spelling_hint = spellingHint(material.title, difficulty);
    prompt.context = material.context.replaceAll('____', () => prompt.spelling_hint);
  }
  if (modes.includes('meaning') || modes.includes('image')) prompt.meaning = material.meaning;
  if (modes.includes('image')) prompt.image = { status: 'placeholder', alt: 'Image unavailable' };
  return prompt;
}
const failed = error => ({ status: 'failed', error });
async function findSession(repository, client, sessionId) {
  return (await client.query('SELECT * FROM lm_quiz_sessions WHERE tenant_id=$1 AND id=$2 FOR UPDATE',
    [repository.tenantId, sessionId])).rows[0];
}

async function currentQuestion(repository, client, session) {
  if (session.state !== 'active') return null;
  for (;;) {
    const question = (await client.query(`SELECT * FROM lm_quiz_questions WHERE tenant_id=$1 AND session_id=$2
      AND ordinal>=$3 AND NOT advanced AND NOT skipped ORDER BY ordinal LIMIT 1`,
    [repository.tenantId, session.id, session.position])).rows[0];
    if (!question) {
      session.state = 'complete';
      await client.query("UPDATE lm_quiz_sessions SET state='complete',updated_at=CURRENT_TIMESTAMP WHERE tenant_id=$1 AND id=$2",
        [repository.tenantId, session.id]);
      return null;
    }
    const point = await repository.point(client, question.point_id);
    if (point && encode(quizSource(point)) === encode(question.source)
        && (question.context_source == null || encode(point.examples) === encode(question.context_source))) return question;
    // Never play a changed title against an old answer, nor expose deleted content.
    await client.query(`UPDATE lm_quiz_questions SET skipped=true,prompt='{}',expected_answer='',answer_value=NULL,
      answer_correct=NULL,answer_kind=NULL,answer_request_id=NULL,answer_fingerprint=NULL,answered_at=NULL WHERE tenant_id=$1 AND id=$2`,
    [repository.tenantId, question.id]);
    session.position = question.ordinal + 1;
    await client.query('UPDATE lm_quiz_sessions SET position=$3,updated_at=CURRENT_TIMESTAMP WHERE tenant_id=$1 AND id=$2',
      [repository.tenantId, session.id, session.position]);
  }
}
async function totals(repository, client, sessionId) {
  return (await client.query(`SELECT COUNT(*) FILTER (WHERE NOT q.skipped)::integer AS total,
    COUNT(a.id) FILTER (WHERE NOT q.skipped)::integer AS answered,
    COUNT(*) FILTER (WHERE a.outcome='correct' AND NOT q.skipped)::integer AS correct,
    COUNT(*) FILTER (WHERE a.outcome='incorrect' AND NOT q.skipped)::integer AS incorrect,
    COUNT(*) FILTER (WHERE a.outcome='unknown' AND NOT q.skipped)::integer AS unknown,
    COUNT(*) FILTER (WHERE q.skipped)::integer AS skipped FROM lm_quiz_questions q
    LEFT JOIN lm_quiz_attempts a ON a.tenant_id=q.tenant_id AND a.question_id=q.id
    WHERE q.tenant_id=$1 AND q.session_id=$2`,
  [repository.tenantId, sessionId])).rows[0];
}
async function wordStats(repository, client, pointId) {
  return (await client.query(`SELECT counts.*,latest.outcome AS last_outcome,latest.knowledge_rank AS last_knowledge_rank
    FROM (SELECT COUNT(*)::integer AS attempts,
      COUNT(*) FILTER (WHERE outcome='correct')::integer AS correct_count,
      COUNT(*) FILTER (WHERE outcome='incorrect')::integer AS incorrect_count,
      COUNT(*) FILTER (WHERE outcome='unknown')::integer AS unknown_count
      FROM lm_quiz_attempts WHERE tenant_id=$1 AND point_id=$2) counts
    LEFT JOIN LATERAL (SELECT outcome,knowledge_rank FROM lm_quiz_attempts WHERE tenant_id=$1 AND point_id=$2
      ORDER BY attempted_at DESC,id DESC LIMIT 1) latest ON true`, [repository.tenantId, pointId])).rows[0];
}
async function sessionResponse(repository, client, session, { newlyAccepted = false } = {}) {
  const question = await currentQuestion(repository, client, session);
  const result = { id: session.id, status: session.state,
    phase: question ? question.answered_at ? 'feedback' : 'question' : 'complete',
    mode: session.options.mode, modes: session.options.modes ?? CUES, count: session.options.count,
    ...(session.options.difficulty !== undefined ? { difficulty: session.options.difficulty } : {}),
    ...await totals(repository, client, session.id), question: null, feedback: null };
  if (question) {
    result.question = { id: question.id, mode: question.mode, modes: question.modes, prompt: question.prompt,
      ...(question.modes.includes('audio') ? { record_id: question.point_id, language: question.source?.language ?? null } : {}) };
    if (question.answered_at) {
      const attempt = (await client.query(`SELECT answer_kind,answer,outcome,knowledge_rank FROM lm_quiz_attempts
        WHERE tenant_id=$1 AND question_id=$2`, [repository.tenantId, question.id])).rows[0];
      // Migration preserves definite old typed answers; retain compatible
      // feedback for an older stored round without inventing an unknown result.
      const answerKind = attempt?.answer_kind ?? question.answer_kind ?? 'typed';
      const outcome = attempt?.outcome ?? (question.answer_correct ? 'correct' : 'incorrect');
      result.feedback = { correct: outcome === 'correct', outcome, answer_kind: answerKind,
        knowledge_rank: attempt?.knowledge_rank ?? QUIZ_OUTCOME_RANKS[outcome],
        answer: answerKind === 'unknown' ? null : attempt?.answer ?? question.answer_value,
        expected_answer: question.expected_answer, word_stats: await wordStats(repository, client, question.point_id) };
      if (outcome !== 'correct') {
        const point = await repository.point(client, question.point_id);
        // Only actual saved examples become feedback. These fields never enter
        // an unanswered prompt, and examples changing alone are safe to reread.
        result.feedback.meaning = point.meaning || point.explanation || '';
        result.feedback.examples = (Array.isArray(point.examples) ? point.examples : [])
          .filter(example => example && typeof example.text === 'string' && example.text.trim()).slice(0, 2)
          .map(example => ({ text: example.text,
            ...(typeof example.translation === 'string' && example.translation.trim() ? { translation: example.translation } : {}) }));
      }
    }
  }
  return { session: result, newly_accepted: newlyAccepted };
}

export async function quizPreview(repository, input = {}, { audioAvailable = true, audioLanguages = null } = {}) {
  const options = parse('quizPreview', input);
  return repository.transaction(false, async (client, tenant) => {
    if (!tenant) return { eligible_count: 0, ready_count: 0, preparing_count: 0, audio_available: false,
      ...(options.difficulty !== undefined ? { context_unavailable_count: 0 } : {}) };
    return counts(repository, client, options, { audioAvailable, audioLanguages });
  }, { ensureTenant: false });
}

export async function quizStart(repository, input, { audioAvailable = true, audioLanguages = null } = {}) {
  const { request_id: requestId, ...options } = parse('quizStart', input);
  const digest = fingerprint(options);
  return repository.transaction(true, async client => {
    const existing = (await client.query('SELECT * FROM lm_quiz_sessions WHERE tenant_id=$1 AND request_id=$2 FOR UPDATE',
      [repository.tenantId, requestId])).rows[0];
    if (existing && existing.fingerprint !== digest) return failed('request_id_conflict');
    if (existing && existing.state !== 'preparing') return sessionResponse(repository, client, existing);
    const modes = availableModes(options, audioAvailable);
    if (!modes?.length) return failed('quiz_audio_unavailable');
    const scope = scopeFilter(repository, options);
    const { clauses, values, add } = scope;
    if (needsAudio(options)) clauses.push(audioCondition(scope, { audioAvailable, audioLanguages }));
    const rows = (await client.query(`SELECT p.*,m.meaning AS quiz_meaning,m.source AS quiz_source,
      m.context AS quiz_context,m.context_source AS quiz_context_source FROM lm_points p
      JOIN lm_quiz_materials m ON m.tenant_id=p.tenant_id AND m.point_id=p.id WHERE ${clauses.join(' AND ')}
      AND ${readinessSql(options)} ORDER BY random() LIMIT ${add(options.count)}`, values)).rows;
    const matched = rows.length ? null : await counts(repository, client, options, { audioAvailable, audioLanguages });
    const state = rows.length ? 'active' : matched.preparing_count ? 'preparing' : 'empty';
    // A fresh round replaces the previous one even when a close request never
    // reached the server. Keep actual responses and independently proven wins.
    await client.query(`UPDATE lm_quiz_sessions SET state=CASE WHEN completed_at IS NOT NULL THEN 'complete' ELSE 'abandoned' END,
      updated_at=CURRENT_TIMESTAMP WHERE tenant_id=$1 AND state IN ('active','preparing')${existing ? ' AND id<>$2' : ''}`,
    [repository.tenantId, ...(existing ? [existing.id] : [])]);
    const session = existing ?? (await client.query(`INSERT INTO lm_quiz_sessions(id,tenant_id,request_id,fingerprint,options,state)
      VALUES($1,$2,$3,$4,$5::jsonb,$6) RETURNING *`,
    [randomUUID(), repository.tenantId, requestId, digest, json(options), state])).rows[0];
    if (existing) {
      session.state = state;
      await client.query('UPDATE lm_quiz_sessions SET state=$3,updated_at=CURRENT_TIMESTAMP WHERE tenant_id=$1 AND id=$2',
        [repository.tenantId, session.id, state]);
    }
    for (const [ordinal, point] of rows.entries()) {
      const possible = modes.filter(mode => mode !== 'audio' || audioLanguages === null || audioLanguages.includes(point.language.split('-')[0]));
      const selected = options.mode === 'random' ? [possible[randomInt(possible.length)]] : modes;
      const mode = options.mode === 'combined' ? 'combined' : selected[0];
      const prompt = promptFor(selected, { meaning: point.quiz_meaning, context: point.quiz_context, title: point.title }, options.difficulty);
      await client.query(`INSERT INTO lm_quiz_questions(id,tenant_id,session_id,point_id,ordinal,source,mode,modes,prompt,expected_answer,context_source)
        VALUES($1,$2,$3,$4,$5,$6::jsonb,$7,$8::jsonb,$9::jsonb,$10,$11::jsonb)`,
      [randomUUID(), repository.tenantId, session.id, point.id, ordinal, json(point.quiz_source), mode, json(selected), json(prompt), point.title,
        options.difficulty === undefined ? null : json(point.quiz_context_source)]);
    }
    return sessionResponse(repository, client, session);
  });
}

export async function quizRead(repository, sessionId) {
  sessionId = parse('quizSessionId', sessionId);
  return repository.transaction(true, async client => {
    const session = await findSession(repository, client, sessionId);
    return session ? sessionResponse(repository, client, session) : { status: 'not_found' };
  }, { ensureTenant: false });
}

export async function quizAbandon(repository, sessionId) {
  sessionId = parse('quizSessionId', sessionId);
  return repository.transaction(true, async client => {
    const session = await findSession(repository, client, sessionId);
    if (!session) return { status: 'not_found' };
    const state = session.completed_at != null ? 'complete' : 'abandoned';
    if (session.state !== state) await client.query('UPDATE lm_quiz_sessions SET state=$3,updated_at=CURRENT_TIMESTAMP WHERE tenant_id=$1 AND id=$2',
      [repository.tenantId, sessionId, state]);
    return { status: state, session_id: sessionId };
  }, { ensureTenant: false });
}

/** Internal authorization for binary audio only; never return this record as a quiz JSON reply. */
export async function quizAudioPoint(repository, sessionId, questionId) {
  sessionId = parse('quizSessionId', sessionId);
  questionId = parse('quizSessionId', questionId);
  return repository.transaction(true, async client => {
    const session = await findSession(repository, client, sessionId);
    if (!session) return { status: 'not_found' };
    const question = await currentQuestion(repository, client, session);
    if (!question || question.id !== questionId || !question.modes.includes('audio')) return failed('stale_question');
    const point = await repository.point(client, question.point_id);
    // Ordinary pronunciation may use an editable note heading. A spelling quiz
    // must speak exactly the stored word that its answer checker expects.
    return point ? { status: 'found', record: { ...await repository.record(client, point), note_title: point.title } } : failed('stale_question');
  }, { ensureTenant: false });
}

/** Authorize only the current unanswered image cue. Store cue availability,
 * never thumbnail bytes, so assessment history retains the supplied assistance. */
export async function quizImagePoint(repository, sessionId, questionId, imageStatus = null) {
  sessionId = parse('quizSessionId', sessionId);
  questionId = parse('quizSessionId', questionId);
  if (imageStatus !== null && !['ready', 'not_needed', 'unavailable', 'disabled'].includes(imageStatus))
    throw new Error('invalid_request');
  return repository.transaction(true, async client => {
    const session = await findSession(repository, client, sessionId);
    if (!session) return { status: 'not_found' };
    const question = await currentQuestion(repository, client, session);
    if (!question || question.id !== questionId || question.answered_at || !question.modes.includes('image')) return failed('stale_question');
    const point = await repository.point(client, question.point_id);
    if (!point) return failed('stale_question');
    if (imageStatus !== null) await client.query(`UPDATE lm_quiz_questions SET prompt=CASE
      WHEN prompt#>>'{image,status}'='ready' THEN prompt ELSE jsonb_set(prompt,'{image}',$3::jsonb) END
      WHERE tenant_id=$1 AND id=$2`, [repository.tenantId, questionId, json({ status: imageStatus })]);
    return { status: 'found', record: await repository.record(client, point) };
  }, { ensureTenant: false });
}

export async function quizAnswer(repository, sessionId, input) {
  sessionId = parse('quizSessionId', sessionId);
  const answer = parse('quizAnswer', input);
  const answerValue = answer.answer_kind === 'unknown' ? null : answer.answer;
  // Keep the original typed-answer digest so an in-flight old client can retry
  // after migration. The structured unknown discriminator cannot collide with
  // any typed string, and the stored kind is checked independently on replay.
  const digest = fingerprint([answer.question_id, answer.answer_kind === 'unknown' ? { answer_kind: 'unknown' } : answerValue]);
  return repository.transaction(true, async client => {
    const session = await findSession(repository, client, sessionId);
    if (!session) return { status: 'not_found' };
    const replay = (await client.query(`SELECT question_id,answer_kind,fingerprint FROM lm_quiz_attempts
      WHERE tenant_id=$1 AND session_id=$2 AND request_id=$3`,
    [repository.tenantId, sessionId, answer.request_id])).rows[0];
    if (replay) return replay.question_id === answer.question_id && replay.answer_kind === answer.answer_kind && replay.fingerprint === digest
      ? sessionResponse(repository, client, session) : failed('request_id_conflict');
    const question = await currentQuestion(repository, client, session);
    if (!question || question.id !== answer.question_id) return failed('stale_question');
    if (question.answered_at) return failed('question_answered');
    const outcome = answer.answer_kind === 'unknown' ? 'unknown'
      : normalized(answerValue) === normalized(question.expected_answer) ? 'correct' : 'incorrect';
    const correct = outcome === 'correct';
    await client.query(`UPDATE lm_quiz_questions SET answer_value=$3,answer_correct=$4,answer_request_id=$5,
      answer_fingerprint=$6,answer_kind=$7,answered_at=CURRENT_TIMESTAMP WHERE tenant_id=$1 AND id=$2`,
    [repository.tenantId, question.id, answerValue, correct, answer.request_id, digest, answer.answer_kind]);
    await client.query(`INSERT INTO lm_quiz_attempts(tenant_id,point_id,session_id,question_id,request_id,fingerprint,
      answer_kind,answer,outcome,source) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10::jsonb)`,
    [repository.tenantId, question.point_id, sessionId, question.id, answer.request_id, digest,
      answer.answer_kind, answerValue, outcome, json(question.source)]);
    await client.query('UPDATE lm_quiz_sessions SET updated_at=CURRENT_TIMESTAMP WHERE tenant_id=$1 AND id=$2', [repository.tenantId, sessionId]);
    return sessionResponse(repository, client, session, { newlyAccepted: true });
  }, { ensureTenant: false });
}

export async function quizNext(repository, sessionId, input) {
  sessionId = parse('quizSessionId', sessionId);
  const next = parse('quizNext', input);
  return repository.transaction(true, async client => {
    const session = await findSession(repository, client, sessionId);
    if (!session) return { status: 'not_found' };
    const replay = (await client.query('SELECT id FROM lm_quiz_questions WHERE tenant_id=$1 AND session_id=$2 AND next_request_id=$3',
      [repository.tenantId, sessionId, next.request_id])).rows[0];
    if (replay) return replay.id === next.question_id ? sessionResponse(repository, client, session) : failed('request_id_conflict');
    const question = (await client.query('SELECT * FROM lm_quiz_questions WHERE tenant_id=$1 AND session_id=$2 AND id=$3',
      [repository.tenantId, sessionId, next.question_id])).rows[0];
    if (question?.advanced) return sessionResponse(repository, client, session);
    const current = await currentQuestion(repository, client, session);
    if (!current || current.id !== next.question_id) return failed('stale_question');
    if (!current.answered_at) return failed('answer_required');
    await client.query('UPDATE lm_quiz_questions SET advanced=true,next_request_id=$3 WHERE tenant_id=$1 AND id=$2',
      [repository.tenantId, current.id, next.request_id]);
    session.position = current.ordinal + 1;
    await client.query('UPDATE lm_quiz_sessions SET position=$3,updated_at=CURRENT_TIMESTAMP WHERE tenant_id=$1 AND id=$2',
      [repository.tenantId, sessionId, session.position]);
    return sessionResponse(repository, client, session);
  }, { ensureTenant: false });
}

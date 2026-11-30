import assert from "node:assert/strict";
import test from "node:test";
import { QuizRun, quizSelection } from "../web/quiz-model.js";

const question = (id = "question-a") => ({ id, mode: "meaning", modes: ["meaning"], prompt: { meaning: "A bounded saved clue." } });
const active = (patch = {}) => ({ id: "session-a", status: "active", phase: "question", total: 2, answered: 0, correct: 0,
  question: question(), feedback: null, ...patch });
const deferred = () => { let resolve, reject; const promise = new Promise((yes, no) => { resolve = yes; reject = no; }); return { promise, resolve, reject }; };

function fixture(api) {
  let source = 1, connected = true, sequence = 0;
  const calls = [], renders = [];
  const run = new QuizRun({ api: (action, args) => { calls.push({ action, args: structuredClone(args) }); return api(action, args); },
    getSource: () => source, canCommit: () => connected, makeRequestId: () => `request-${++sequence}`,
    onChange: () => renders.push({ session: run.session, busy: run.busy, error: run.error }) });
  return { run, calls, renders, source: (value) => { source = value; }, connected: (value) => { connected = value; } };
}

test("quiz selection defaults to All and scopes explicit Saved and Not saved without importing search, pagination or mastery", () => {
  assert.deepEqual(quizSelection(), { scope: { date_field: "created_at", kinds: ["word", "expression"] }, mode: "random", difficulty: 2, count: 10 });
  assert.equal(quizSelection({ saved: "saved" }).scope.favorite, true);
  assert.deepEqual(quizSelection({ saved: "", language: "en", scene: "At home", count: 20, keyword: "ignore", offset: 50, status: "mastered" }), {
    scope: { language: "en", scene: "At home", date_field: "created_at", kinds: ["word", "expression"] }, mode: "random", difficulty: 2, count: 20,
  });
  assert.equal(quizSelection({ saved: "not-saved" }).scope.favorite, false);
  assert.deepEqual(quizSelection({ mode: "combined", modes: ["audio", "meaning", "audio"] }).modes, ["audio", "meaning"]);
  assert.throws(() => quizSelection({ mode: "combined", modes: ["image"] }), /quizChooseTwo/);
  assert.throws(() => quizSelection({ from: "2020-01-01" }), /exportDateInvalid/);
  assert.throws(() => quizSelection({ mode: "browser-grade" }), /quizInvalidSelection/);
});

test("missed review is orthogonal to Saved and accepts words or expressions without broadening the scope", () => {
  assert.deepEqual(quizSelection({ review: "missed", kinds: ["expression"], saved: "not-saved" }).scope,
    { favorite: false, date_field: "created_at", kinds: ["expression"], review: "missed" });
  assert.deepEqual(quizSelection({ kinds: ["expression", "word"] }).scope.kinds, ["word", "expression"]);
  for (const options of [{ review: null }, { review: "incorrect" }, { kinds: null }, { kinds: [] }, { kinds: ["grammar"] }, { kinds: ["word", "word"] }])
    assert.throws(() => quizSelection(options), /quizInvalidSelection/);
});

test("difficulty has four explicit server-owned levels and cannot silently coerce an invalid hint setting", () => {
  for (const difficulty of [1, 2, 3, 4]) assert.equal(quizSelection({ difficulty }).difficulty, difficulty);
  for (const difficulty of [0, 5, 1.5, "2", null, NaN, true])
    assert.throws(() => quizSelection({ difficulty }), /quizInvalidSelection/);
  assert.equal(quizSelection({ difficulty: 4, mode: "audio" }).difficulty, 4);
  assert.equal(quizSelection({ difficulty: 1, kinds: ["expression"] }).difficulty, 1);
});

test("only a newly accepted correct answer exposes a one-use sound event, never reads or replayed feedback", async () => {
  for (const action of ["answer", "read"]) for (const accepted of [true, false]) for (const correct of [true, false]) {
    const f = fixture(async () => ({ newly_accepted: accepted, session: active({ phase: "feedback", answered: 1, correct: correct ? 1 : 0,
      feedback: { correct, answer: "actual attempt", expected_answer: "server answer" } }) }));
    f.run.session = active();
    assert.equal(await f.run[action](action === "answer" ? "actual attempt" : undefined), true);
    assert.equal(!!f.run.newlyAcceptedAnswer, action === "answer" && accepted && correct);
    if (f.run.newlyAcceptedAnswer) assert.equal(f.run.newlyAcceptedAnswer.key, "1:session-a:question-a");
    f.run.invalidate();
    assert.equal(f.run.newlyAcceptedAnswer, null);
  }
});

test("a typed answer is sent once and only the backend supplies correctness and expected text", async () => {
  const response = deferred();
  const f = fixture(() => response.promise);
  f.run.session = active();
  const pending = f.run.answer("Observed spelling");
  assert.equal(f.run.busy, true);
  assert.equal(await f.run.answer("A second click"), false);
  assert.equal(f.calls.length, 1);
  assert.equal(f.calls[0].args.answer, "Observed spelling");
  assert.equal(f.run.session.feedback, null);
  response.resolve({ session: active({ phase: "feedback", answered: 1,
    feedback: { correct: false, answer: "Observed spelling", expected_answer: "Server answer" } }) });
  assert.equal(await pending, true);
  assert.equal(f.run.session.feedback.correct, false);
  assert.equal(f.run.session.feedback.expected_answer, "Server answer");
  assert.equal(f.run.session.correct, 0);
});

test("ambiguous answer failures preserve the original answer and request ID for an explicit retry", async () => {
  let attempt = 0;
  const f = fixture(async () => {
    if (++attempt === 1) throw new Error("network");
    return { session: active({ phase: "feedback", answered: 1, correct: 1,
      feedback: { correct: true, answer: "first spelling", expected_answer: "first spelling" } }) };
  });
  f.run.session = active();
  assert.equal(await f.run.answer("first spelling"), false);
  assert.equal(f.run.answerUnconfirmed, true);
  assert.equal(f.run.session.answered, 0);
  assert.equal(await f.run.answer("edited after a timeout"), true);
  assert.deepEqual(f.calls[0].args, f.calls[1].args, "a retry cannot become a second grading attempt");
  assert.equal(f.run.answerUnconfirmed, false);
});

test("I don't know records an explicit unknown intent without answer text and blocks a racing typed submit", async () => {
  const response = deferred(), f = fixture(() => response.promise);
  f.run.session = active();
  const pending = f.run.unknown();
  assert.equal(await f.run.answer("a racing answer"), false);
  assert.equal(f.calls.length, 1);
  assert.deepEqual(f.calls[0], { action: "quiz/answer", args: {
    session_id: "session-a", question_id: "question-a", request_id: "request-1", answer_kind: "unknown",
  } });
  assert.equal(Object.hasOwn(f.calls[0].args, "answer"), false);
  response.resolve({ session: active({ phase: "feedback", answered: 1, incorrect: 0, unknown: 1,
    feedback: { correct: false, outcome: "unknown", answer_kind: "unknown", knowledge_rank: 0,
      answer: null, expected_answer: "Server answer" } }) });
  assert.equal(await pending, true);
  assert.equal(f.run.session.feedback.outcome, "unknown");
  assert.equal(f.run.session.incorrect, 0);
  assert.equal(f.run.session.unknown, 1);
});

test("an unknown retry keeps its original request and never invents answer text after an ambiguous failure", async () => {
  let attempts = 0;
  const f = fixture(async () => {
    if (++attempts === 1) throw new Error("network");
    return { session: active({ phase: "feedback", answered: 1, incorrect: 0, unknown: 1,
      feedback: { correct: false, outcome: "unknown", answer_kind: "unknown", knowledge_rank: 0,
        answer: null, expected_answer: "Server answer" } }) };
  });
  f.run.session = active();
  assert.equal(await f.run.unknown(), false);
  assert.equal(f.run.pendingAnswerKind, "unknown");
  assert.equal(f.run.session.answered, 0);
  assert.equal(await f.run.answer("must not become a new typed attempt"), true);
  assert.deepEqual(f.calls[0].args, f.calls[1].args);
  assert.equal(Object.hasOwn(f.calls[1].args, "answer"), false);
  assert.equal(f.run.pendingAnswerKind, null);
});

test("a typed retry cannot be changed to unknown when its save is unconfirmed", async () => {
  let attempts = 0;
  const f = fixture(async () => {
    if (++attempts === 1) throw new Error("network");
    return { session: active({ phase: "feedback", answered: 1,
      feedback: { correct: false, answer: "typed attempt", expected_answer: "Server answer" } }) };
  });
  f.run.session = active();
  assert.equal(await f.run.answer("typed attempt"), false);
  assert.equal(f.run.pendingAnswerKind, "typed");
  assert.equal(await f.run.unknown(), true);
  assert.deepEqual(f.calls[0].args, f.calls[1].args);
  assert.equal(Object.hasOwn(f.calls[1].args, "answer_kind"), false);
});

test("a definite stale-question conflict reads the server's next question without submitting the old answer again", async () => {
  const f = fixture(async (action) => {
    if (action === "quiz/answer") throw new Error("stale_question");
    assert.equal(action, "quiz/read");
    return { session: active({ question: question("question-b"), skipped: 1 }) };
  });
  f.run.session = active();
  assert.equal(await f.run.answer("old-word-answer"), true);
  assert.deepEqual(f.calls.map(({ action }) => action), ["quiz/answer", "quiz/read"]);
  assert.equal(f.run.session.question.id, "question-b");
  assert.equal(f.run.pendingAnswer, null);
  assert.equal(f.run.error, null);
});

test("closing a round or switching accounts suppresses late private questions and grading results", async () => {
  for (const invalidate of ["suspend", "invalidate", "account"]) {
    const response = deferred(), f = fixture(() => response.promise);
    f.run.session = active();
    const pending = f.run.answer("private text");
    if (invalidate === "account") f.source(2); else f.run[invalidate]();
    response.resolve({ session: active({ phase: "feedback", answered: 1,
      feedback: { correct: false, answer: "private text", expected_answer: "Old account answer" } }) });
    assert.equal(await pending, false);
    assert.equal(f.run.session?.feedback?.expected_answer, undefined);
    if (invalidate === "invalidate") assert.equal(f.run.session, null);
  }
});

test("start and Next retries reuse their intent while preparation can retry the same open round", async () => {
  let attempts = 0;
  const f = fixture(async (action) => {
    if (action === "quiz/start") {
      if (++attempts === 1) return { session: active({ status: "preparing", question: null, total: 0 }) };
      return { session: active() };
    }
    if (++attempts === 3) throw new Error("network");
    return { session: active({ question: question("question-b"), answered: 1 }) };
  });
  const selection = quizSelection();
  assert.equal(await f.run.start(selection), true);
  assert.equal(await f.run.start(selection), true);
  assert.equal(f.calls[0].args.request_id, f.calls[1].args.request_id);
  f.run.session = active({ phase: "feedback", answered: 1, feedback: { correct: false, answer: "x", expected_answer: "y" } });
  assert.equal(await f.run.next(), false);
  assert.equal(await f.run.next(), true);
  assert.deepEqual(f.calls[2].args, f.calls[3].args);
});

test("abandon clears the local round immediately and its late response cannot replace a newer quiz", async () => {
  const closing = deferred();
  let starts = 0;
  const f = fixture(async (action) => action === "quiz/abandon" ? closing.promise
    : { session: active({ id: `session-${++starts}` }) });
  await f.run.start(quizSelection());
  const firstId = f.run.session.id;
  const abandoned = f.run.abandon();
  assert.equal(f.run.session, null);
  assert.equal(f.run.pendingStart, null);
  assert.deepEqual(f.calls.at(-1), { action: "quiz/abandon", args: { session_id: firstId } });
  await f.run.start(quizSelection());
  assert.notEqual(f.run.session.id, firstId);
  assert.notEqual(f.calls[0].args.request_id, f.calls[2].args.request_id);
  const latest = f.run.session;
  closing.resolve({ status: "abandoned", session_id: firstId });
  assert.equal(await abandoned, true);
  assert.equal(f.run.session, latest);
});

test("completed rounds and old-account sessions are cleared without an abandonment request", async () => {
  const f = fixture(async () => ({ session: active() }));
  await f.run.start(quizSelection());
  f.source(2);
  assert.equal(await f.run.abandon(), false);
  assert.equal(f.calls.length, 1, "no old session ID is sent under another account");
  assert.equal(f.run.session, null);
  f.run.session = active({ status: "complete", phase: "complete", question: null });
  f.run.sessionSource = 2;
  assert.equal(await f.run.abandon(), false);
  assert.equal(f.calls.length, 1, "a completed quiz keeps its backend completion");
});

test("malformed or empty success envelopes never pretend that an answer was saved", async () => {
  const f = fixture(async () => ({ session: { id: "session-a", status: "active", total: 2, answered: 9, correct: 9 } }));
  f.run.session = active();
  assert.equal(await f.run.answer("answer"), false);
  assert.equal(f.run.answerUnconfirmed, true);
  assert.equal(f.run.session.answered, 0);
  assert.equal(f.run.error, "quizRequestFailed");
});

test("null answers are accepted only for a consistent explicit unknown result", async () => {
  for (const patch of [
    { answer_kind: "typed", outcome: "incorrect", answer: null },
    { answer_kind: "unknown", outcome: "unknown", answer: "invented text" },
    { answer_kind: "unknown", outcome: "incorrect", answer: null },
    { answer_kind: "unknown", outcome: "unknown", answer: null, correct: true },
  ]) {
    const f = fixture(async () => ({ session: active({ phase: "feedback", answered: 1,
      feedback: { correct: false, expected_answer: "Server answer", ...patch } }) }));
    f.run.session = active();
    assert.equal(await f.run.unknown(), false);
    assert.equal(f.run.pendingAnswerKind, "unknown");
    assert.equal(f.run.session.answered, 0);
  }
});

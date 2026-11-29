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

test("quiz selection scopes Saved, All and Not saved without importing search, pagination or mastery", () => {
  assert.deepEqual(quizSelection(), { scope: { favorite: true, date_field: "created_at" }, mode: "random", count: 10 });
  assert.deepEqual(quizSelection({ saved: "", language: "en", scene: "At home", count: 20, keyword: "ignore", offset: 50, status: "mastered" }), {
    scope: { language: "en", scene: "At home", date_field: "created_at" }, mode: "random", count: 20,
  });
  assert.equal(quizSelection({ saved: "not-saved" }).scope.favorite, false);
  assert.deepEqual(quizSelection({ mode: "combined", modes: ["audio", "meaning", "audio"] }).modes, ["audio", "meaning"]);
  assert.throws(() => quizSelection({ mode: "combined", modes: ["image"] }), /quizChooseTwo/);
  assert.throws(() => quizSelection({ from: "2020-01-01" }), /exportDateInvalid/);
  assert.throws(() => quizSelection({ mode: "browser-grade" }), /quizInvalidSelection/);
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

test("start and Next retries reuse their intent while preparation can resume the same server round", async () => {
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

test("malformed or empty success envelopes never pretend that an answer was saved", async () => {
  const f = fixture(async () => ({ session: { id: "session-a", status: "active", total: 2, answered: 9, correct: 9 } }));
  f.run.session = active();
  assert.equal(await f.run.answer("answer"), false);
  assert.equal(f.run.answerUnconfirmed, true);
  assert.equal(f.run.session.answered, 0);
  assert.equal(f.run.error, "quizRequestFailed");
});

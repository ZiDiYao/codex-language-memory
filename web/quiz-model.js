import { exportRange } from "./export-model.js";
import { savedFilters } from "./history-model.js";

export const QUIZ_MODES = ["random", "image", "audio", "meaning", "combined"];
export const QUIZ_CUES = ["image", "audio", "meaning"];
export const QUIZ_KINDS = ["word", "expression"];
export const QUIZ_DIFFICULTIES = [1, 2, 3, 4];

export function quizSelection({ language = "", scene = "", saved = "", mode = "random", modes = QUIZ_CUES,
  count = 10, difficulty = 2, from = "", through = "", review = "", kinds = QUIZ_KINDS } = {}) {
  if (!QUIZ_MODES.includes(mode) || ![10, 20, 50].includes(Number(count))
      || !QUIZ_DIFFICULTIES.includes(difficulty)) throw new Error("quizInvalidSelection");
  if (!["", "missed"].includes(review) || !Array.isArray(kinds) || !kinds.length || new Set(kinds).size !== kinds.length
      || kinds.some((kind) => !QUIZ_KINDS.includes(kind))) throw new Error("quizInvalidSelection");
  if (Boolean(from) !== Boolean(through)) throw new Error("exportDateInvalid");
  const cues = QUIZ_CUES.filter((cue) => modes.includes(cue));
  if (mode === "combined" && cues.length < 2) throw new Error("quizChooseTwo");
  return {
    scope: { ...(language && { language }), ...(scene && { scene }), ...savedFilters(saved), date_field: "created_at",
      kinds: QUIZ_KINDS.filter((kind) => kinds.includes(kind)), ...(review && { review }),
      ...exportRange(from ? "custom" : "all", from, through) },
    mode, difficulty, count: Number(count), ...(mode === "combined" && { modes: cues }),
  };
}

function requestId() {
  if (globalThis.crypto?.randomUUID) return crypto.randomUUID();
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  return [...bytes].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

function checkedSession(response) {
  const session = response?.session;
  const feedback = session?.feedback;
  const unknown = feedback?.answer_kind === "unknown";
  if (!session || typeof session.id !== "string" || !["active", "complete", "empty", "preparing", "abandoned"].includes(session.status)
      || ![session.total, session.answered, session.correct].every((value) => Number.isSafeInteger(value) && value >= 0)
      || session.answered > session.total || session.correct > session.answered
      || [session.incorrect, session.unknown].some((value) => value !== undefined && (!Number.isSafeInteger(value) || value < 0))
      || (session.incorrect !== undefined && session.unknown !== undefined && session.correct + session.incorrect + session.unknown !== session.answered)
      || (session.status === "active" && (!session.total || !["question", "feedback"].includes(session.phase)
        || !session.question || typeof session.question.id !== "string"))
      || (session.phase === "feedback" && (typeof feedback?.correct !== "boolean" || typeof feedback?.expected_answer !== "string"
        || (unknown ? feedback.answer !== null || feedback.outcome !== "unknown" || feedback.correct
          : typeof feedback.answer !== "string" || (feedback.answer_kind !== undefined && feedback.answer_kind !== "typed")
            || (feedback.outcome !== undefined && !["correct", "incorrect"].includes(feedback.outcome))))))
    throw new Error("quizRequestFailed");
  return session;
}

/** The server selects questions, checks answers and advances durable rounds. */
export class QuizRun {
  constructor({ api, getSource = () => 0, canCommit = () => true, onChange = () => {}, makeRequestId = requestId }) {
    Object.assign(this, { api, getSource, canCommit, onChange, makeRequestId });
    this.generation = 0;
    this.session = null;
    this.busy = false;
    this.error = null;
    this.newlyAcceptedAnswer = null;
  }

  suspend() { ++this.generation; this.busy = false; }

  invalidate() {
    this.suspend();
    this.session = this.pendingStart = this.pendingAnswer = this.pendingNext = null;
    this.sessionSource = null;
    this.error = null;
    this.newlyAcceptedAnswer = null;
    this.onChange();
  }

  clear() { this.invalidate(); }

  get answerUnconfirmed() {
    return !!this.pendingAnswer && this.pendingAnswer.question_id === this.session?.question?.id;
  }

  get pendingAnswerKind() {
    return this.answerUnconfirmed ? this.pendingAnswer.answer_kind || "typed" : null;
  }

  async request(action, args) {
    if (this.busy) return false;
    const generation = this.generation, source = this.getSource();
    const current = () => generation === this.generation && source === this.getSource() && this.canCommit();
    this.busy = true;
    this.error = null;
    this.newlyAcceptedAnswer = null;
    this.onChange();
    let recover = false;
    try {
      const response = await this.api(action, args);
      if (!current()) return false;
      const session = checkedSession(response);
      this.session = session;
      this.sessionSource = source;
      if (action === "quiz/answer" && response.newly_accepted === true && session.phase === "feedback"
          && session.question?.id === args.question_id && session.feedback?.correct === true) {
        this.newlyAcceptedAnswer = { key: `${source}:${session.id}:${args.question_id}`, source,
          sessionId: session.id, questionId: args.question_id, requestId: args.request_id };
      }
      if (action === "quiz/start" && session.status !== "preparing") this.pendingStart = null;
      if (session.phase === "feedback" || session.question?.id !== this.pendingAnswer?.question_id) this.pendingAnswer = null;
      if (session.phase === "question" || session.status !== "active") this.pendingNext = null;
      return true;
    } catch (error) {
      if (current()) {
        this.error = "quizRequestFailed";
        const code = error.code || error.message;
        if (action !== "quiz/read" && ["stale_question", "question_answered", "question_already_answered", "session_complete"].includes(code)) {
          this.pendingAnswer = this.pendingNext = null;
          recover = true;
        } else if (action === "quiz/read" && ["not_found", "quiz_session_not_found"].includes(code)) {
          this.session = this.pendingAnswer = this.pendingNext = null;
        }
      }
    } finally {
      if (current()) { this.busy = false; this.onChange(); }
    }
    // A definite server conflict refreshes its current question; it never
    // submits the previous typed answer against a different word.
    return recover && current() ? this.read(args.session_id) : false;
  }

  start(selection) {
    if (this.busy) return Promise.resolve(false);
    const key = JSON.stringify(selection);
    if (this.pendingStart?.key !== key)
      this.pendingStart = { key, args: { ...selection, request_id: this.makeRequestId() } };
    return this.request("quiz/start", this.pendingStart.args);
  }

  read(sessionId = this.session?.id) {
    return sessionId ? this.request("quiz/read", { session_id: sessionId }) : Promise.resolve(false);
  }

  abandon() {
    const session = this.session, source = this.sessionSource;
    // Clear immediately; a best-effort request must never hold the dialog open
    // or later replace a new round with the old round's response.
    this.invalidate();
    if (!session || !["active", "preparing"].includes(session.status) || source !== this.getSource()) return Promise.resolve(false);
    try { return Promise.resolve(this.api("quiz/abandon", { session_id: session.id })).then(() => true, () => false); }
    catch { return Promise.resolve(false); }
  }

  answer(answer) {
    if (typeof answer !== "string" || (!answer.trim() && !this.answerUnconfirmed)) return Promise.resolve(false);
    return this.submitAnswer({ answer });
  }

  unknown() { return this.submitAnswer({ answer_kind: "unknown" }); }

  submitAnswer(intent) {
    if (this.busy || this.session?.status !== "active" || this.session.phase !== "question")
      return Promise.resolve(false);
    const questionId = this.session.question.id;
    if (this.pendingAnswer?.question_id !== questionId) this.pendingAnswer = {
      session_id: this.session.id, question_id: questionId, request_id: this.makeRequestId(), ...intent,
    };
    return this.request("quiz/answer", this.pendingAnswer);
  }

  next() {
    if (this.busy || this.session?.status !== "active" || this.session.phase !== "feedback") return Promise.resolve(false);
    const questionId = this.session.question.id;
    if (this.pendingNext?.question_id !== questionId) this.pendingNext = {
      session_id: this.session.id, question_id: questionId, request_id: this.makeRequestId(),
    };
    return this.request("quiz/next", this.pendingNext);
  }
}

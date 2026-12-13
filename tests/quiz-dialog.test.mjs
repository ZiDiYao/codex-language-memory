import assert from "node:assert/strict";
import test from "node:test";
import { speechSupportsLanguage } from "../web/speech-capabilities.js";
import { messages } from "../web/i18n.js";

globalThis.matchMedia ??= () => ({ matches: true, addEventListener() {}, removeEventListener() {} });
const { QuizDialog } = await import("../web/quiz-dialog.js");

class Node {
  constructor(tag = "div") { this.tag = tag; this.textContent = ""; this.children = []; this.value = ""; this.hidden = false; this.classes = new Set();
    this.dataset = {}; this.attributes = new Map(); this.events = new Map(); this.replacements = 0;
    this.classList = { toggle: (name, value) => value ? this.classes.add(name) : this.classes.delete(name) }; }
  replaceChildren(...children) { this.replacements++; this.children = children; }
  append(...children) { this.children.push(...children); }
  setAttribute(name, value) { this.attributes.set(name, String(value)); }
  getAttribute(name) { return this.attributes.get(name); }
  addEventListener(name, callback) { this.events.set(name, callback); }
  fire(name) { this.events.get(name)?.({ target: this }); }
  querySelectorAll(tag) { return this.children.flatMap((node) => [...(node.tag === tag ? [node] : []), ...node.querySelectorAll(tag)]); }
  removeAttribute(name) { delete this[name]; }
  focus(options) { this.focused = options; document.activeElement = this; }
}

const deferred = () => { let resolve, reject; const promise = new Promise((yes, no) => { resolve = yes; reject = no; }); return { promise, resolve, reject }; };

function fixture({ imageReleaseEnabled = true } = {}) {
  const nodes = new Map(), dialog = Object.create(QuizDialog.prototype);
  const pick = (name) => { if (!nodes.has(name)) nodes.set(name, new Node()); return nodes.get(name); };
  globalThis.document = { createElement: (tag) => new Node(tag) };
  let source = 1;
  const picker = () => ({ value: "", setValue(value) { this.value = value; }, setLabel() {}, setOptions() {}, button: {} });
  Object.assign(dialog, {
    root: { open: true, dataset: {}, setAttribute() {} }, pick, generation: 0, previewVersion: 0, sceneVersion: 0,
    view: "round", mode: "random", cues: new Set(["image", "audio", "meaning"]),
    pickers: { review: picker(), type: picker(), language: picker(), saved: picker(), scene: picker(), count: { ...picker(), value: "10" } },
    dates: { from: "", through: "" }, sceneCatalog: [],
    getSource: () => source, t: (key, params = {}) => (messages.en[key] || key).replace(/\{(\w+)\}/g, (_, name) => params[name] ?? ""),
    run: { session: null, busy: false, error: null },
    imagesReleaseEnabled: () => imageReleaseEnabled,
    renderModes() {}, updateControls() {},
  });
  return { dialog, pick, source: (value) => { source = value; } };
}

const session = (patch = {}) => ({ id: "round", status: "active", phase: "question", total: 2, answered: 0, correct: 0,
  question: { id: "question", mode: "image", modes: ["image"], prompt: { image: { status: "placeholder" }, meaning: "A server-prepared clue." } },
  feedback: null, ...patch });

test("difficulty slider updates the accessible level, contextual preview and request without losing explicit scope", () => {
  const { dialog, pick } = fixture();
  let previews = 0;
  dialog.difficulty = 2;
  dialog.pickers.saved.value = "not-saved";
  dialog.refreshPreview = () => { previews++; };
  dialog.renderDifficulty();
  assert.equal(pick("difficulty").value, "2");
  assert.equal(pick("difficulty").getAttribute("aria-valuetext"), "Medium");
  assert.equal(pick("difficulty-preview").textContent, "I love Sa___ve.");
  for (const [level, hint] of [[1, "Sa__ove"], [3, "S_____e"], [4, "_______"]]) {
    pick("difficulty").value = String(level);
    dialog.changeDifficulty();
    assert.equal(dialog.selection().difficulty, level);
    assert.equal(dialog.selection().scope.favorite, false);
    assert.equal(pick("difficulty-preview").textContent, `I love ${hint}.`);
  }
  assert.equal(previews, 3);
  pick("difficulty").value = "5";
  dialog.changeDifficulty();
  assert.equal(pick("difficulty").value, "4");
  assert.equal(previews, 3);
  dialog.run.busy = true;
  pick("difficulty").value = "1";
  dialog.changeDifficulty();
  assert.equal(dialog.difficulty, 4);
  assert.equal(pick("difficulty").value, "4");
});

test("four labeled circle stops select a single level, retain their nodes and disable during a request", () => {
  const { dialog, pick } = fixture();
  let previews = 0;
  dialog.difficulty = 2;
  dialog.refreshPreview = () => { previews++; };
  dialog.renderDifficulty();
  const stops = [...pick("difficulty-stops").children];
  assert.equal(pick("difficulty-stops").getAttribute("aria-label"), "Difficulty");
  assert.deepEqual(stops.map((button) => button.getAttribute("aria-label")), ["Easy", "Medium", "Hard", "No letters"]);
  assert.deepEqual(stops.map((button) => button.getAttribute("aria-pressed")), ["false", "true", "false", "false"]);
  assert.equal(stops.every((button) => button.type === "button"), true, "stops must never submit the Quiz form");
  stops[3].fire("click");
  assert.equal(dialog.selection().difficulty, 4);
  assert.equal(pick("difficulty").value, "4");
  assert.equal(pick("difficulty-preview").textContent, "I love _______.");
  assert.deepEqual(stops.map((button) => button.getAttribute("aria-pressed")), ["false", "false", "false", "true"]);
  stops[0].fire("click");
  assert.equal(dialog.selection().difficulty, 1);
  assert.deepEqual(stops.map((button) => button.getAttribute("aria-pressed")), ["true", "false", "false", "false"], "earlier stops must not retain a filled state");
  dialog.renderDifficulty();
  assert.deepEqual(pick("difficulty-stops").children, stops);
  assert.equal(pick("difficulty-stops").replacements, 1);
  assert.equal(stops.every((button) => button.events.size === 1), true);
  assert.equal(previews, 2);
  dialog.run.busy = true;
  delete dialog.updateControls;
  dialog.dates.trigger = {};
  dialog.updateControls();
  assert.equal(pick("difficulty").disabled, true);
  assert.equal(stops.every((button) => button.disabled), true);
  stops[2].fire("click");
  assert.equal(dialog.difficulty, 1, "a late activation while busy must not change the active selection");
  assert.equal(previews, 2);
  dialog.run.busy = false;
  dialog.updateControls();
  assert.equal(stops.some((button) => button.disabled), false);
});

test("context preserves the server's complete sentence as literal text and keeps the saved meaning secondary", () => {
  const { dialog, pick } = fixture();
  dialog.run.session = session({ difficulty: 2, question: { id: "context", mode: "meaning", modes: ["meaning"],
    prompt: { context: "I like to eat an a__le. Another a__le? <img>", spelling_hint: "a__le", meaning: "Saved meaning" } } });
  dialog.renderRun();
  assert.equal(pick("context").textContent, "I like to eat an a__le. Another a__le? <img>");
  assert.equal(pick("context").innerHTML, undefined);
  assert.equal(pick("question-instruction").textContent, "Complete the sentence");
  assert.equal(pick("question-mode").textContent, "Context");
  assert.equal(pick("meaning").textContent, "Saved meaning");
  assert.equal(pick("meaning").classes.has("quiz-meaning-secondary"), true);
  assert.equal(pick("feedback").children.length, 0);
  dialog.run.session.question.prompt.spelling_hint = "$&___";
  dialog.run.session.question.prompt.context = "A server ____ already contains an a__le hint.";
  dialog.renderRun();
  assert.equal(pick("context").textContent, "A server ____ already contains an a__le hint.");
});

test("a new context round cannot quietly offer meaning-only answers when its context is absent", async () => {
  const { dialog, pick } = fixture();
  delete dialog.updateControls;
  dialog.dates.trigger = {};
  let submissions = 0;
  dialog.run.answer = dialog.run.unknown = async () => { submissions++; };
  dialog.run.session = session({ difficulty: 2 });
  pick("answer").value = "my answer";
  dialog.renderRun();
  assert.equal(pick("context").textContent, messages.en.quizContextUnavailable);
  assert.equal(pick("meaning").hidden, true);
  assert.equal(pick("answer").readOnly, true);
  assert.equal(pick("check").disabled, true);
  assert.equal(pick("unknown").disabled, true);
  assert.equal(pick("back").disabled, false);
  await dialog.answer();
  await dialog.answer("unknown");
  assert.equal(submissions, 0);
  delete dialog.run.session.difficulty;
  dialog.renderRun();
  assert.equal(pick("context").hidden, true, "legacy stored rounds remain usable without the new context contract");
  assert.equal(pick("meaning").hidden, false);
  assert.equal(pick("answer").readOnly, false);
});

function revealFixture() {
  const result = fixture(), listeners = new Set(), effects = [];
  const preference = { matches: false, addEventListener(_, handler) { listeners.add(handler); }, removeEventListener(_, handler) { listeners.delete(handler); } };
  result.dialog.feedbackMotionPreference = preference;
  result.dialog.stopAudio = () => {};
  result.pick("feedback").animate = (frames, options) => {
    let finish, reject;
    const effect = { frames, options, canceled: false, finished: new Promise((yes, no) => { finish = yes; reject = no; }),
      finish() { finish(); }, cancel() { this.canceled = true; reject(new Error("canceled")); } };
    effects.push(effect);
    return effect;
  };
  result.dialog.run.session = session({ phase: "feedback", answered: 1,
    feedback: { correct: false, answer: "attempt", expected_answer: "server answer", meaning: "Saved meaning",
      examples: [{ text: "Saved example one", translation: "Saved translation" }, { text: "Saved example two" }] } });
  return { ...result, effects, preference, listeners, reduce(value = true) {
    preference.matches = value;
    for (const listener of [...listeners]) listener();
  } };
}

test("confirmed feedback reveals once and unchanged renders preserve its DOM, active motion and editable practice", () => {
  const { dialog, pick, effects } = revealFixture();
  dialog.renderRun();
  assert.equal(effects.length, 1);
  const lines = [...pick("feedback").children], replacements = pick("feedback").replacements;
  pick("answer").value = "my scratch practice";
  dialog.renderRun();
  dialog.renderFeedback();
  assert.equal(effects.length, 1, "the server update plus explicit answer render must consume one reveal");
  assert.equal(effects[0].canceled, false);
  assert.equal(pick("feedback").replacements, replacements);
  assert.deepEqual(pick("feedback").children, lines);
  dialog.audioError();
  dialog.t = (key) => `Localized ${key}`;
  dialog.renderRun();
  assert.equal(effects.length, 1, "audio errors and locale changes do not replay revealed answers");
  assert.equal(effects[0].canceled, false);
  assert.equal(pick("answer").value, "my scratch practice");
  assert.equal(effects[0].options.iterations, undefined);
  assert.equal(effects[0].frames.at(-1).opacity, 1);
  assert.equal(effects[0].frames.at(-1).transform, "translateY(0)");
});

test("a new feedback identity cancels old motion and stale completion cannot clear its replacement", async () => {
  const { dialog, pick, effects, listeners, source } = revealFixture();
  dialog.renderRun();
  dialog.run.session = session({ question: { id: "next", prompt: {} } });
  dialog.renderRun();
  assert.equal(effects[0].canceled, true);
  assert.equal(pick("feedback").children.length, 0);
  assert.equal(listeners.size, 0);
  dialog.run.session.phase = "feedback";
  dialog.run.session.feedback = { correct: true, answer: "next", expected_answer: "next" };
  dialog.renderRun();
  assert.equal(effects.length, 2);
  await Promise.resolve();
  assert.equal(dialog.feedbackReveal.animation, effects[1]);
  assert.equal(listeners.size, 1);
  source(2);
  dialog.renderFeedback();
  assert.equal(effects.length, 3, "source participates in the reveal identity");
  assert.equal(effects[1].canceled, true);
  dialog.run.session.id = "another-round";
  dialog.renderFeedback();
  assert.equal(effects.length, 4, "session participates in the reveal identity");
  effects[3].finish();
  await Promise.resolve();
  assert.equal(dialog.feedbackReveal, null);
  assert.equal(listeners.size, 0);
});

test("reduced motion skips or cancels reveals and never replays the same confirmed feedback later", () => {
  const f = revealFixture();
  f.reduce();
  f.dialog.renderRun();
  assert.equal(f.effects.length, 0);
  assert.equal(f.pick("feedback").children.length, 5, "reduced motion keeps every saved clue visible");
  f.reduce(false);
  f.dialog.renderRun();
  assert.equal(f.effects.length, 0);
  f.dialog.run.session.question.id = "second-question";
  f.dialog.renderRun();
  assert.equal(f.effects.length, 1);
  f.reduce();
  assert.equal(f.effects[0].canceled, true);
  assert.equal(f.dialog.feedbackReveal, null);
  assert.equal(f.listeners.size, 0);
  f.reduce(false);
  f.dialog.renderRun();
  assert.equal(f.effects.length, 1);
});

test("close, setup and account invalidation cancel reveal effects and remove preference listeners", () => {
  for (const action of ["closed", "configure", "invalidate", "dispose"]) {
    const f = revealFixture();
    f.dialog.renderRun();
    f.dialog.run.abandon = () => { f.dialog.run.session = null; return Promise.resolve(true); };
    f.dialog.dates.close = f.dialog.dates.reset = () => {};
    f.dialog.root.close = () => { f.dialog.root.open = false; };
    for (const picker of Object.values(f.dialog.pickers)) picker.close = () => {};
    f.dialog.refreshPreview = async () => {};
    if (action === "closed") f.dialog.root.open = false;
    f.dialog[action]();
    assert.equal(f.effects[0].canceled, true);
    assert.equal(f.listeners.size, 0);
    assert.equal(f.dialog.feedbackRevealed.size, 0);
  }
});

test("pre-answer data and animation failures cannot hide confirmed feedback or create another reveal", () => {
  const f = revealFixture();
  f.dialog.run.session.phase = "question";
  f.dialog.renderRun();
  assert.equal(f.effects.length, 0);
  assert.equal(f.pick("feedback").children.length, 0);
  f.pick("feedback").animate = () => { throw new Error("animation unavailable"); };
  f.dialog.run.session.phase = "feedback";
  f.dialog.renderRun();
  assert.equal(f.pick("feedback").children[1].textContent, "Answer: server answer");
  assert.equal(f.listeners.size, 0);
  let retries = 0;
  f.pick("feedback").animate = () => { retries++; };
  f.dialog.renderRun();
  assert.equal(retries, 0, "unsupported animation is a consumed visual effect, never a retry of the answer");
});

test("accessible progress follows confirmed backend totals immediately while decorative progress is isolated and reset when hidden", () => {
  const { dialog, pick } = fixture(), visual = [];
  dialog.progress = { update(snapshot, source) {
    assert.equal(pick("progress").value, snapshot.answered);
    assert.equal(pick("progress").max, Math.max(1, snapshot.total));
    visual.push({ answered: snapshot.answered, total: snapshot.total, source });
  }, reset() { visual.push("reset"); } };
  dialog.run.session = session();
  dialog.renderRun();
  dialog.run.busy = true;
  pick("answer").value = "pending spelling";
  dialog.renderRun();
  assert.equal(pick("progress").value, 0, "pending submission and practice input never advance the semantic count");
  dialog.run.session = session({ phase: "feedback", answered: 1,
    feedback: { correct: false, answer_kind: "unknown", outcome: "unknown", answer: null, expected_answer: "answer" } });
  dialog.renderRun();
  assert.equal(pick("progress").value, 1, "unknown/wrong responses advance by actual accepted answers too");
  assert.deepEqual(visual.at(-1), { answered: 1, total: 2, source: 1 });
  dialog.run.session = session({ status: "complete", phase: "complete", question: null, answered: 2 });
  dialog.renderRun();
  assert.equal(pick("progress").value, 2);
  assert.equal(visual.at(-1), "reset", "hidden results cannot retain a running old glow");
  dialog.view = "setup";
  dialog.renderRun();
  assert.equal(visual.at(-1), "reset");
});

test("missing images reserve their placeholder and keep the meaning clue without revealing an unconfirmed answer", () => {
  const { dialog, pick } = fixture();
  dialog.run.session = session({ feedback: { correct: true, answer: "not submitted", expected_answer: "Hidden expected answer" } });
  dialog.renderRun();
  assert.equal(pick("image").hidden, false);
  assert.equal(pick("image-placeholder").hidden, false);
  assert.equal(pick("question-mode").textContent, messages.en.quizImage);
  assert.equal(pick("meaning").textContent, "A server-prepared clue.");
  assert.equal(pick("meaning").hidden, false);
  assert.equal(pick("feedback").children.length, 0);
  assert.equal(pick("answer").value, "");
  assert.equal(pick("play-audio").hidden, true);
  assert.equal(pick("check").hidden, false);
  assert.equal(pick("next").hidden, true);
  dialog.run.session = session({ phase: "feedback", answered: 1,
    feedback: { correct: false, answer: "an actual attempt", expected_answer: "<literal server answer>" } });
  dialog.renderRun();
  assert.equal(pick("answer").value, "an actual attempt");
  assert.equal(pick("feedback").children[1].textContent, "Answer: <literal server answer>");
  assert.equal(pick("check").hidden, true);
  assert.equal(pick("next").hidden, false);
  delete dialog.updateControls;
  dialog.dates.trigger = {};
  dialog.updateControls();
  assert.equal(pick("unknown").hidden, false);
  assert.equal(pick("unknown").disabled, true);
});

test("audio-only questions hide image and meaning while results use server scores", () => {
  const { dialog, pick } = fixture();
  dialog.run.session = session({ question: { id: "audio", mode: "audio", modes: ["audio"], prompt: {}, record_id: 42 } });
  dialog.renderRun();
  assert.equal(pick("play-audio").hidden, false);
  assert.equal(pick("meaning").hidden, true);
  assert.equal(pick("image").hidden, true);
  dialog.run.session = session({ status: "complete", phase: "complete", question: null, answered: 2, correct: 1 });
  dialog.renderRun();
  assert.equal(pick("round").hidden, true);
  assert.equal(pick("results").hidden, false);
  assert.equal(pick("score").textContent, "1 / 2 correct");
});

test("unknown feedback and results remain separate from wrong typed answers", () => {
  const { dialog, pick } = fixture();
  dialog.run.session = session({ phase: "feedback", answered: 1, incorrect: 0, unknown: 1,
    feedback: { correct: false, outcome: "unknown", answer_kind: "unknown", answer: null, expected_answer: "Server answer" } });
  pick("answer").value = "unfinished typing";
  dialog.renderRun();
  assert.equal(pick("answer").value, "");
  assert.equal(pick("feedback").children[0].className, "quiz-unknown");
  assert.equal(pick("feedback").children[0].textContent, messages.en.quizUnknown);
  assert.equal(pick("feedback").children[1].textContent, "Answer: Server answer");
  assert.equal(pick("unknown").hidden, false);
  delete dialog.updateControls;
  dialog.dates.trigger = {};
  dialog.updateControls();
  assert.equal(pick("unknown").disabled, true);
  dialog.run.session = session({ status: "complete", phase: "complete", question: null, total: 3,
    answered: 3, correct: 1, incorrect: 1, unknown: 1 });
  dialog.renderRun();
  assert.equal(pick("score").textContent, "1 / 3 correct");
  assert.equal(pick("outcomes").textContent, "1 incorrect · 1 didn't know");
  assert.equal(pick("outcomes").hidden, false);
});

test("an unresolved answer keeps the opposite action disabled while allowing an explicit retry", () => {
  const { dialog, pick } = fixture();
  delete dialog.updateControls;
  dialog.dates.trigger = {};
  dialog.run.session = session();
  pick("answer").value = "partial answer";
  dialog.run.answerUnconfirmed = true;
  dialog.run.pendingAnswerKind = "unknown";
  dialog.updateControls();
  assert.equal(pick("answer").readOnly, true);
  assert.equal(pick("check").disabled, true);
  assert.equal(pick("unknown").disabled, false);
  dialog.run.pendingAnswerKind = "typed";
  dialog.updateControls();
  assert.equal(pick("check").disabled, false);
  assert.equal(pick("unknown").disabled, true);
});

test("revealed answers remain editable for practice without another submission or reward", async () => {
  for (const outcome of ["correct", "incorrect", "unknown"]) {
    const { dialog, pick } = fixture();
    delete dialog.updateControls;
    dialog.dates.trigger = {};
    dialog.run.session = session();
    dialog.renderRun();
    const feedback = { correct: outcome === "correct", outcome, answer_kind: outcome === "unknown" ? "unknown" : "typed",
      answer: outcome === "unknown" ? null : "original attempt", expected_answer: "server answer" };
    dialog.run.session = session({ phase: "feedback", answered: 1, correct: outcome === "correct" ? 1 : 0, feedback });
    dialog.renderRun();
    assert.equal(pick("answer").readOnly, false);
    assert.equal(pick("answer").value, outcome === "unknown" ? "" : "original attempt");
    assert.equal(pick("unknown").disabled, true);
    assert.equal(pick("check").disabled, true);

    pick("answer").value = feedback.expected_answer;
    dialog.renderRun();
    assert.equal(pick("answer").value, "server answer", "rerenders must not restore the original response");
    let submissions = 0, sounds = 0;
    dialog.run.answer = dialog.run.unknown = () => { submissions++; };
    dialog.successSound = { arm() { sounds++; } };
    await dialog.answer();
    await dialog.answer("unknown");
    assert.equal(submissions, 0, "practice cannot change a committed quiz result or review membership");
    assert.equal(sounds, 0);
    assert.equal(dialog.run.session.feedback, feedback);
    assert.equal(dialog.run.session.correct, outcome === "correct" ? 1 : 0);

    pick("answer").value = "";
    dialog.run.busy = true;
    dialog.renderRun();
    assert.equal(pick("answer").readOnly, true);
    dialog.run.busy = false;
    dialog.run.error = "quizRequestFailed";
    dialog.renderRun();
    dialog.audioError();
    dialog.renderRun();
    assert.equal(pick("answer").value, "", "cleared practice survives a failed Next or audio error");
    assert.equal(pick("answer").readOnly, false);
    assert.equal(pick("next").hidden, false);
  }
});

test("practice text and its feedback marker clear for a new question, results and setup", () => {
  const { dialog, pick } = fixture();
  dialog.run.session = session({ phase: "feedback", answered: 1,
    feedback: { correct: false, answer: "old attempt", expected_answer: "old answer" } });
  dialog.renderRun();
  pick("answer").value = "practice";
  dialog.run.session = session({ question: { id: "next-question", mode: "meaning", modes: ["meaning"], prompt: { meaning: "Next clue" } } });
  dialog.renderRun();
  assert.equal(pick("answer").value, "");
  assert.equal(dialog.feedbackKey, null);
  dialog.run.session.phase = "feedback";
  dialog.run.session.feedback = { correct: false, answer_kind: "unknown", answer: null, expected_answer: "next answer" };
  dialog.renderRun();
  assert.equal(dialog.feedbackKey, "round:next-question");
  pick("answer").value = "practice next answer";
  dialog.run.session = session({ status: "complete", phase: "complete", question: null, answered: 2 });
  dialog.renderRun();
  assert.equal(pick("answer").value, "");
  assert.equal(dialog.feedbackKey, null);
  pick("answer").value = "hidden practice";
  dialog.view = "setup";
  dialog.renderRun();
  assert.equal(pick("answer").value, "");
});

test("wrong and unknown feedback reveal at most two actual saved examples as plain text only after submission", () => {
  for (const outcome of ["incorrect", "unknown"]) {
    const { dialog, pick } = fixture();
    const feedback = { correct: false, outcome, answer_kind: outcome === "unknown" ? "unknown" : "typed",
      answer: outcome === "unknown" ? null : "attempt", expected_answer: "put off", meaning: "<saved meaning>",
      examples: [{ text: "<example one>", translation: "<translation>" }, { text: "Example two." }, { text: "Must be omitted." }] };
    dialog.run.session = session({ feedback });
    dialog.renderRun();
    assert.equal(pick("feedback").children.length, 0, "feedback data cannot become a pre-answer clue");
    dialog.run.session.phase = "feedback";
    dialog.renderRun();
    const lines = pick("feedback").children;
    assert.deepEqual(lines.map((node) => node.textContent), [messages.en[outcome === "unknown" ? "quizUnknown" : "quizIncorrect"],
      "Answer: put off", "<saved meaning>", "<example one>", "Example two."]);
    assert.equal(lines[3].children[0].textContent, "<translation>");
    assert.equal(lines[3].innerHTML, undefined, "saved content must be literal text");
    assert.equal(pick("unknown").hidden, false);
  }
  const { dialog, pick } = fixture();
  dialog.run.session = session({ phase: "feedback", feedback: { correct: true, answer: "x", expected_answer: "x",
    meaning: "No extra reveal", examples: [{ text: "No extra reveal" }] } });
  dialog.renderRun();
  assert.equal(pick("feedback").children.length, 2);
});

test("review and type scope stay independent of Saved and scene choices follow the selected kinds", async () => {
  const { dialog } = fixture(), calls = [];
  dialog.pickers.review.value = "missed";
  dialog.pickers.saved.value = "saved";
  dialog.pickers.type.value = "expression";
  assert.deepEqual(dialog.selection().scope, { favorite: true, date_field: "created_at", kinds: ["expression"], review: "missed" });
  dialog.renderPreview = () => {};
  dialog.refreshPreview = async () => {};
  dialog.api = async (action, args) => {
    calls.push({ action, args });
    return { scenes: [{ name: "At home", count: args.kind === "word" ? 3 : 2 }] };
  };
  await dialog.loadScenes();
  assert.deepEqual(calls.map(({ args }) => args.kind), ["expression"]);
  assert.deepEqual(dialog.sceneCatalog, [{ name: "At home", count: 2 }]);
  calls.length = 0;
  dialog.pickers.type.value = "";
  await dialog.loadScenes();
  assert.deepEqual(calls.map(({ args }) => args.kind), ["word", "expression"]);
  assert.deepEqual(dialog.sceneCatalog, [{ name: "At home", count: 5 }]);
});

test("a correct chime is armed in the submit gesture and only new accepted feedback may play it", async () => {
  for (const accepted of [true, false]) {
    const { dialog, pick } = fixture(), events = [];
    let resolve;
    dialog.stopAudio = () => {};
    dialog.successSound = { arm() { events.push("arm"); return "token"; }, playOnce(key, token) { events.push([key, token]); return Promise.resolve(true); } };
    dialog.run.session = session();
    dialog.run.answer = () => { events.push("request"); return new Promise((done) => { resolve = done; }); };
    pick("answer").value = "server answer";
    const request = dialog.answer();
    assert.deepEqual(events, ["arm", "request"]);
    dialog.run.session = session({ phase: "feedback", answered: 1, correct: 1,
      feedback: { correct: true, answer: "server answer", expected_answer: "server answer" } });
    dialog.run.newlyAcceptedAnswer = accepted ? { key: "1:round:question", source: 1 } : null;
    resolve(true);
    await request;
    assert.equal(document.activeElement, pick("answer"), "revealed answers should be ready for spelling practice");
    assert.deepEqual(events, accepted ? ["arm", "request", ["1:round:question", "token"]] : ["arm", "request"]);
    dialog.renderRun();
    assert.equal(events.length, accepted ? 3 : 2, "rendering and relabeling never play feedback audio");
  }
});

test("late accepted feedback cannot play a success sound after a close or account change", async () => {
  for (const change of ["close", "account"]) {
    const { dialog, pick, source } = fixture();
    let resolve, played = 0;
    dialog.stopAudio = () => {};
    dialog.successSound = { arm: () => "token", playOnce() { played++; return Promise.resolve(true); } };
    dialog.run.session = session();
    dialog.run.answer = () => new Promise((done) => { resolve = done; });
    pick("answer").value = "answer";
    const request = dialog.answer();
    if (change === "close") dialog.root.open = false; else source(2);
    dialog.run.newlyAcceptedAnswer = { key: "old:round:question", source: 1 };
    resolve(true);
    await request;
    assert.equal(played, 0);
  }
});

test("prepared images replace their reserved placeholder only after loading and errors restore it", () => {
  const { dialog, pick } = fixture();
  const data = "data:image/png;base64,aGVsbG8=";
  dialog.run.session = session();
  dialog.run.session.question.prompt.image = { status: "ready", data_url: data, alt: "Do not expose the answer" };
  dialog.renderRun();
  assert.equal(pick("image-content").src, data);
  assert.equal(pick("image-content").hidden, true);
  assert.equal(pick("image").hidden, false);
  assert.equal(pick("image-placeholder").hidden, false);
  assert.equal(pick("image-content").alt, "Image clue");
  pick("image-content").onload();
  assert.equal(pick("image-content").hidden, false);
  assert.equal(pick("image-placeholder").hidden, true);
  assert.equal(pick("question-mode").textContent, messages.en.quizImage);
  pick("image-content").onerror();
  assert.equal(pick("image-content").src, undefined);
  assert.equal(pick("image-content").hidden, true);
  assert.equal(pick("image").hidden, false);
  assert.equal(pick("image-placeholder").hidden, false);
  assert.equal(pick("question-mode").textContent, messages.en.quizImage);
  assert.equal(pick("meaning").hidden, false);
});

test("images clear between questions and stale load events cannot reveal an old image", () => {
  const { dialog, pick } = fixture();
  dialog.renderImage({ status: "ready", data_url: "data:image/webp;base64,aGVsbG8=" });
  const oldLoad = pick("image-content").onload;
  dialog.renderImage(null);
  oldLoad();
  assert.equal(pick("image").hidden, true);
  assert.equal(pick("image-content").src, undefined);
  assert.equal(pick("image-content").hidden, true);
  dialog.renderImage({ status: "ready", data_url: "data:image/webp;base64,aGVsbG8=" });
  oldLoad();
  assert.equal(pick("image-content").hidden, true);
  dialog.renderImage(null);
  for (const data_url of ["https://example.com/answer.jpg", "data:image/svg+xml;base64,aGVsbG8="]) {
    dialog.renderImage({ status: "ready", data_url });
    assert.equal(pick("image-content").src, undefined);
    assert.equal(pick("image").hidden, true);
    assert.equal(pick("image-placeholder").hidden, true);
  }
});

test("Quiz retrieves each current image once without blocking answers and ignores late images across question changes", async () => {
  const { dialog, pick } = fixture(), pending = [], calls = [];
  dialog.api = (action, args) => { calls.push({ action, args }); const response = deferred(); pending.push(response); return response.promise; };
  dialog.run.session = session();
  dialog.renderRun();
  dialog.renderRun();
  const first = dialog.imageRequest;
  await Promise.resolve();
  assert.deepEqual(calls, [{ action: "quiz/image", args: { session_id: "round", question_id: "question" } }]);
  assert.equal(pick("image").hidden, false);
  assert.equal(pick("meaning").hidden, false);
  assert.equal(dialog.run.busy, false);
  dialog.run.session = session({ question: { id: "next-question", mode: "image", modes: ["image"], prompt: { meaning: "Another clue" } } });
  dialog.renderRun();
  const second = dialog.imageRequest;
  await Promise.resolve();
  pending[0].resolve({ status: "ok", image: { status: "ready", data_url: "data:image/png;base64,aGVsbG8=" } });
  await first;
  assert.equal(pick("image-content").src, undefined);
  pending[1].resolve({ status: "ok", image: { status: "not_needed" } });
  await second;
  dialog.renderRun();
  assert.equal(calls.length, 2);
  assert.equal(pick("image").hidden, false);
  assert.equal(pick("question-mode").textContent, messages.en.quizImage);
});

test("turning images off suppresses new requests, clears loaded images and invalidates pending responses", async () => {
  const { dialog, pick } = fixture(), pending = deferred();
  let enabled = true, calls = 0;
  dialog.imagesEnabled = () => enabled;
  dialog.api = () => { calls++; return pending.promise; };
  dialog.run.session = session();
  dialog.renderRun();
  const first = dialog.imageRequest;
  await Promise.resolve();
  enabled = false;
  dialog.renderRun();
  pending.resolve({ status: "ok", image: { status: "ready", data_url: "data:image/png;base64,aGVsbG8=" } });
  await first;
  assert.equal(calls, 1);
  assert.equal(pick("image-content").src, undefined);
  assert.equal(pick("image").hidden, false);
  enabled = true;
  dialog.renderRun();
  await dialog.imageRequest;
  assert.equal(calls, 2);
  pick("image-content").onload();
  assert.equal(pick("image").hidden, false);
  enabled = false;
  dialog.renderRun();
  assert.equal(pick("image").hidden, false);
  assert.equal(pick("image-content").src, undefined);
});

test("image responses cannot cross account changes, closed dialogs or setup transitions", async () => {
  for (const change of ["account", "close", "setup"]) {
    const { dialog, pick, source } = fixture(), pending = deferred();
    dialog.api = () => pending.promise;
    dialog.run.session = session();
    dialog.renderRun();
    const request = dialog.imageRequest;
    await Promise.resolve();
    if (change === "account") source(2);
    else if (change === "close") dialog.root.open = false;
    else { dialog.view = "setup"; dialog.renderRun(); }
    pending.resolve({ status: "ok", image: { status: "ready", data_url: "data:image/png;base64,aGVsbG8=" } });
    await request;
    assert.equal(pick("image-content").src, undefined, change);
    assert.equal(pick("image").hidden, change === "setup", change);
    assert.equal(pick("image-content").hidden, true, change);
  }
});

test("submitted feedback never requests or first reveals a late picture, while already loaded clues stay visible", async () => {
  const { dialog, pick } = fixture(), pending = deferred();
  let calls = 0;
  dialog.api = () => { calls++; return pending.promise; };
  dialog.run.session = session();
  dialog.renderRun();
  const request = dialog.imageRequest;
  await Promise.resolve();
  dialog.run.session = session({ phase: "feedback", answered: 1,
    feedback: { correct: true, answer: "cat", expected_answer: "cat" } });
  dialog.renderRun();
  pending.resolve({ status: "ok", image: { status: "ready", data_url: "data:image/png;base64,aGVsbG8=" } });
  await request;
  assert.equal(calls, 1);
  assert.equal(pick("image-content").src, undefined);
  assert.equal(pick("image").hidden, false);

  const restored = fixture();
  restored.dialog.api = () => { throw new Error("feedback cannot request a picture"); };
  restored.dialog.run.session = session({ phase: "feedback", answered: 1,
    feedback: { correct: true, answer: "cat", expected_answer: "cat" } });
  restored.dialog.renderRun();
  assert.equal(restored.dialog.imageRequest, null);
  assert.equal(restored.pick("image").hidden, false);

  const decoding = fixture();
  decoding.dialog.run.session = session();
  decoding.dialog.run.session.question.prompt.image = { status: "ready", data_url: "data:image/png;base64,aGVsbG8=" };
  decoding.dialog.renderRun();
  const lateDecode = decoding.pick("image-content").onload;
  decoding.dialog.run.session.phase = "feedback";
  decoding.dialog.run.session.feedback = { correct: true, answer: "cat", expected_answer: "cat" };
  decoding.dialog.renderRun();
  lateDecode();
  assert.equal(decoding.pick("image").hidden, false);
  assert.equal(decoding.pick("image-content").src, undefined);

  const loaded = fixture();
  loaded.dialog.run.session = session();
  loaded.dialog.run.session.question.prompt.image = { status: "ready", data_url: "data:image/png;base64,aGVsbG8=" };
  loaded.dialog.renderRun();
  loaded.pick("image-content").onload();
  loaded.dialog.run.session.phase = "feedback";
  loaded.dialog.run.session.feedback = { correct: true, answer: "cat", expected_answer: "cat" };
  loaded.dialog.renderRun();
  assert.equal(loaded.pick("image").hidden, false);
  assert.equal(loaded.pick("question-mode").textContent, messages.en.quizImage);
});

test("Quiz automatically rechecks a failed current image and cancels polling after answer or preference changes", async () => {
  const originalSetTimeout = globalThis.setTimeout, originalClearTimeout = globalThis.clearTimeout;
  const timers = new Map();
  let sequence = 0;
  globalThis.setTimeout = (callback, delay) => { timers.set(++sequence, { callback, delay }); return sequence; };
  globalThis.clearTimeout = timer => timers.delete(timer);
  try {
    const { dialog, pick } = fixture();
    let calls = 0;
    dialog.api = async () => ({ status: "ok", image: ++calls === 1 ? { status: "unavailable" }
      : { status: "ready", data_url: "data:image/png;base64,aGVsbG8=" } });
    dialog.run.session = session();
    dialog.renderRun();
    await dialog.imageRequest;
    assert.equal(calls, 1);
    assert.equal(timers.size, 1);
    const [timerId, timer] = [...timers][0];
    assert.equal(timer.delay, 60_000);
    timers.delete(timerId);
    timer.callback();
    await dialog.imageRequest;
    assert.equal(calls, 2);
    assert.equal(timers.size, 0);
    pick("image-content").onload();
    assert.equal(pick("image").hidden, false);

    dialog.questionImage = { status: "unavailable" };
    dialog.scheduleQuestionImageRetry(dialog.questionImage);
    const stale = [...timers.values()][0].callback;
    dialog.run.session.phase = "feedback";
    dialog.run.session.feedback = { correct: true, answer: "cat", expected_answer: "cat" };
    dialog.renderRun();
    assert.equal(timers.size, 0);
    stale();
    assert.equal(calls, 2);

    dialog.run.session.phase = "question";
    dialog.scheduleQuestionImageRetry({ status: "unavailable" });
    assert.equal(timers.size, 1);
    dialog.imagesEnabled = () => false;
    dialog.renderRun();
    assert.equal(timers.size, 0);
    assert.equal(pick("image").hidden, false);
  } finally {
    globalThis.setTimeout = originalSetTimeout;
    globalThis.clearTimeout = originalClearTimeout;
  }
});

test("a Quiz opened in a hidden page waits for visibility before requesting an image", () => {
  const { dialog } = fixture();
  document.visibilityState = "hidden";
  let calls = 0;
  dialog.api = () => { calls++; return Promise.resolve({ status: "ok", image: { status: "unavailable" } }); };
  dialog.run.session = session();
  dialog.renderRun();
  assert.equal(calls, 0);
  assert.equal(dialog.imageRequest, null);
  assert.equal(dialog.imageRetry.active, true);
  dialog.clearQuestionImage();
});

test("only the newest matching preview can replace totals or expose a resumable round", async () => {
  const { dialog } = fixture(), pending = [];
  dialog.view = "setup";
  dialog.renderPreview = () => {};
  dialog.api = (_, args) => new Promise((resolve) => pending.push({ args, resolve }));
  dialog.pickers.language.value = "en";
  const first = dialog.refreshPreview();
  dialog.pickers.language.value = "fr";
  const latest = dialog.refreshPreview();
  pending[0].resolve({ eligible_count: 50, ready_count: 40, preparing_count: 10, resume_session: { id: "old" } });
  await first;
  assert.equal(dialog.preview, null);
  assert.equal(dialog.previewLoading, true);
  pending[1].resolve({ eligible_count: 2, ready_count: 2, preparing_count: 0, audio_available: true });
  await latest;
  assert.equal(dialog.preview.ready_count, 2);
  assert.equal(dialog.preview.resume_session, undefined);
  assert.equal(pending[1].args.scope.language, "fr");
});

test("an account change suppresses even a successful in-flight preview", async () => {
  const { dialog, source } = fixture();
  dialog.renderPreview = () => {};
  let resolve;
  dialog.api = () => new Promise((done) => { resolve = done; });
  const pending = dialog.refreshPreview();
  source(2);
  resolve({ eligible_count: 9, ready_count: 9, preparing_count: 0 });
  await pending;
  assert.equal(dialog.preview, null);
});

test("readiness copy handles a single eligible item without a plural label", () => {
  const { dialog, pick } = fixture();
  dialog.preview = { eligible_count: 1, ready_count: 1, preparing_count: 0 };
  dialog.renderPreview();
  assert.equal(pick("preview").textContent, "Ready: 1");
  dialog.preview = { eligible_count: 2, ready_count: 1, preparing_count: 1 };
  dialog.renderPreview();
  assert.equal(pick("preview").textContent, "Ready: 1 · Preparing: 1");
});

test("missing contextual examples are explained separately from material preparation", () => {
  const { dialog, pick } = fixture();
  dialog.preview = { eligible_count: 5, ready_count: 3, preparing_count: 0, context_unavailable_count: 2 };
  dialog.renderPreview();
  assert.equal(pick("preview").textContent, "Ready: 3 · 2 need a usable example");
  dialog.preview = { eligible_count: 2, ready_count: 0, preparing_count: 0, context_unavailable_count: 2 };
  dialog.renderPreview();
  assert.equal(pick("preview").textContent, messages.en.quizContextEmpty);
  assert.equal(pick("retry").hidden, true, "an unfixable example is not shown as endlessly preparing");
});

test("removing unavailable audio from Combined refreshes the usable word count", async () => {
  const { dialog } = fixture(), calls = [];
  dialog.mode = "combined";
  dialog.renderPreview = () => {};
  dialog.api = async (_, args) => {
    calls.push(args);
    return { eligible_count: 2, ready_count: args.modes.includes("audio") ? 0 : 2,
      preparing_count: 0, audio_available: false };
  };
  await dialog.refreshPreview();
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[1].modes, ["image", "meaning"]);
  assert.equal(dialog.preview.ready_count, 2);
  assert.equal(dialog.previewLoading, false);
});

test("each opening starts at setup and a queued old close cannot discard the new round", async () => {
  const { dialog, pick } = fixture();
  let abandons = 0, stopped = 0;
  dialog.run = { session: session(), busy: false, error: null,
    abandon() { abandons++; this.session = null; return Promise.resolve(true); } };
  dialog.root.open = false;
  dialog.root.showModal = function () { this.open = true; };
  dialog.flushEditors = async () => true;
  dialog.stopAudio = () => { stopped++; };
  dialog.getFilters = () => ({ language: "en" });
  dialog.relabel = () => {};
  dialog.loadScenes = async () => {};
  pick("answer").value = "old unfinished answer";
  await dialog.open();
  assert.equal(dialog.view, "setup");
  assert.equal(dialog.run.session, null);
  assert.equal(pick("answer").value, "");
  assert.equal(abandons, 1);
  dialog.run.session = session({ id: "new-round" });
  dialog.closed();
  assert.equal(abandons, 1, "the old close event is ignored while the new opening is active");
  assert.equal(dialog.run.session.id, "new-round");
  dialog.root.open = false;
  dialog.dates.close = () => {};
  for (const picker of Object.values(dialog.pickers)) picker.close = () => {};
  dialog.closed();
  assert.equal(abandons, 2);
  assert.equal(dialog.run.session, null);
  assert.equal(stopped, 2);
});

test("backing out discards the unfinished round and returns to a fresh setup without resuming it", () => {
  const { dialog, pick } = fixture();
  let abandoned = 0, previews = 0;
  dialog.stopAudio = () => {};
  dialog.run.session = session();
  dialog.run.abandon = () => { abandoned++; dialog.run.session = null; return Promise.resolve(true); };
  dialog.refreshPreview = () => { previews++; };
  pick("answer").value = "unfinished";
  dialog.configure();
  assert.equal(dialog.view, "setup");
  assert.equal(dialog.run.session, null);
  assert.equal(pick("answer").value, "");
  assert.equal(abandoned, 1);
  assert.equal(previews, 1);
});

test("account invalidation clears private review choices, feedback and in-flight confirmation audio", () => {
  const { dialog, pick } = fixture();
  let reset = 0, abandoned = 0;
  dialog.successSound = { reset() { reset++; } };
  dialog.stopAudio = () => {};
  dialog.run.abandon = () => { abandoned++; dialog.run.session = null; return Promise.resolve(true); };
  dialog.dates.close = dialog.dates.reset = () => {};
  dialog.root.close = () => { dialog.root.open = false; };
  dialog.pickers.review.value = "missed";
  dialog.pickers.type.value = "expression";
  dialog.pickers.saved.value = "not-saved";
  dialog.difficulty = 4;
  dialog.pickers.language.value = "en";
  dialog.pickers.scene.value = "Private scene";
  dialog.run.session = session();
  dialog.invalidate();
  assert.equal(reset, 1);
  assert.equal(abandoned, 1);
  assert.equal(dialog.root.open, false);
  assert.equal(dialog.run.session, null);
  assert.deepEqual(Object.fromEntries(["review", "type", "saved", "language", "scene"].map((name) => [name, dialog.pickers[name].value])),
    { review: "", type: "", saved: "", language: "", scene: "" });
  assert.equal(pick("answer").value, "");
  assert.equal(dialog.difficulty, 2);
  assert.equal(pick("difficulty").value, "2");
});

test("mode and cue controls retain their DOM nodes, focus and single event handlers through refreshes", () => {
  const { dialog, pick } = fixture();
  delete dialog.renderModes;
  let previews = 0;
  dialog.refreshPreview = () => { previews++; };
  dialog.renderModes();
  const mode = dialog.modeButtons.get("meaning"), cue = dialog.cueControls.get("meaning").input;
  mode.focus({ preventScroll: true });
  dialog.preview = { audio_available: false };
  dialog.mode = "combined";
  dialog.cues.delete("audio");
  dialog.renderModes();
  assert.equal(dialog.modeButtons.get("meaning"), mode);
  assert.equal(dialog.cueControls.get("meaning").input, cue);
  assert.equal(document.activeElement, mode);
  assert.equal(pick("modes").replacements, 1);
  assert.equal(pick("cues").replacements, 1);
  cue.checked = false;
  cue.fire("change");
  assert.equal(dialog.cues.has("meaning"), false);
  mode.fire("click");
  assert.equal(dialog.mode, "meaning");
  assert.equal(previews, 2, "relabeling must not register duplicate click or change listeners");
  assert.equal(mode.getAttribute("aria-pressed"), "true");
});


test("old audio rounds honor current per-language capabilities through relabel and settings updates", () => {
  const { dialog, pick } = fixture();
  let capabilities = { cloud_speech: true, speech_languages: ["en"] };
  dialog.supportsAudio = (question) => speechSupportsLanguage(capabilities, question.language);
  dialog.dates.trigger = {};
  delete dialog.updateControls;
  for (const language of ["ko", "ko-KR", undefined, "en-US"]) {
    dialog.run.session = session({ question: { id: `audio-${language}`, mode: "audio", modes: ["audio"],
      prompt: { meaning: "An existing saved clue." }, record_id: 42, language } });
    dialog.renderRun();
    const unsupported = language !== "en-US";
    assert.equal(dialog.canPlayQuestionAudio(), !unsupported);
    assert.equal(pick("play-audio").hidden, unsupported);
    assert.equal(pick("play-audio").disabled, unsupported);
    assert.equal(pick("question-mode").textContent, unsupported ? messages.en.quizMeaning : messages.en.quizAudio);
    dialog.renderRun();
    assert.equal(pick("play-audio").hidden, unsupported, "rerender cannot reveal an unsupported language");
  }
  capabilities = undefined;
  dialog.renderRun();
  assert.equal(pick("play-audio").hidden && pick("play-audio").disabled, true);
});

test("paused Quiz image cues retain the original placeholder and never use embedded ready images or fetch/retry", async () => {
  const { dialog, pick } = fixture();
  delete dialog.imagesReleaseEnabled; // Exercise the public release default, independently of stale settings.
  const staleSettings = { _capabilities: { word_images: true }, word_images_enabled: true };
  dialog.imagesEnabled = () => staleSettings._capabilities.word_images && staleSettings.word_images_enabled;
  let calls = 0;
  dialog.api = async () => { calls++; throw new Error("No image request is allowed while paused"); };
  dialog.run.session = session();
  const prompt = dialog.run.session.question.prompt;
  Object.defineProperty(prompt, "image", { get() { throw new Error("An embedded ready image must not even be inspected while paused"); } });
  dialog.questionImage = { status: "ready", url: "https://upload.wikimedia.org/wikipedia/commons/a/ab/Cat.jpg" };
  dialog.renderRun();
  await Promise.resolve();
  assert.equal(calls, 0);
  assert.equal(dialog.questionImage, null);
  assert.equal(dialog.imageRequest, null);
  assert.equal(dialog.canRetryQuestionImage(), false);
  dialog.scheduleQuestionImageRetry({ status: "unavailable" });
  assert.equal(dialog.imageRetry.active, false);
  assert.equal(dialog.imageRetry.timer, undefined);
  assert.equal(pick("image").hidden, false);
  assert.equal(pick("image-placeholder").hidden, false);
  assert.equal(pick("image-content").hidden, true);
  assert.equal(pick("image-content").src, undefined);
  assert.equal(pick("image-content").onload, null);
  assert.equal(pick("image-credit").hidden, true);
  assert.equal(pick("image-credit").children.length, 0);
  assert.equal(pick("question-mode").textContent, messages.en.quizImage);
  assert.equal(pick("meaning").hidden, false);
  dialog.renderImage({ status: "ready", data_url: "data:image/png;base64,aGVsbG8=" });
  assert.equal(pick("image-content").src, undefined, "direct cached-ready rendering is gated too");
  dialog.renderRun();
  assert.equal(calls, 0, "relabel and rerender cannot restart image work");
  dialog.run.session = session({ question: { id: "context-only", mode: "meaning", modes: ["meaning"], prompt: { meaning: "Existing clue" } } });
  dialog.renderRun();
  assert.equal(pick("image").hidden, true);
  assert.equal(pick("image-placeholder").hidden, true);
  assert.equal(calls, 0);
  assert.equal(staleSettings.word_images_enabled, true);
});

test("pausing an already loaded or pending Quiz image clears sources and ignores late callbacks/responses", async () => {
  for (const state of ["loaded", "pending"]) {
    const { dialog, pick } = fixture();
    const pending = deferred();
    dialog.api = () => pending.promise;
    dialog.run.session = session();
    if (state === "loaded") dialog.run.session.question.prompt.image = { status: "ready", data_url: "data:image/png;base64,aGVsbG8=" };
    dialog.renderRun();
    const request = dialog.imageRequest, load = pick("image-content").onload;
    if (load) load();
    dialog.imagesReleaseEnabled = () => false;
    dialog.renderRun();
    load?.();
    pending.resolve({ status: "ok", image: { status: "ready", data_url: "data:image/png;base64,aGVsbG8=" } });
    await request;
    assert.equal(pick("image").hidden, false, state);
    assert.equal(pick("image-placeholder").hidden, false, state);
    assert.equal(pick("image-content").src, undefined, state);
    assert.equal(pick("image-content").hidden, true, state);
    assert.equal(pick("image-credit").children.length, 0, state);
    assert.equal(dialog.imageView.loaded, false, state);
  }
});

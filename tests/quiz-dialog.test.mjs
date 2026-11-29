import assert from "node:assert/strict";
import test from "node:test";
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

function fixture() {
  const nodes = new Map(), dialog = Object.create(QuizDialog.prototype);
  const pick = (name) => { if (!nodes.has(name)) nodes.set(name, new Node()); return nodes.get(name); };
  globalThis.document = { createElement: (tag) => new Node(tag) };
  let source = 1;
  const picker = () => ({ value: "", setValue(value) { this.value = value; }, setLabel() {}, setOptions() {}, button: {} });
  Object.assign(dialog, {
    root: { open: true, dataset: {}, setAttribute() {} }, pick, generation: 0, previewVersion: 0, sceneVersion: 0,
    view: "round", mode: "random", cues: new Set(["image", "audio", "meaning"]),
    pickers: { language: picker(), saved: picker(), scene: picker(), count: { ...picker(), value: "10" } },
    dates: { from: "", through: "" }, sceneCatalog: [],
    getSource: () => source, t: (key, params = {}) => (messages.en[key] || key).replace(/\{(\w+)\}/g, (_, name) => params[name] ?? ""),
    run: { session: null, busy: false, error: null },
    renderModes() {}, updateControls() {},
  });
  return { dialog, pick, source: (value) => { source = value; } };
}

const session = (patch = {}) => ({ id: "round", status: "active", phase: "question", total: 2, answered: 0, correct: 0,
  question: { id: "question", mode: "image", modes: ["image"], prompt: { image: { status: "placeholder" }, meaning: "A server-prepared clue." } },
  feedback: null, ...patch });

test("image placeholders show their meaning clue and no correct answer appears before a server-confirmed attempt", () => {
  const { dialog, pick } = fixture();
  dialog.run.session = session({ feedback: { correct: true, answer: "not submitted", expected_answer: "Hidden expected answer" } });
  dialog.renderRun();
  assert.equal(pick("image").hidden, false);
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
  assert.equal(pick("unknown").hidden, true);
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

test("prepared images replace the placeholder only after loading and restore the clue on failure", () => {
  const { dialog, pick } = fixture();
  const data = "data:image/png;base64,aGVsbG8=";
  dialog.run.session = session();
  dialog.run.session.question.prompt.image = { status: "ready", data_url: data, alt: "Do not expose the answer" };
  dialog.renderRun();
  assert.equal(pick("image-content").src, data);
  assert.equal(pick("image-content").hidden, true);
  assert.equal(pick("image-placeholder").hidden, false);
  assert.equal(pick("image-content").alt, undefined);
  pick("image-content").onload();
  assert.equal(pick("image-content").hidden, false);
  assert.equal(pick("image-placeholder").hidden, true);
  pick("image-content").onerror();
  assert.equal(pick("image-content").src, undefined);
  assert.equal(pick("image-content").hidden, true);
  assert.equal(pick("image-placeholder").hidden, false);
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
    assert.equal(pick("image-placeholder").hidden, false);
  }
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

import { Picker } from "./picker.js";
import { DateRange } from "./date-range.js";
import { openDialog, closeDialog } from "./motion.js";
import { sceneLabel, sceneSelection } from "./scene-model.js";
import { QuizRun, QUIZ_MODES, QUIZ_CUES, QUIZ_KINDS, QUIZ_DIFFICULTIES, quizSelection } from "./quiz-model.js";
import { QuizSuccessSound } from "./quiz-sound.js";
import { QuizProgress } from "./quiz-progress.js";
import { WordImageView, WordImageRetry, wordImageSource, WORD_IMAGES_RELEASE_ENABLED } from "./word-images.js";

const modeKeys = { random: "quizRandom", image: "quizImage", audio: "quizAudio", meaning: "quizMeaning", combined: "quizCombined" };
const difficultyKeys = ["quizDifficultyEasy", "quizDifficultyBalanced", "quizDifficultyChallenging", "quizDifficultyHardest"];
const difficultyExamples = ["Sa__ove", "Sa___ve", "S_____e", "_______"];

/** One shared modal configures and presents a server-owned vocabulary round. */
export class QuizDialog {
  constructor(root, helpers) {
    this.root = root;
    Object.assign(this, { getSource: () => 0, stopAudio: () => {}, imagesEnabled: () => true, imagesReleaseEnabled: () => WORD_IMAGES_RELEASE_ENABLED, ...helpers });
    this.pick = (name) => root.querySelector(`#quiz-${name}`);
    this.view = "setup";
    this.mode = "random";
    this.difficulty = 2;
    this.cues = new Set(QUIZ_CUES);
    this.generation = this.previewVersion = this.sceneVersion = 0;
    this.sceneCatalog = [];
    this.pickers = {};
    for (const name of ["review", "type", "language", "saved", "scene", "count"]) {
      this.pickers[name] = new Picker(this.pick(name), {
        label: name, value: name === "count" ? "10" : "", onChange: () => {
          if (name === "language" || name === "type") void this.loadScenes();
          else void this.refreshPreview();
        },
      });
    }
    this.dates = new DateRange(this.pick("range"), {
      t: this.t, getLocale: this.getLocale, onChange: () => void this.refreshPreview(),
      onOpenChange: () => this.updateControls(),
    });
    this.progress = new QuizProgress({ fill: this.pick("progress-fill"), head: this.pick("progress-head"), streak: this.pick("progress-streak") });
    this.run = new QuizRun({
      api: this.api, getSource: this.getSource,
      canCommit: () => this.root.open && !this.root.dataset.closing,
      onChange: () => this.renderRun(),
    });
    this.successSound = helpers.successSound || new QuizSuccessSound({ canPlay: () => this.root.open && !this.root.dataset.closing
      && this.view === "round" && this.run.sessionSource === this.getSource() });
    this.pick("setup").addEventListener("submit", (event) => { event.preventDefault(); void this.start(); });
    this.pick("answer-form").addEventListener("submit", (event) => { event.preventDefault(); void this.answer(); });
    this.pick("unknown").addEventListener("click", () => void this.answer("unknown"));
    this.pick("answer").addEventListener("input", () => this.updateControls());
    this.pick("difficulty").addEventListener("input", () => this.changeDifficulty());
    this.pick("next").addEventListener("click", () => void this.next());
    this.pick("retry").addEventListener("click", () => void (this.sceneError ? this.loadScenes() : this.refreshPreview()));
    this.pick("new").addEventListener("click", () => this.configure());
    this.pick("finish").addEventListener("click", () => void closeDialog(this.root));
    this.pick("back").addEventListener("click", () => this.configure());
    this.pick("play-audio").addEventListener("click", () => {
      const recordId = this.run.session?.question?.record_id;
      if (!this.canPlayQuestionAudio() || this.run.busy) return;
      this.audioFailed = false;
      this.renderFeedback();
      Promise.resolve(this.playAudio?.(recordId, this.pick("play-audio"))).catch(() => this.audioError());
    });
    root.addEventListener("close", () => this.closed());
    this.relabel();
  }

  isCurrent(version, type = "generation", source = this.getSource()) {
    return version === this[type] && source === this.getSource() && this.root.open && !this.root.dataset.closing;
  }

  closed() {
    if (this.root.open) return; // Ignore a queued close event from an older opening.
    ++this.generation; ++this.previewVersion; ++this.sceneVersion;
    this.successSound?.reset();
    this.progress?.reset();
    this.resetFeedbackReveal();
    this.clearQuestionImage();
    this.renderImage(null);
    void this.run.abandon();
    this.dates.close();
    Object.values(this.pickers).forEach((picker) => picker.close());
    this.stopAudio();
  }

  async open() {
    const source = this.getSource();
    if (!(await this.flushEditors()) || source !== this.getSource()) return;
    this.stopAudio();
    this.successSound?.reset();
    this.progress?.reset();
    this.resetFeedbackReveal();
    void this.run.abandon();
    this.questionId = null;
    this.pick("answer").value = "";
    if (!this.initialized) {
      const current = this.getFilters();
      this.pickers.language.setValue(current.language || "");
      this.pickers.scene.setValue(current.scene || "");
      this.initialized = true;
    }
    ++this.generation;
    this.view = "setup";
    this.audioFailed = false;
    this.statusKey = null;
    this.relabel();
    openDialog(this.root);
    await this.loadScenes();
  }

  selection() {
    return quizSelection({ language: this.pickers.language.value, scene: this.pickers.scene.value,
      saved: this.pickers.saved.value, count: Number(this.pickers.count.value), mode: this.mode,
      review: this.pickers.review.value, kinds: this.pickers.type.value ? [this.pickers.type.value] : QUIZ_KINDS,
      difficulty: this.difficulty,
      modes: [...this.cues], from: this.dates.from, through: this.dates.through });
  }

  relabel() {
    this.pick("progress").setAttribute("aria-label", this.t("quizProgressLabel"));
    this.pick("play-audio").setAttribute("aria-label", this.t("quizPlayAudio"));
    this.pick("play-audio").title = this.t("quizPlayAudio");
    const language = this.pickers.language;
    language.setLabel(this.t("notebook"));
    language.setOptions([{ value: "", label: this.t("allLanguages") }, ...this.getCatalog().languages.map((value) => ({
      value, label: this.languageName(value),
    }))]);
    this.pickers.saved.setLabel(this.t("savedFilterLabel"));
    this.pickers.saved.setOptions([["", "allEntries"], ["saved", "savedFilter"], ["not-saved", "notSavedFilter"]]
      .map(([value, key]) => ({ value, label: this.t(key) })));
    this.pickers.review.setLabel(this.t("quizReviewScope"));
    this.pickers.review.setOptions([["", "quizAllEligible"], ["missed", "quizPreviouslyMissed"]]
      .map(([value, key]) => ({ value, label: this.t(key) })));
    this.pickers.type.setLabel(this.t("kind"));
    this.pickers.type.setOptions([["", "quizAllTypes"], ["word", "word"], ["expression", "expression"]]
      .map(([value, key]) => ({ value, label: this.t(key) })));
    this.pickers.count.setLabel(this.t("quizLength"));
    this.pickers.count.setOptions([10, 20, 50].map((value) => ({ value: String(value), label: this.t("quizItemCount", { count: value }) })));
    this.renderScenes();
    this.renderModes();
    this.renderDifficulty();
    this.dates.render();
    this.renderRun();
    this.renderPreview();
  }

  renderDifficulty() {
    const difficulty = this.difficulty ?? 2;
    const label = this.t(difficultyKeys[difficulty - 1]);
    this.pick("difficulty").value = String(difficulty);
    this.pick("difficulty").setAttribute("aria-valuetext", label);
    this.pick("difficulty-value").textContent = label;
    this.pick("difficulty-preview").textContent = `I love ${difficultyExamples[difficulty - 1]}.`;
    const stops = this.pick("difficulty-stops");
    stops.setAttribute("aria-label", this.t("quizDifficulty"));
    if (!this.difficultyStops) {
      this.difficultyStops = QUIZ_DIFFICULTIES.map((level) => {
        const button = document.createElement("button");
        button.type = "button";
        button.className = "quiz-difficulty-stop";
        button.addEventListener("click", () => {
          this.pick("difficulty").value = String(level);
          this.changeDifficulty();
        });
        return button;
      });
      stops.replaceChildren(...this.difficultyStops);
    }
    this.difficultyStops.forEach((button, index) => {
      const label = this.t(difficultyKeys[index]);
      button.setAttribute("aria-label", label);
      button.setAttribute("aria-pressed", String(index + 1 === difficulty));
      button.title = label;
      button.disabled = !!this.run.busy;
    });
  }

  changeDifficulty() {
    const difficulty = Number(this.pick("difficulty").value);
    if (this.run.busy || !QUIZ_DIFFICULTIES.includes(difficulty)) { this.renderDifficulty(); return; }
    if (difficulty === this.difficulty) return;
    this.difficulty = difficulty;
    this.renderDifficulty();
    void this.refreshPreview();
  }

  missingContext() {
    const session = this.run.session;
    return session?.status === "active" && session.phase === "question" && session.difficulty !== undefined
      && !(typeof session.question?.prompt?.context === "string" && session.question.prompt.context.trim());
  }

  renderModes() {
    const host = this.pick("modes"), cues = this.pick("cues");
    const audioAvailable = this.preview?.audio_available ?? this.audioAvailable;
    host.setAttribute("aria-label", this.t("quizFormat"));
    if (!this.modeButtons) {
      this.modeButtons = new Map();
      host.replaceChildren(...QUIZ_MODES.map((mode) => {
        const button = document.createElement("button");
        button.type = "button";
        button.className = "quiz-mode";
        button.dataset.quizMode = mode;
        button.addEventListener("click", () => {
          this.mode = mode;
          this.renderModes();
          void this.refreshPreview();
        });
        this.modeButtons.set(mode, button);
        return button;
      }));
      this.cueControls = new Map();
      cues.replaceChildren(...QUIZ_CUES.map((cue) => {
        const label = document.createElement("label"), input = document.createElement("input"), text = document.createElement("span");
        input.type = "checkbox";
        input.value = cue;
        input.dataset.quizCue = cue;
        input.addEventListener("change", () => {
          input.checked ? this.cues.add(cue) : this.cues.delete(cue);
          void this.refreshPreview();
        });
        label.append(input, text);
        this.cueControls.set(cue, { input, text });
        return label;
      }));
    }
    for (const [mode, button] of this.modeButtons) {
      button.textContent = this.t(modeKeys[mode]);
      button.setAttribute("aria-pressed", String(this.mode === mode));
      button.disabled = !!this.run.busy || (mode === "audio" && audioAvailable === false);
    }
    this.pick("combined").hidden = this.mode !== "combined";
    for (const [cue, { input, text }] of this.cueControls) {
      input.checked = this.cues.has(cue);
      input.disabled = !!this.run.busy || (cue === "audio" && audioAvailable === false);
      text.textContent = this.t(modeKeys[cue]);
    }
  }

  renderScenes() {
    const choices = this.sceneCatalog.map(({ name, count }) => ({ value: name, label: sceneLabel(name, this.t), count }));
    const selected = this.pickers.scene.value;
    if (selected && !choices.some(({ value }) => value === selected)) choices.unshift({ value: selected, label: sceneLabel(selected, this.t) });
    this.pickers.scene.setLabel(this.t("scene"));
    this.pickers.scene.setOptions([{ value: "", label: this.t("allScenes") }, ...choices]);
    this.pickers.scene.button.disabled = !!this.sceneLoading || this.run.busy;
  }

  async loadScenes() {
    const version = ++this.sceneVersion, source = this.getSource();
    this.sceneLoading = true;
    this.sceneError = false;
    ++this.previewVersion;
    this.preview = null;
    this.renderScenes();
    this.renderPreview();
    try {
      const kinds = this.pickers.type.value ? [this.pickers.type.value] : QUIZ_KINDS;
      const results = await Promise.all(kinds.map((kind) => this.api("scenes/list", {
        language: this.pickers.language.value || null, kind, include_variants: true,
      })));
      if (!this.isCurrent(version, "sceneVersion", source)) return;
      const counts = new Map();
      for (const result of results) {
        if (!Array.isArray(result.scenes)) throw new Error();
        for (const { name, count } of result.scenes) counts.set(name, (counts.get(name) || 0) + count);
      }
      this.sceneCatalog = [...counts].map(([name, count]) => ({ name, count })).sort((a, b) => a.name.localeCompare(b.name));
      this.pickers.scene.setValue(sceneSelection(this.sceneCatalog, this.pickers.scene.value));
    } catch {
      if (this.isCurrent(version, "sceneVersion", source)) this.sceneError = true;
    } finally {
      if (this.isCurrent(version, "sceneVersion", source)) {
        this.sceneLoading = false;
        this.renderScenes();
        if (this.sceneError) this.renderPreview();
        else await this.refreshPreview();
      }
    }
  }

  async refreshPreview() {
    if (!this.root.open || this.root.dataset.closing || this.sceneLoading) return;
    const version = ++this.previewVersion, source = this.getSource();
    this.preview = null;
    this.previewError = false;
    this.statusKey = null;
    let selection;
    try { selection = this.selection(); }
    catch (error) { this.previewLoading = false; this.statusKey = error.message; this.renderPreview(); return; }
    this.previewLoading = true;
    this.renderPreview();
    try {
      const preview = await this.api("quiz/preview", selection);
      if (!this.isCurrent(version, "previewVersion", source)) return;
      if (![preview.eligible_count, preview.ready_count, preview.preparing_count].every((count) => Number.isSafeInteger(count) && count >= 0)
          || preview.ready_count > preview.eligible_count || preview.preparing_count > preview.eligible_count
          || (preview.context_unavailable_count !== undefined && (!Number.isSafeInteger(preview.context_unavailable_count)
            || preview.context_unavailable_count < 0 || preview.context_unavailable_count > preview.eligible_count)))
        throw new Error();
      this.preview = preview;
      this.audioAvailable = preview.audio_available;
      if (preview.audio_available === false && this.cues.delete("audio")) {
        this.renderModes();
        // Removing an unavailable cue changes which words the server can use.
        if (this.mode === "combined") { await this.refreshPreview(); return; }
      }
    } catch {
      if (this.isCurrent(version, "previewVersion", source)) this.previewError = true;
    } finally {
      if (this.isCurrent(version, "previewVersion", source)) {
        this.previewLoading = false;
        this.renderModes();
        this.renderPreview();
      }
    }
  }

  renderPreview() {
    let key = this.statusKey;
    if (!key) key = this.sceneError || this.previewError ? "quizPreviewFailed"
      : this.sceneLoading || this.previewLoading || !this.preview ? "quizLoading"
      : this.mode === "audio" && this.preview.audio_available === false ? "quizAudioUnavailable"
      : !this.preview.eligible_count ? "quizEmpty"
      : !this.preview.ready_count ? this.preview.preparing_count ? "quizPreparing" : this.preview.context_unavailable_count ? "quizContextEmpty" : "quizEmpty"
      : this.preview.preparing_count ? "quizReadyPreparing" : "quizReady";
    let text = this.t(key, { count: this.preview?.ready_count ?? 0, preparing: this.preview?.preparing_count ?? 0 });
    if (["quizReady", "quizReadyPreparing", "quizPreparing"].includes(key) && this.preview?.context_unavailable_count)
      text += ` · ${this.t("quizContextMissingCount", { count: this.preview.context_unavailable_count })}`;
    this.pick("preview").textContent = text;
    this.pick("retry").hidden = !(this.sceneError || this.previewError || (this.preview && !this.preview.ready_count && this.preview.preparing_count));
    this.updateControls();
  }

  updateControls() {
    const busy = this.run.busy;
    const audioAvailable = this.preview?.audio_available ?? this.audioAvailable;
    let valid = true;
    try { this.selection(); } catch { valid = false; }
    this.pick("start").disabled = busy || this.sceneLoading || this.previewLoading || this.sceneError || this.previewError
      || this.dates.expanded || !valid || !this.preview?.ready_count || (this.mode === "audio" && audioAvailable === false);
    for (const [name, picker] of Object.entries(this.pickers)) picker.button.disabled = busy || (name === "scene" && this.sceneLoading);
    this.dates.trigger.disabled = busy;
    this.pick("difficulty").disabled = busy;
    this.difficultyStops?.forEach((button) => { button.disabled = busy; });
    this.pick("modes").querySelectorAll("button").forEach((button) => {
      button.disabled = busy || (button.dataset.quizMode === "audio" && audioAvailable === false);
    });
    this.pick("cues").querySelectorAll("input").forEach((input) => {
      input.disabled = busy || (input.value === "audio" && audioAvailable === false);
    });
    const answered = this.run.session?.phase === "feedback";
    const missingContext = this.missingContext();
    this.pick("answer").readOnly = busy || missingContext || !!this.run.answerUnconfirmed;
    this.pick("check").disabled = busy || missingContext || answered || this.run.pendingAnswerKind === "unknown" || !this.pick("answer").value.trim();
    this.pick("unknown").disabled = busy || missingContext || answered || this.run.pendingAnswerKind === "typed";
    this.pick("next").disabled = busy;
    this.pick("play-audio").disabled = busy || !this.canPlayQuestionAudio();
    this.pick("back").disabled = busy;
    this.pick("finish").disabled = busy;
    this.pick("new").disabled = busy;
    this.root.setAttribute("aria-busy", String(busy));
  }

  async start() {
    if (this.dates.expanded) { this.statusKey = "calendarConfirmFirst"; this.renderPreview(); return; }
    let selection;
    try { selection = this.selection(); }
    catch (error) { this.statusKey = error.message; this.renderPreview(); return; }
    if (!this.preview?.ready_count || this.sceneLoading || this.previewLoading || this.sceneError || this.previewError) return;
    const generation = this.generation, source = this.getSource();
    if (await this.run.start(selection) && this.isCurrent(generation, "generation", source)) this.showSession();
  }

  showSession() {
    const session = this.run.session;
    if (["empty", "preparing", "abandoned"].includes(session?.status)) {
      this.statusKey = session.status === "abandoned" ? "quizEnded" : session.status === "empty"
        ? this.preview?.context_unavailable_count ? "quizContextEmpty" : "quizEmpty" : "quizPreparing";
      this.renderPreview();
      return;
    }
    this.view = "round";
    this.dates.close();
    Object.values(this.pickers).forEach((picker) => picker.close());
    this.renderRun();
    if (session?.status === "active" && session.phase === "question") this.pick("answer").focus({ preventScroll: true });
  }

  async answer(answerKind = "typed") {
    if (this.run.busy || this.missingContext() || this.run.session?.phase !== "question"
        || (this.run.pendingAnswerKind && this.run.pendingAnswerKind !== answerKind)) return;
    const generation = this.generation, source = this.getSource();
    this.stopAudio();
    const soundToken = answerKind === "typed" ? this.successSound?.arm() : null;
    if (answerKind === "unknown") this.successSound?.stop();
    if (answerKind === "unknown") this.pick("answer").value = "";
    const request = answerKind === "unknown" ? this.run.unknown() : this.run.answer(this.pick("answer").value);
    if (await request && this.isCurrent(generation, "generation", source)) {
      const accepted = this.run.newlyAcceptedAnswer;
      if (accepted?.source === source) {
        try { this.successSound?.playOnce(accepted.key, soundToken)?.catch(() => {}); } catch { /* Feedback never waits for sound. */ }
      }
      this.renderRun();
      this.pick("answer").focus({ preventScroll: true });
    }
  }

  async next() {
    const generation = this.generation, source = this.getSource();
    this.stopAudio();
    this.successSound?.stop();
    if (await this.run.next() && this.isCurrent(generation, "generation", source)) {
      this.renderRun();
      (this.run.session?.status === "complete" ? this.pick("new") : this.pick("answer")).focus({ preventScroll: true });
    }
  }

  configure() {
    this.stopAudio();
    this.successSound?.reset();
    this.progress?.reset();
    this.resetFeedbackReveal();
    this.view = "setup";
    void this.run.abandon();
    this.questionId = null;
    this.pick("answer").value = "";
    this.statusKey = null;
    this.renderRun();
    void this.refreshPreview();
  }

  audioError() { this.audioFailed = true; this.renderFeedback(); }

  cancelFeedbackReveal() {
    const current = this.feedbackReveal;
    this.feedbackReveal = null;
    current?.preference?.removeEventListener?.("change", current.onPreference);
    try { current?.animation.cancel(); } catch { /* Content remains visible without motion. */ }
  }

  resetFeedbackReveal() {
    this.cancelFeedbackReveal();
    this.feedbackRevealed?.clear();
    this.feedbackMarkup = null;
  }

  revealFeedback(identity) {
    if (!identity || !this.root.open || this.root.dataset.closing) { this.cancelFeedbackReveal(); return; }
    this.feedbackRevealed ||= new Set();
    if (this.feedbackRevealed.has(identity)) return;
    this.feedbackRevealed.add(identity);
    this.cancelFeedbackReveal();
    const box = this.pick("feedback");
    const preference = this.feedbackMotionPreference ||= globalThis.matchMedia?.("(prefers-reduced-motion: reduce)");
    if (preference?.matches || !box.animate) return;
    try {
      const animation = box.animate([
        { opacity: 0, transform: "translateY(4px)" },
        { opacity: 1, transform: "translateY(0)" },
      ], { duration: 280, easing: "cubic-bezier(.2,.8,.2,1)", fill: "none" });
      const current = { animation, preference, onPreference: () => {
        if (preference?.matches && this.feedbackReveal === current) this.cancelFeedbackReveal();
      } };
      this.feedbackReveal = current;
      const finish = () => {
        preference?.removeEventListener?.("change", current.onPreference);
        if (this.feedbackReveal === current) this.feedbackReveal = null;
      };
      Promise.resolve(animation.finished).then(finish, finish);
      preference?.addEventListener?.("change", current.onPreference);
    } catch { this.cancelFeedbackReveal(); }
  }

  renderFeedback() {
    const feedback = this.run.session?.feedback;
    const box = this.pick("feedback");
    const rows = [];
    let identity = null;
    box.classList.toggle("error", !!this.run.error || this.audioFailed);
    if (this.run.error || this.audioFailed) {
      rows.push({ text: this.t(this.run.error || "quizAudioFailed") });
    }
    if (this.view === "round" && this.run.session?.phase === "feedback" && feedback) {
      identity = JSON.stringify([this.getSource(), this.run.session.id, this.run.session.question?.id]);
      const unknown = feedback.outcome === "unknown";
      rows.push({ className: unknown ? "quiz-unknown" : feedback.correct ? "quiz-correct" : "quiz-incorrect",
        text: this.t(unknown ? "quizUnknown" : feedback.correct ? "quizCorrect" : "quizIncorrect") },
      { className: "quiz-expected", text: this.t("quizExpected", { answer: feedback.expected_answer }) });
      if (!feedback.correct) {
        if (typeof feedback.meaning === "string" && feedback.meaning.trim()) {
          rows.push({ className: "quiz-feedback-meaning", text: feedback.meaning });
        }
        const examples = Array.isArray(feedback.examples) ? feedback.examples.slice(0, 2) : [];
        for (const example of examples) {
          if (typeof example?.text !== "string" || !example.text.trim()) continue;
          rows.push({ className: "quiz-feedback-example", text: example.text,
            ...(typeof example.translation === "string" && example.translation.trim() ? { translation: example.translation } : {}) });
        }
      }
    }
    const markup = JSON.stringify(rows);
    if (markup !== this.feedbackMarkup) {
      box.replaceChildren(...rows.map(({ className, text, translation }) => {
        const line = document.createElement("p");
        if (className) line.className = className;
        line.textContent = text;
        if (translation) {
          const detail = document.createElement("span");
          detail.className = "quiz-example-translation";
          detail.textContent = translation;
          line.append(detail);
        }
        return line;
      }));
      this.feedbackMarkup = markup;
    }
    this.revealFeedback(identity);
  }

  renderRun() {
    const session = this.run.session;
    if (session?.status === "abandoned") { this.view = "setup"; this.statusKey = "quizEnded"; }
    const round = this.view === "round" && !!session;
    const complete = round && session.status === "complete";
    this.pick("setup").hidden = round;
    this.pick("round").hidden = !round || complete;
    this.pick("results").hidden = !complete;
    if (!round || complete) {
      this.clearQuestionImage();
      this.renderImage(null);
      this.questionId = this.feedbackKey = null;
      this.pick("answer").value = "";
      this.pick("context").textContent = "";
    }
    if (round) {
      this.pick("progress-text").textContent = this.t("quizProgress", { answered: session.answered, total: session.total });
      this.pick("progress").max = Math.max(1, session.total);
      this.pick("progress").value = session.answered;
    }
    if (round && !complete) this.progress?.update(session, this.getSource());
    else this.progress?.reset();
    if (complete) {
      this.pick("score").textContent = this.t("quizScore", { correct: session.correct, total: session.answered });
      const countsKnown = [session.incorrect, session.unknown].every((value) => Number.isSafeInteger(value) && value >= 0);
      this.pick("outcomes").hidden = !countsKnown;
      this.pick("outcomes").textContent = countsKnown ? this.t("quizOutcomeCounts", { incorrect: session.incorrect, unknown: session.unknown }) : "";
      this.pick("skipped").hidden = !session.skipped;
      this.pick("skipped").textContent = this.t("quizSkipped", { count: session.skipped || 0 });
    } else if (round && session.question) {
      const question = session.question, prompt = question.prompt || {};
      const changed = this.questionId !== question.id;
      if (changed) {
        this.questionId = question.id;
        this.feedbackKey = null;
        this.pick("answer").value = "";
        this.audioFailed = false;
      }
      const context = typeof prompt.context === "string" ? prompt.context.trim() : "";
      const missingContext = this.missingContext();
      this.pick("question-instruction").textContent = this.t(context ? "quizCompleteSentence" : "quizWriteWord");
      this.renderQuestionMode();
      this.pick("context").hidden = !context && !missingContext;
      this.pick("context").classList.toggle("error", missingContext);
      this.pick("context").textContent = missingContext ? this.t("quizContextUnavailable") : context;
      this.pick("meaning").hidden = missingContext || !prompt.meaning;
      this.pick("meaning").textContent = !missingContext && typeof prompt.meaning === "string" ? prompt.meaning : "";
      this.pick("meaning").classList.toggle("quiz-meaning-secondary", !!context);
      this.renderQuestionImage(question, prompt);
      this.pick("play-audio").hidden = !this.canPlayQuestionAudio();
      const answered = session.phase === "feedback";
      const feedbackKey = `${session.id}:${question.id}`;
      if (answered && this.feedbackKey !== feedbackKey) {
        this.feedbackKey = feedbackKey;
        // After reveal this field is scratch practice, never another submission.
        this.pick("answer").value = typeof session.feedback?.answer === "string" ? session.feedback.answer : "";
      }
      this.pick("check").hidden = answered;
      this.pick("unknown").hidden = false;
      this.pick("next").hidden = !answered;
      this.pick("check").textContent = this.t(this.run.pendingAnswerKind === "typed" ? "quizRetryAnswer" : "quizCheck");
      this.pick("unknown").textContent = this.t(this.run.pendingAnswerKind === "unknown" ? "quizRetryUnknown" : "quizDontKnow");
      this.pick("next").textContent = this.t(session.answered >= session.total ? "quizShowResults" : "quizNext");
    }
    this.renderFeedback();
    if (session?.status === "abandoned") this.renderPreview();
    this.updateControls();
  }

  canPlayQuestionAudio() {
    const question = this.run.session?.question;
    return !!question?.record_id && this.supportsAudio?.(question) !== false;
  }

  renderQuestionMode() {
    const question = this.run.session?.question;
    if (!question) return;
    const modes = (question.modes || [question.mode]).flatMap((mode) => (mode === "image" && !this.imageView?.loaded && !this.imageView?.showPlaceholder)
      || (mode === "audio" && !this.canPlayQuestionAudio())
      ? question.prompt?.meaning ? ["meaning"] : [] : [mode]);
    this.pick("question-mode").textContent = [...new Set(modes)].map((mode) => this.t(modeKeys[mode] || "quizMeaning")).join(" · ");
    this.pick("question-mode").hidden = !modes.length;
  }

  clearQuestionImage() {
    this.imageRetry?.clear();
    this.questionImageVersion = (this.questionImageVersion || 0) + 1;
    this.questionImageKey = null;
    this.questionImage = null;
    this.questionImageAttempted = false;
    this.imageRequest = null;
  }

  imageFeatureEnabled() {
    return (this.imagesReleaseEnabled?.() ?? WORD_IMAGES_RELEASE_ENABLED) === true;
  }

  canRetryQuestionImage() {
    const session = this.run.session, question = session?.question;
    return this.imageFeatureEnabled() && this.imagesEnabled?.() !== false && this.view === "round" && this.root.open && !this.root.dataset.closing
      && session?.status === "active" && session.phase === "question" && question
      && (question.modes || [question.mode]).includes("image")
      && this.questionImageKey === JSON.stringify([this.getSource(), session.id, question.id]);
  }

  scheduleQuestionImageRetry(image) {
    this.imageRetry ||= new WordImageRetry({ releaseEnabled: this.imageFeatureEnabled(), canRun: () => this.canRetryQuestionImage(), retry: () => {
      if (!this.canRetryQuestionImage()) return;
      this.questionImage = null;
      this.questionImageAttempted = false;
      const question = this.run.session.question;
      this.renderQuestionImage(question, question.prompt || {});
      return this.imageRequest;
    } });
    this.imageRetry.schedule(image);
  }

  renderQuestionImage(question, prompt) {
    const session = this.run.session, source = this.getSource();
    const enabled = this.imageFeatureEnabled() && this.imagesEnabled?.() !== false;
    if (!enabled || !(question.modes || [question.mode]).includes("image")) {
      this.clearQuestionImage();
      this.renderImage(null);
      return;
    }
    const key = JSON.stringify([source, session.id, question.id]);
    if (this.questionImageKey !== key) {
      this.clearQuestionImage();
      this.renderImage(null);
      this.questionImageKey = key;
      this.questionImage = wordImageSource(prompt.image) ? prompt.image : null;
    }
    if (session.phase !== "question") this.imageRetry?.clear();
    if (session.phase !== "question" && !this.imageView?.loaded) {
      this.renderImage(null);
      return;
    }
    this.renderImage(this.questionImage);
    if (this.questionImageAttempted || this.questionImage || typeof this.api !== "function"
        || session.phase !== "question" || !this.root.open || this.root.dataset.closing) return;
    if (globalThis.document?.visibilityState === "hidden") {
      this.scheduleQuestionImageRetry({ status: "unavailable" });
      return;
    }
    this.questionImageAttempted = true;
    const version = this.questionImageVersion;
    const current = () => this.questionImageVersion === version && this.questionImageKey === key
      && source === this.getSource() && this.imageFeatureEnabled() && this.imagesEnabled?.() !== false
      && this.view === "round" && this.root.open && !this.root.dataset.closing
      && this.run.session?.phase === "question"
      && this.run.session?.id === session.id && this.run.session?.question?.id === question.id;
    this.imageRequest = Promise.resolve().then(() => {
      if (!current()) return null;
      if (globalThis.document?.visibilityState === "hidden") {
        this.questionImageAttempted = false;
        this.scheduleQuestionImageRetry({ status: "unavailable" });
        return null;
      }
      return this.api("quiz/image", { session_id: session.id, question_id: question.id });
    }).then((response) => {
      if (!current() || response === null) return;
      if (response?.status !== "ok") throw new Error("image_unavailable");
      this.questionImage = response.image;
      this.renderImage(response.image);
      this.scheduleQuestionImageRetry(response.image);
    }).catch(() => {
      if (current()) {
        this.renderImage(null);
        this.scheduleQuestionImageRetry({ status: "unavailable" });
      }
    });
  }

  renderImage(image) {
    this.imageView ||= new WordImageView({ root: this.pick("image"), image: this.pick("image-content"),
      credit: this.pick("image-credit"), placeholder: this.pick("image-placeholder"), t: this.t, quiz: true,
      releaseEnabled: this.imageFeatureEnabled(), onVisibilityChange: () => this.renderQuestionMode() });
    const session = this.run.session, question = session?.question;
    const showPlaceholder = !this.imageFeatureEnabled() && this.view === "round" && session?.status === "active"
      && (question?.modes || [question?.mode]).includes("image");
    this.imageView.render(image, { enabled: this.imageFeatureEnabled() && this.imagesEnabled?.() !== false, showPlaceholder });
    this.renderQuestionMode();
  }

  invalidate() {
    ++this.generation; ++this.previewVersion; ++this.sceneVersion;
    this.stopAudio();
    this.successSound?.reset();
    this.progress?.reset();
    this.resetFeedbackReveal();
    this.view = "setup";
    this.initialized = false;
    this.preview = null;
    this.previewLoading = this.previewError = this.sceneLoading = this.sceneError = false;
    this.sceneCatalog = [];
    this.audioAvailable = undefined;
    this.difficulty = 2;
    this.renderDifficulty();
    this.questionId = null;
    this.clearQuestionImage();
    void this.run.abandon();
    this.dates.close();
    this.dates.reset();
    this.pickers.saved.setValue("");
    this.pickers.review.setValue("");
    this.pickers.type.setValue("");
    this.pickers.language.setValue("");
    this.pickers.scene.setValue("");
    this.pickers.language.setOptions([{ value: "", label: this.t("allLanguages") }]);
    this.renderScenes();
    this.pick("answer").value = "";
    this.pick("meaning").textContent = "";
    this.pick("context").textContent = "";
    this.renderImage(null);
    this.pick("score").textContent = "";
    this.pick("outcomes").textContent = "";
    this.pick("skipped").textContent = "";
    this.pick("progress-text").textContent = "";
    this.pick("progress").value = 0;
    if (this.root.open) this.root.close();
  }

  dispose() { this.invalidate(); this.progress?.dispose(); }
}

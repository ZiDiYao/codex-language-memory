import { Picker } from "./picker.js";
import { DateRange } from "./date-range.js";
import { openDialog, closeDialog } from "./motion.js";
import { sceneLabel, sceneSelection } from "./scene-model.js";
import { QuizRun, QUIZ_MODES, QUIZ_CUES, quizSelection } from "./quiz-model.js";

const modeKeys = { random: "quizRandom", image: "quizImage", audio: "quizAudio", meaning: "quizMeaning", combined: "quizCombined" };

/** One shared modal configures and presents a server-owned vocabulary round. */
export class QuizDialog {
  constructor(root, helpers) {
    this.root = root;
    Object.assign(this, { getSource: () => 0, stopAudio: () => {}, ...helpers });
    this.pick = (name) => root.querySelector(`#quiz-${name}`);
    this.view = "setup";
    this.mode = "random";
    this.cues = new Set(QUIZ_CUES);
    this.generation = this.previewVersion = this.sceneVersion = 0;
    this.sceneCatalog = [];
    this.pickers = {};
    for (const name of ["language", "saved", "scene", "count"]) {
      this.pickers[name] = new Picker(this.pick(name), {
        label: name, value: name === "saved" ? "saved" : name === "count" ? "10" : "", onChange: () => {
          if (name === "language") void this.loadScenes();
          else void this.refreshPreview();
        },
      });
    }
    this.dates = new DateRange(this.pick("range"), {
      t: this.t, getLocale: this.getLocale, onChange: () => void this.refreshPreview(),
      onOpenChange: () => this.updateControls(),
    });
    this.run = new QuizRun({
      api: this.api, getSource: this.getSource,
      canCommit: () => this.root.open && !this.root.dataset.closing,
      onChange: () => this.renderRun(),
    });
    this.pick("setup").addEventListener("submit", (event) => { event.preventDefault(); void this.start(); });
    this.pick("answer-form").addEventListener("submit", (event) => { event.preventDefault(); void this.answer(); });
    this.pick("answer").addEventListener("input", () => this.updateControls());
    this.pick("next").addEventListener("click", () => void this.next());
    this.pick("retry").addEventListener("click", () => void (this.sceneError ? this.loadScenes() : this.refreshPreview()));
    this.pick("resume").addEventListener("click", () => void this.resume());
    this.pick("new").addEventListener("click", () => this.configure());
    this.pick("finish").addEventListener("click", () => void closeDialog(this.root));
    this.pick("back").addEventListener("click", () => this.configure());
    this.pick("play-audio").addEventListener("click", () => {
      const recordId = this.run.session?.question?.record_id;
      if (!recordId || this.run.busy) return;
      this.audioFailed = false;
      this.renderFeedback();
      Promise.resolve(this.playAudio?.(recordId, this.pick("play-audio"))).catch(() => this.audioError());
    });
    root.addEventListener("close", () => {
      ++this.generation; ++this.previewVersion; ++this.sceneVersion;
      this.run.suspend();
      this.dates.close();
      Object.values(this.pickers).forEach((picker) => picker.close());
      this.stopAudio();
    });
    this.relabel();
  }

  isCurrent(version, type = "generation", source = this.getSource()) {
    return version === this[type] && source === this.getSource() && this.root.open && !this.root.dataset.closing;
  }

  async open() {
    const source = this.getSource();
    if (!(await this.flushEditors()) || source !== this.getSource()) return;
    this.stopAudio();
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
      modes: [...this.cues], from: this.dates.from, through: this.dates.through });
  }

  relabel() {
    this.pick("progress").setAttribute("aria-label", this.t("quizProgressLabel"));
    const language = this.pickers.language;
    language.setLabel(this.t("notebook"));
    language.setOptions([{ value: "", label: this.t("allLanguages") }, ...this.getCatalog().languages.map((value) => ({
      value, label: this.languageName(value),
    }))]);
    this.pickers.saved.setLabel(this.t("savedFilterLabel"));
    this.pickers.saved.setOptions([["saved", "savedFilter"], ["", "allEntries"], ["not-saved", "notSavedFilter"]]
      .map(([value, key]) => ({ value, label: this.t(key) })));
    this.pickers.count.setLabel(this.t("quizLength"));
    this.pickers.count.setOptions([10, 20, 50].map((value) => ({ value: String(value), label: this.t("quizWordCount", { count: value }) })));
    this.renderScenes();
    this.renderModes();
    this.dates.render();
    this.renderRun();
    this.renderPreview();
  }

  renderModes() {
    const host = this.pick("modes");
    const focusedMode = document.activeElement?.dataset?.quizMode;
    const focusedCue = document.activeElement?.dataset?.quizCue;
    host.setAttribute("aria-label", this.t("quizFormat"));
    host.replaceChildren(...QUIZ_MODES.map((mode) => {
      const button = document.createElement("button");
      button.type = "button";
      button.className = "quiz-mode";
      button.textContent = this.t(modeKeys[mode]);
      button.dataset.quizMode = mode;
      button.setAttribute("aria-pressed", String(this.mode === mode));
      button.disabled = mode === "audio" && this.preview?.audio_available === false;
      button.addEventListener("click", () => {
        this.mode = mode;
        this.renderModes();
        void this.refreshPreview();
        this.pick("modes").querySelector(`[data-quiz-mode="${mode}"]`).focus({ preventScroll: true });
      });
      return button;
    }));
    this.pick("combined").hidden = this.mode !== "combined";
    const cues = this.pick("cues");
    cues.replaceChildren(...QUIZ_CUES.map((cue) => {
      const label = document.createElement("label");
      const input = document.createElement("input");
      input.type = "checkbox"; input.value = cue;
      input.dataset.quizCue = cue;
      input.checked = this.cues.has(cue);
      input.disabled = cue === "audio" && this.preview?.audio_available === false;
      input.addEventListener("change", () => {
        input.checked ? this.cues.add(cue) : this.cues.delete(cue);
        void this.refreshPreview();
      });
      const text = document.createElement("span");
      text.textContent = this.t(modeKeys[cue]);
      label.append(input, text);
      return label;
    }));
    if (focusedMode) host.querySelector(`[data-quiz-mode="${focusedMode}"]`)?.focus({ preventScroll: true });
    else if (focusedCue) cues.querySelector(`[data-quiz-cue="${focusedCue}"]`)?.focus({ preventScroll: true });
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
      const result = await this.api("scenes/list", { language: this.pickers.language.value || null, kind: "word", include_variants: true });
      if (!this.isCurrent(version, "sceneVersion", source)) return;
      if (!Array.isArray(result.scenes)) throw new Error();
      this.sceneCatalog = result.scenes;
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
    catch (error) { this.statusKey = error.message; this.renderPreview(); return; }
    this.previewLoading = true;
    this.renderPreview();
    try {
      const preview = await this.api("quiz/preview", selection);
      if (!this.isCurrent(version, "previewVersion", source)) return;
      if (![preview.eligible_count, preview.ready_count, preview.preparing_count].every((count) => Number.isSafeInteger(count) && count >= 0)
          || preview.ready_count > preview.eligible_count || preview.preparing_count > preview.eligible_count)
        throw new Error();
      this.preview = preview;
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
      : !this.preview.ready_count ? "quizPreparing"
      : this.preview.preparing_count ? "quizReadyPreparing" : "quizReady";
    this.pick("preview").textContent = this.t(key, { count: this.preview?.ready_count ?? 0, preparing: this.preview?.preparing_count ?? 0 });
    this.pick("retry").hidden = !(this.sceneError || this.previewError || (this.preview && !this.preview.ready_count && this.preview.preparing_count));
    const resumed = this.run.session?.status === "active" ? this.run.session : this.preview?.resume_session;
    this.pick("resume-region").hidden = !resumed;
    this.pick("resume").disabled = this.run.busy;
    this.resumeSessionId = resumed?.id;
    this.updateControls();
  }

  updateControls() {
    const busy = this.run.busy;
    let valid = true;
    try { this.selection(); } catch { valid = false; }
    this.pick("start").disabled = busy || this.sceneLoading || this.previewLoading || this.sceneError || this.previewError
      || this.dates.expanded || !valid || !this.preview?.ready_count || (this.mode === "audio" && this.preview?.audio_available === false);
    for (const [name, picker] of Object.entries(this.pickers)) picker.button.disabled = busy || (name === "scene" && this.sceneLoading);
    this.dates.trigger.disabled = busy;
    this.pick("modes").querySelectorAll("button").forEach((button) => {
      button.disabled = busy || (button.dataset.quizMode === "audio" && this.preview?.audio_available === false);
    });
    this.pick("cues").querySelectorAll("input").forEach((input) => {
      input.disabled = busy || (input.value === "audio" && this.preview?.audio_available === false);
    });
    const answered = this.run.session?.phase === "feedback";
    this.pick("answer").readOnly = busy || answered || this.run.answerUnconfirmed;
    this.pick("check").disabled = busy || answered || !this.pick("answer").value.trim();
    this.pick("next").disabled = busy;
    this.pick("play-audio").disabled = busy || this.preview?.audio_available === false;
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

  async resume() {
    const generation = this.generation, source = this.getSource();
    if (this.resumeSessionId && await this.run.read(this.resumeSessionId) && this.isCurrent(generation, "generation", source)) this.showSession();
  }

  showSession() {
    const session = this.run.session;
    if (["empty", "preparing"].includes(session?.status)) {
      this.statusKey = session.status === "empty" ? "quizEmpty" : "quizPreparing";
      this.renderPreview();
      return;
    }
    this.view = "round";
    this.dates.close();
    Object.values(this.pickers).forEach((picker) => picker.close());
    this.renderRun();
    if (session?.status === "active" && session.phase === "question") this.pick("answer").focus({ preventScroll: true });
  }

  async answer() {
    const generation = this.generation, source = this.getSource();
    this.stopAudio();
    if (await this.run.answer(this.pick("answer").value) && this.isCurrent(generation, "generation", source)) {
      this.renderRun();
      this.pick(this.run.session?.phase === "feedback" ? "next" : "answer").focus({ preventScroll: true });
    }
  }

  async next() {
    const generation = this.generation, source = this.getSource();
    this.stopAudio();
    if (await this.run.next() && this.isCurrent(generation, "generation", source)) {
      this.renderRun();
      (this.run.session?.status === "complete" ? this.pick("new") : this.pick("answer")).focus({ preventScroll: true });
    }
  }

  configure() {
    this.stopAudio();
    if (this.run.session?.status === "complete") this.run.clear();
    this.view = "setup";
    this.statusKey = null;
    this.renderRun();
    void this.refreshPreview();
  }

  audioError() { this.audioFailed = true; this.renderFeedback(); }

  renderFeedback() {
    const feedback = this.run.session?.feedback;
    const box = this.pick("feedback");
    box.replaceChildren();
    box.classList.toggle("error", !!this.run.error || this.audioFailed);
    if (this.run.error || this.audioFailed) {
      const text = document.createElement("p");
      text.textContent = this.t(this.run.error || "quizAudioFailed");
      box.append(text);
    }
    if (this.view === "round" && this.run.session?.phase === "feedback" && feedback) {
      const result = document.createElement("p");
      result.className = feedback.correct ? "quiz-correct" : "quiz-incorrect";
      result.textContent = this.t(feedback.correct ? "quizCorrect" : "quizIncorrect");
      const expected = document.createElement("p");
      expected.className = "quiz-expected";
      expected.textContent = this.t("quizExpected", { answer: feedback.expected_answer });
      box.append(result, expected);
    }
  }

  renderRun() {
    const session = this.run.session;
    const round = this.view === "round" && !!session;
    const complete = round && session.status === "complete";
    this.pick("setup").hidden = round;
    this.pick("round").hidden = !round || complete;
    this.pick("results").hidden = !complete;
    if (!round || complete) this.renderImage(null);
    if (round) {
      this.pick("progress-text").textContent = this.t("quizProgress", { answered: session.answered, total: session.total });
      this.pick("progress").max = Math.max(1, session.total);
      this.pick("progress").value = session.answered;
    }
    if (complete) {
      this.pick("score").textContent = this.t("quizScore", { correct: session.correct, total: session.answered });
      this.pick("skipped").hidden = !session.skipped;
      this.pick("skipped").textContent = this.t("quizSkipped", { count: session.skipped || 0 });
    } else if (round && session.question) {
      const question = session.question, prompt = question.prompt || {};
      const changed = this.questionId !== question.id;
      if (changed) {
        this.questionId = question.id;
        this.pick("answer").value = "";
        this.audioFailed = false;
      }
      this.pick("question-instruction").textContent = this.t("quizWriteWord");
      this.pick("question-mode").textContent = (question.modes || [question.mode]).map((mode) => this.t(modeKeys[mode] || "quizMeaning")).join(" · ");
      this.pick("meaning").hidden = !prompt.meaning;
      this.pick("meaning").textContent = typeof prompt.meaning === "string" ? prompt.meaning : "";
      this.renderImage(prompt.image);
      this.pick("play-audio").hidden = !question.record_id;
      const answered = session.phase === "feedback";
      if (answered && typeof session.feedback?.answer === "string") this.pick("answer").value = session.feedback.answer;
      this.pick("check").hidden = answered;
      this.pick("next").hidden = !answered;
      this.pick("check").textContent = this.t(this.run.answerUnconfirmed ? "quizRetryAnswer" : "quizCheck");
      this.pick("next").textContent = this.t(session.answered >= session.total ? "quizShowResults" : "quizNext");
    }
    this.renderFeedback();
    this.updateControls();
  }

  renderImage(image) {
    this.pick("image").hidden = !image;
    // Prepared raster data works in both the native and web CSP without external requests.
    const source = image?.status === "ready" && typeof image.data_url === "string"
      && image.data_url.length <= 8 * 1024 * 1024
      && /^data:image\/(?:png|jpeg|webp|gif);base64,[A-Za-z0-9+/]+={0,2}$/.test(image.data_url)
      ? image.data_url : null;
    if (this.imageSource === source) return;
    this.imageSource = source;
    const version = this.imageVersion = (this.imageVersion || 0) + 1;
    const content = this.pick("image-content"), placeholder = this.pick("image-placeholder");
    content.onload = content.onerror = null;
    content.removeAttribute("src");
    content.hidden = true;
    placeholder.hidden = false;
    if (!source) return;
    content.onload = () => {
      if (this.imageVersion !== version) return;
      content.hidden = false;
      placeholder.hidden = true;
    };
    content.onerror = () => {
      if (this.imageVersion !== version) return;
      content.hidden = true;
      placeholder.hidden = false;
      content.removeAttribute("src");
    };
    content.src = source;
  }

  invalidate() {
    ++this.generation; ++this.previewVersion; ++this.sceneVersion;
    this.stopAudio();
    this.view = "setup";
    this.initialized = false;
    this.preview = null;
    this.previewLoading = this.previewError = this.sceneLoading = this.sceneError = false;
    this.sceneCatalog = [];
    this.questionId = this.resumeSessionId = null;
    this.run.invalidate();
    this.dates.close();
    this.dates.reset();
    this.pickers.saved.setValue("saved");
    this.pickers.language.setValue("");
    this.pickers.scene.setValue("");
    this.pickers.language.setOptions([{ value: "", label: this.t("allLanguages") }]);
    this.renderScenes();
    this.pick("answer").value = "";
    this.pick("meaning").textContent = "";
    this.renderImage(null);
    this.pick("score").textContent = "";
    this.pick("skipped").textContent = "";
    this.pick("progress-text").textContent = "";
    this.pick("progress").value = 0;
    if (this.root.open) this.root.close();
  }

  dispose() { this.invalidate(); }
}

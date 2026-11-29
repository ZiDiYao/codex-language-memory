export const LEARNING_INSTRUCTIONS_LIMIT = 1500;

// Match the service's Python-compatible whitespace normalization, including NEL
// and information separators while preserving BOM characters.
export function normalizeLearningInstructions(value) {
  return value.replace(/^[\u0009-\u000d\u001c-\u0020\u0085\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000]+|[\u0009-\u000d\u001c-\u0020\u0085\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000]+$/gu, "");
}

export function validLearningInstructions(value) {
  return typeof value === "string" && [...normalizeLearningInstructions(value)].length <= LEARNING_INSTRUCTIONS_LIMIT &&
    [...value].every((letter) => letter !== "\0" && !(letter.length === 1 && letter.charCodeAt(0) >= 0xd800 && letter.charCodeAt(0) <= 0xdfff));
}

/** Debounced automatic saves, scoped to the current signed-in account. */
export class LearningInstructionsDraft {
  constructor({ save, onState = () => {} }) {
    this.write = save;
    this.onState = onState;
    this.generation = 0;
    this.available = false;
    this.confirmed = this.value = "";
    this.pending = null;
    this.message = null;
    this.error = false;
    this.composing = false;
    this.timer = null;
  }

  get dirty() { return normalizeLearningInstructions(this.value) !== this.confirmed; }
  get hasUnsavedText() { return this.dirty || !!this.pending || this.composing || !!this.error; }
  notify() { this.onState(this); }

  cancelScheduledSave() {
    clearTimeout(this.timer);
    this.timer = null;
  }

  scheduleSave() {
    this.cancelScheduledSave();
    if (!this.available || !this.dirty || this.composing || !validLearningInstructions(this.value)) return;
    this.timer = setTimeout(() => { this.timer = null; void this.flush(); }, 650);
  }

  setComposing(composing) {
    this.composing = composing;
    if (composing) this.cancelScheduledSave();
    else this.scheduleSave();
  }

  load(settings) {
    const dirty = this.dirty;
    const next = typeof settings?.english_learning_instructions === "string" ? settings.english_learning_instructions : "";
    this.available = settings?._capabilities?.custom_learning_instructions === true;
    if (!dirty && !this.pending && !this.composing) this.value = next;
    else if (next !== this.confirmed && !this.pending) this.message = "learningInstructionsChanged";
    this.confirmed = next;
    if (!this.available) this.cancelScheduledSave();
    this.notify();
  }

  edit(value) {
    this.value = value;
    this.message = this.error = null;
    this.notify();
    this.scheduleSave();
  }

  save() {
    this.cancelScheduledSave();
    if (this.pending) return this.pending;
    if (this.composing) return Promise.resolve(false);
    if (!this.available || !validLearningInstructions(this.value)) {
      this.message = this.available ? "learningInstructionsInvalid" : "learningInstructionsUnavailable";
      this.error = true;
      this.notify();
      return Promise.resolve(false);
    }
    if (!this.dirty && !this.error) return Promise.resolve(true);
    const generation = this.generation, submitted = normalizeLearningInstructions(this.value);
    this.message = "saving";
    this.error = false;
    const writing = (async () => {
      // Set pending before calling the shared settings queue, even for an immediate test transport.
      await Promise.resolve();
      try {
        if (generation !== this.generation) return false;
        const settings = await this.write({ english_learning_instructions: submitted });
        if (generation !== this.generation) return false;
        if (settings?.english_learning_instructions !== submitted) throw new Error("unconfirmed");
        this.confirmed = submitted;
        // Keep typed whitespace and the caret intact while saving normalized text.
        this.message = this.dirty ? "learningInstructionsUnsaved" : "learningInstructionsSaved";
        return true;
      } catch {
        if (generation !== this.generation) return false;
        this.message = "learningInstructionsSaveFailed";
        this.error = true;
        return false;
      } finally {
        if (generation === this.generation) {
          this.pending = null;
          this.notify();
        }
      }
    })();
    this.pending = writing;
    this.notify();
    return writing;
  }

  async flush() {
    this.cancelScheduledSave();
    const generation = this.generation;
    while (this.pending || this.dirty || this.error || this.composing) {
      if (this.composing) return false;
      if (!(await (this.pending || this.save())) || generation !== this.generation) return false;
      this.cancelScheduledSave();
    }
    return true;
  }

  invalidate() {
    ++this.generation;
    this.cancelScheduledSave();
    this.composing = false;
    this.available = false;
    this.pending = null;
    this.confirmed = this.value = "";
    this.message = null;
    this.error = false;
    this.notify();
  }
}

export function createLearningInstructionsEditor(root, { save, t }) {
  const pick = (name) => root.querySelector(`[data-learning-instructions-${name}]`);
  const input = pick("input"), count = pick("count"), status = pick("status");
  const render = (state) => {
    if (input.value !== state.value) input.value = state.value;
    input.disabled = !state.available;
    const valid = validLearningInstructions(state.value);
    input.setAttribute("aria-invalid", String(!valid));
    count.textContent = `${[...normalizeLearningInstructions(state.value)].length} / ${LEARNING_INSTRUCTIONS_LIMIT}`;
    const key = !state.available ? "learningInstructionsUnavailable" : !valid ? "learningInstructionsInvalid" :
      state.message || (state.dirty ? "learningInstructionsUnsaved" : "");
    status.textContent = key ? t(key) : "";
    status.hidden = !key;
    status.classList.toggle("error", state.error || !valid);
  };
  const draft = new LearningInstructionsDraft({ save, onState: render });
  input.addEventListener("compositionstart", () => draft.setComposing(true));
  input.addEventListener("compositionend", () => { draft.edit(input.value); draft.setComposing(false); });
  input.addEventListener("input", () => draft.edit(input.value));
  input.addEventListener("blur", () => { void draft.flush(); });
  root.closest("dialog")?.addEventListener("close", () => { void draft.flush(); });
  draft.relabel = () => render(draft);
  draft.notify();
  return draft;
}

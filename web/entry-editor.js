/** Inline editing with automatic saves and protection for concurrent changes. */
import { parseScenes } from "./scene-model.js";
import { savedCount } from "./entry-metadata.js";

const controlKeys = ["status", "favorite"];
const isControl = (key) => controlKeys.includes(key);

export class EntryEditor {
  constructor(record, helpers) {
    this.record = record;
    Object.assign(this, helpers);
    this.pending = {};
    this.running = null;
    this.writers = new Set();
    this.inflightPatch = null;
    this.error = null;
    this.statusIntent = null;
    this.favoriteIntent = null;
    this.favoriteRolledBack = false;
    this.statusSequence = 0;
    this.statusRolledBack = false;
    this.statusUncertain = false;
    this.generation = 0;
    this.disposed = false;
    this.deleting = false;
    this.deleted = false;
    this.deletion = null;
    this.deleteError = null;
    this.deleteRefreshError = null;
    this.node = this.render();
  }

  get dirty() { return !!this.deleting || !!this.running || !!this.invalidSceneDraft || !!this.sceneComposing || Object.keys(this.pending).length > 0; }

  get hasUnsavedText() {
    return !!this.composing || !!this.sceneComposing || !!this.invalidSceneDraft ||
      [...Object.keys(this.pending), ...Object.keys(this.inflightPatch ?? {})].some((key) => !isControl(key));
  }

  get visibleRecord() {
    const record = { ...this.record };
    if (this.statusIntent && !this.statusRolledBack) record.status = this.statusIntent.value;
    if (this.favoriteIntent && !this.favoriteRolledBack) record.favorite = this.favoriteIntent.value;
    return record;
  }

  active(generation = this.generation) {
    return !this.disposed && generation === this.generation && (!this.isCurrent || this.isCurrent());
  }

  emit() {
    if (!this.active()) return;
    const record = this.visibleRecord;
    if (this.lastSeenNode) this.lastSeenNode.textContent = this.t("lastSeen", { date: record.last_seen_at });
    if (this.savedCountNode) {
      this.savedCountNode.textContent = savedCount(record, this.t);
      this.savedCountNode.hidden = !this.savedCountNode.textContent;
    }
    this.onChange(record);
  }

  text(tag, value, className = "") {
    const node = document.createElement(tag);
    node.textContent = value;
    node.className = className;
    return node;
  }

  button(key, handler, className = "subtle") {
    const button = this.text("button", this.t(key), className);
    button.type = "button";
    button.addEventListener("click", handler);
    return button;
  }

  resize(input) {
    input.style.height = "auto";
    input.style.height = `${Math.max(input.scrollHeight, 32)}px`;
  }

  cleanupView() {
    this.noteObserver?.disconnect();
    this.noteObserver = undefined;
    if (this.resizeFrame !== undefined) cancelAnimationFrame(this.resizeFrame);
    this.resizeFrame = undefined;
    this.observedNote = undefined;
  }

  dispose() {
    this.cleanupView();
    clearTimeout(this.timer);
    this.disposed = true;
    this.generation = (this.generation ?? 0) + 1;
    this.statusIntent = null;
    this.favoriteIntent = null;
    delete this.pending.status;
    delete this.pending.favorite;
  }

  queueNoteResize(input) {
    if (this.resizeFrame !== undefined) cancelAnimationFrame(this.resizeFrame);
    this.resizeFrame = requestAnimationFrame(() => {
      this.resizeFrame = undefined;
      if (this.observedNote === input && input.isConnected) this.resize(input);
    });
  }

  observeNote(input) {
    this.observedNote = input;
    this.queueNoteResize(input);
    if (typeof ResizeObserver !== "function") return;
    let width;
    this.noteObserver = new ResizeObserver(([entry]) => {
      if (!entry || this.observedNote !== input) return;
      const nextWidth = entry.contentRect.width;
      if (nextWidth === width) return;
      width = nextWidth;
      // Height writes trigger observer notifications too; only width can reflow
      // existing text. Skip collapsed notes until they become visible again.
      if (width > 0) this.queueNoteResize(input);
    });
    this.noteObserver.observe(input);
  }

  note(value) {
    const input = document.createElement("textarea");
    this.noteInput = input;
    input.className = "entry-note";
    input.setAttribute("aria-label", this.t("note"));
    input.rows = 6;
    input.maxLength = 30000;
    input.value = value;
    input.placeholder = this.t("notePlaceholder");
    input.dir = "auto";
    input.addEventListener("compositionstart", () => { this.composing = true; clearTimeout(this.timer); });
    input.addEventListener("compositionend", () => {
      this.composing = false;
      this.queue({ note: input.value });
    });
    input.addEventListener("input", () => { this.resize(input); this.queue({ note: input.value }); });
    input.addEventListener("blur", () => this.flush());
    this.observeNote(input);
    return input;
  }

  queue(patch) {
    if (!this.active() || this.deleting) return;
    Object.assign(this.pending, patch);
    if (this.error !== "editConflict") this.error = this.invalidSceneDraft ? "invalidScenes" : null;
    this.reflect(this.error || "saving");
    clearTimeout(this.timer);
    if (!this.error && !this.composing) this.timer = setTimeout(() => this.flush(), 650);
  }

  scenes(values) {
    const label = this.text("label", "", "entry-scenes");
    label.append(this.text("span", this.t("scenes")));
    const input = document.createElement("input");
    this.sceneInput = input;
    input.type = "text";
    input.className = "entry-scenes-input";
    input.value = (values || []).join(", ");
    input.placeholder = this.t("scenesPlaceholder");
    input.maxLength = 1000;
    input.dir = "auto";
    input.setAttribute("aria-label", this.t("scenes"));
    input.title = this.t("scenesHelp");
    const update = () => {
      if (!this.active() || this.deleting || this.sceneComposing) return;
      try {
        const scenes = parseScenes(input.value);
        this.invalidSceneDraft = false;
        input.removeAttribute("aria-invalid");
        this.queue({ scenes });
      } catch {
        clearTimeout(this.timer);
        this.invalidSceneDraft = true;
        input.setAttribute("aria-invalid", "true");
        if (this.error !== "editConflict") this.error = "invalidScenes";
        this.reflect(this.error);
      }
    };
    input.addEventListener("compositionstart", () => {
      this.sceneComposing = true;
      clearTimeout(this.timer);
    });
    input.addEventListener("compositionend", () => { this.sceneComposing = false; update(); });
    input.addEventListener("input", update);
    input.addEventListener("blur", () => this.flush());
    label.append(input);
    return label;
  }

  reflect(key) {
    if (this.disposed) return;
    this.footer.hidden = !this.error;
    this.feedback.textContent = this.error ? this.t(key) : "";
    this.feedback.classList.toggle("error", !!this.error);
    this.retry.hidden = !this.error || ["editConflict", "invalidScenes"].includes(this.error);
    this.reload.hidden = !this.error;
  }

  syncSavedText() {
    if (this.hasUnsavedText) return;
    if (this.noteInput) {
      this.noteInput.value = this.record.note ?? "";
      this.queueNoteResize(this.noteInput);
    }
    if (this.sceneInput) this.sceneInput.value = (this.record.scenes ?? []).join(", ");
  }

  async flush() {
    clearTimeout(this.timer);
    if (!this.active() || this.deleting) return false;
    if (this.running) return this.running;
    const blockedNotes = () => this.composing || this.sceneComposing || this.invalidSceneDraft || this.error === "editConflict";
    const hasControl = () => controlKeys.some((key) => Object.hasOwn(this.pending, key));
    if (blockedNotes() && !hasControl()) return false;
    if (hasControl() && (this.statusRolledBack || this.favoriteRolledBack) && this.error !== "editConflict") {
      this.statusRolledBack = false;
      this.favoriteRolledBack = false;
      this.emit();
    }
    const generation = this.generation;
    const writing = (async () => {
      // Publish ownership before a synchronous transport or another click can enter.
      await Promise.resolve();
      while (Object.keys(this.pending).length) {
        if (!this.active(generation) || this.deleting) return false;
        for (const key of controlKeys) if (Object.hasOwn(this.pending, key) && !this.statusUncertain &&
            this.pending[key] === (key === "favorite" ? this.record.favorite === true : this.record[key])) {
          delete this.pending[key];
          if (this[`${key}Intent`]?.value === (key === "favorite" ? this.record.favorite === true : this.record[key])) this[`${key}Intent`] = null;
          if (this.error === "editConflict" && !this.hasUnsavedText) { this.error = null; this.reflect("saved"); }
          this.emit();
        }
        if (!Object.keys(this.pending).length) break;
        if (blockedNotes() && !hasControl()) return false;
        let patch;
        const preserveNoteConflict = this.error === "editConflict" && this.hasUnsavedText;
        if (blockedNotes()) {
          patch = Object.fromEntries(Object.entries(this.pending).filter(([key]) => isControl(key)));
          for (const key of Object.keys(patch)) delete this.pending[key];
        } else {
          patch = this.pending;
          this.pending = {};
        }
        this.inflightPatch = patch;
        try {
          let result, rebased = false;
          const mayRebaseControls = () => Object.keys(patch).length > 0 && Object.keys(patch).every(isControl) &&
            !Object.keys(this.pending).some((key) => !isControl(key)) && !this.composing &&
            !this.sceneComposing && !this.invalidSceneDraft && !preserveNoteConflict;
          while (true) {
            if (!this.active(generation)) return false;
            if (this.deleting) { this.pending = { ...patch, ...this.pending }; return false; }
            try {
              result = await this.api("points/update", {
                record_id: this.record.id, patch, expected_revision: this.record.revision,
              });
              break;
            } catch (error) {
              if (!this.active(generation)) return false;
              if (this.deleting || error.message !== "editConflict" || rebased || !mayRebaseControls()) throw error;
              rebased = true;
              const latest = await this.api("points/read", { record_id: this.record.id });
              if (!this.active(generation)) return false;
              if (this.deleting) { this.pending = { ...patch, ...this.pending }; return false; }
              this.record = latest.record;
              if (mayRebaseControls()) this.syncSavedText();
              this.emit();
              if (!mayRebaseControls()) throw error;
              patch = Object.fromEntries(Object.entries(patch).map(([key, value]) => [key, this[`${key}Intent`]?.value ?? value]));
              this.inflightPatch = patch;
              for (const [key, value] of Object.entries(patch)) if (this.pending[key] === value) delete this.pending[key];
              if (Object.entries(patch).every(([key, value]) => this.record[key] === value)) { result = latest; break; }
            }
          }
          if (!this.active(generation)) return false;
          this.record = result.record;
          this.statusUncertain = false;
          for (const key of controlKeys) {
            const value = key === "favorite" ? this.record.favorite === true : this.record[key];
            if (this.pending[key] === value) delete this.pending[key];
            if (!Object.hasOwn(this.pending, key) && this[`${key}Intent`]?.value === value) this[`${key}Intent`] = null;
          }
          this.statusRolledBack = false;
          this.favoriteRolledBack = false;
          this.error = preserveNoteConflict ? "editConflict" : this.invalidSceneDraft ? "invalidScenes" : null;
          this.emit();
          this.reflect(this.error || "saved");
        } catch (error) {
          if (!this.active(generation)) return false;
          this.pending = { ...patch, ...this.pending };
          this.error = error.message;
          this.statusUncertain = error.message !== "editConflict";
          this.statusRolledBack = true;
          this.favoriteRolledBack = true;
          this.emit();
          this.reflect(this.error);
          return false;
        } finally {
          // Keep text copyable after an account change, without reviving its writer.
          if (this.disposed || (this.isCurrent && !this.isCurrent())) {
            const text = Object.fromEntries(Object.entries(patch).filter(([key]) => !isControl(key)));
            this.pending = { ...text, ...this.pending };
          }
          if (this.inflightPatch === patch) this.inflightPatch = null;
        }
      }
      return !this.invalidSceneDraft && !this.sceneComposing && !this.composing && this.error !== "editConflict";
    })();
    this.running = writing;
    (this.writers ??= new Set()).add(writing);
    try { return await writing; }
    finally {
      this.writers.delete(writing);
      if (this.running === writing) this.running = null;
    }
  }

  async reloadSaved() {
    if (!this.active() || this.deleting) return false;
    const generation = this.generation = (this.generation ?? 0) + 1;
    this.running = null;
    try {
      const result = await this.api("points/read", { record_id: this.record.id });
      if (!this.active(generation) || this.deleting) return false;
      clearTimeout(this.timer);
      this.record = result.record;
      this.pending = {};
      this.inflightPatch = null;
      this.statusIntent = null;
      this.favoriteIntent = null;
      this.favoriteRolledBack = false;
      this.statusRolledBack = this.statusUncertain = false;
      this.invalidSceneDraft = false;
      this.error = null;
      const old = this.node;
      this.node = this.render();
      old.replaceWith(this.node);
      this.emit();
    } catch (error) {
      if (!this.active(generation) || this.deleting) return false;
      if (error.message === "notFound") {
        this.pending = {};
        this.statusIntent = null;
        this.favoriteIntent = null;
        this.statusRolledBack = this.statusUncertain = false;
        this.error = null;
        await this.onDeleted(this.record);
      } else { this.error = error.message; this.reflect(this.error); }
    }
  }

  async setStatus(status) {
    if (!this.active() || this.deleting || !["new", "mastered"].includes(status)) return false;
    if (this.record.status === status && !this.statusIntent && !this.statusUncertain && !Object.hasOwn(this.pending, "status")) return this.flush();
    this.statusIntent = { value: status, sequence: this.statusSequence = (this.statusSequence ?? 0) + 1 };
    this.pending.status = status;
    this.statusRolledBack = false;
    if (this.error !== "editConflict") this.error = this.invalidSceneDraft ? "invalidScenes" : null;
    this.emit();
    return this.flush();
  }

  async setFavorite(favorite) {
    if (!this.active() || this.deleting || typeof favorite !== "boolean") return false;
    if ((this.record.favorite === true) === favorite && !this.favoriteIntent && !this.statusUncertain &&
        !Object.hasOwn(this.pending, "favorite")) return this.flush();
    this.favoriteIntent = { value: favorite };
    this.pending.favorite = favorite;
    this.favoriteRolledBack = false;
    if (this.error !== "editConflict") this.error = this.invalidSceneDraft ? "invalidScenes" : null;
    this.emit();
    return this.flush();
  }

  /** Called only after confirmation; an unfinished text draft cannot block deletion. */
  delete() {
    if (this.deletion) return this.deletion;
    if (this.deleting) return Promise.resolve(false);
    if (this.deleted) return Promise.resolve(true);
    if (!this.active()) return Promise.resolve(false);
    const generation = this.generation, recordId = this.record.id;
    const writers = new Set(this.writers ?? []);
    if (this.running) writers.add(this.running);
    const fields = [this.noteInput, this.sceneInput].filter(Boolean).map((node) => [node, node.readOnly]);
    const buttons = [this.retry, this.reload].filter(Boolean).map((node) => [node, node.disabled]);
    clearTimeout(this.timer);
    this.deleting = true;
    this.deleteError = this.deleteRefreshError = null;
    for (const [node] of fields) node.readOnly = true;
    for (const [node] of buttons) node.disabled = true;
    this.onDeleting?.(true);
    let notified = false;
    const writing = (async () => {
      // Publish the deletion owner before entering an immediate transport.
      await Promise.resolve();
      try {
        // A sent update may finish, but no queued update can follow the delete.
        await Promise.allSettled(writers);
        if (!this.active(generation)) return false;
        try {
          const result = await this.api("points/delete", { record_id: recordId });
          if (!this.active(generation)) return false;
          if (!["deleted", "not_found"].includes(result?.status) || result.id !== recordId) throw new Error("unconfirmed");
        } catch (error) {
          if (!this.active(generation)) return false;
          if (error.message !== "notFound") {
            this.deleteError = "deleteFailed";
            return false;
          }
        }
        if (!this.active(generation)) return false;
        const record = this.record;
        this.deleted = true;
        this.pending = {};
        this.inflightPatch = null;
        this.composing = this.sceneComposing = this.invalidSceneDraft = false;
        this.error = null;
        this.deleting = false;
        this.onDeleting?.(false);
        notified = true;
        this.dispose();
        try { await this.onDeleted?.(record); }
        catch (error) { this.deleteRefreshError = error; }
        return true;
      } finally {
        this.deleting = false;
        if (!notified && this.active(generation)) {
          for (const [node, readOnly] of fields) node.readOnly = readOnly;
          for (const [node, disabled] of buttons) node.disabled = disabled;
          this.onDeleting?.(false);
        }
        if (this.deletion === writing) this.deletion = null;
      }
    })();
    this.deletion = writing;
    return writing;
  }

  render() {
    this.cleanupView();
    const record = this.record;
    const article = document.createElement("article");
    article.className = "entry-editor";
    article.dataset.id = record.id;
    const meta = this.text("div", `${this.t(record.kind)} · ${this.languageName(record.language)}`, "entry-meta");
    const timing = this.text("span", "", "entry-timing");
    this.lastSeenNode = this.text("span", this.t("lastSeen", { date: record.last_seen_at }));
    timing.append(this.lastSeenNode);
    const count = savedCount(record, this.t);
    this.savedCountNode = this.text("span", count, "entry-save-count");
    this.savedCountNode.hidden = !count;
    timing.append(this.savedCountNode);
    meta.append(timing);
    article.append(meta, this.note(record.note), this.scenes(record.scenes));
    this.footer = this.text("div", "", "entry-footer");
    this.footer.hidden = true;
    this.feedback = this.text("span", "", "help");
    this.feedback.setAttribute("role", "status");
    this.retry = this.button("retry", () => { this.error = null; this.flush(); });
    this.reload = this.button("reloadSaved", () => this.reloadSaved());
    this.retry.hidden = this.reload.hidden = true;
    this.footer.append(this.feedback, this.retry, this.reload);
    article.append(this.footer);
    return article;
  }
}

import { openDialog, closeDialog } from "./motion.js";

/** Summary and locale refreshes must retain an active deletion's feedback. */
export function renderDeleteAction(button, t, title, busy = button.getAttribute("aria-busy") === "true") {
  const label = t(busy ? "deleting" : "deleteEntry");
  button.setAttribute("aria-busy", String(busy));
  button.querySelector("span").textContent = label;
  button.setAttribute("aria-label", `${label}: ${title}`);
  button.title = label;
}

/** Confirmation only; the caller owns the account-bound deletion request. */
export class DeleteDialog {
  constructor(root, { t }) {
    Object.assign(this, { root, t });
    this.pick = (name) => root.querySelector(`#delete-${name}`);
    this.pick("cancel").addEventListener("click", () => { void this.finish(false); });
    this.pick("confirm").addEventListener("click", () => { void this.finish(true); });
    root.addEventListener("close", () => { if (!root.open) this.complete(); });
  }

  confirm(title) {
    if (this.pending || this.root.open || this.root.dataset.closing) return Promise.resolve(false);
    const choice = new Promise((resolve) => { this.pending = { title, resolve, answer: false }; });
    this.relabel();
    openDialog(this.root);
    this.pick("cancel").focus({ preventScroll: true });
    return choice;
  }

  relabel() {
    const title = this.pick("title");
    title.dataset.i18n = this.pending ? "deleteEntryTitle" : "deleteEntry";
    title.dataset.params = JSON.stringify(this.pending ? { title: this.pending.title } : {});
    title.textContent = this.t(title.dataset.i18n, this.pending ? { title: this.pending.title } : {});
  }

  async finish(answer) {
    const pending = this.pending;
    if (!pending || pending.finishing) return;
    pending.finishing = true;
    pending.answer = answer;
    await closeDialog(this.root);
    if (this.pending === pending && !this.root.open) this.complete();
  }

  complete() {
    const pending = this.pending;
    if (!pending) return;
    this.pending = null;
    this.relabel();
    pending.resolve(pending.answer);
  }

  invalidate() {
    if (this.pending) this.pending.answer = false;
    this.root.close();
    this.complete();
  }
}

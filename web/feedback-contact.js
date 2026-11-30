/** Accept only the server's one-recipient feedback composer link. */
export function feedbackMailto(value) {
  if (typeof value !== "string" || value.length > 900 || !value.startsWith("mailto:")
      || !value.endsWith("?subject=Sayrove%20feedback")) throw new Error("unavailable");
  const encoded = value.slice(7, -"?subject=Sayrove%20feedback".length);
  let mailbox;
  try { mailbox = decodeURIComponent(encoded); } catch { throw new Error("unavailable"); }
  const [local, domain, extra] = mailbox.split("@");
  const labels = domain?.split(".") || [];
  if (mailbox.length > 254 || !/^[\x21-\x7e]+$/.test(mailbox) || extra !== undefined || !local || local.length > 64
      || !/^[A-Za-z0-9_+-]+(?:\.[A-Za-z0-9_+-]+)*$/.test(local) || labels.length < 2
      || labels.some((label) => !/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?$/.test(label))
      || !/^[A-Za-z]{2,63}$/.test(labels.at(-1)) || encoded !== encodeURIComponent(mailbox)) throw new Error("unavailable");
  return value;
}

/** Resolve contact before the click so composing stays in the user's gesture. */
export class FeedbackContact {
  constructor(root, { api, t, openFeedback, getSource = () => 0, canUse = () => true }) {
    Object.assign(this, { root, api, t, openFeedback, getSource, canUse });
    this.link = root.querySelector("[data-feedback-link]");
    this.status = root.querySelector("[data-feedback-status]");
    this.version = 0;
    this.link.addEventListener("click", (event) => this.compose(event));
    this.invalidate();
  }

  current(version, source) { return version === this.version && source === this.getSource() && this.canUse(); }

  relabel() {
    const revealStatus = !!this.message && this.message !== this.renderedMessage;
    this.link.textContent = this.t("sendFeedback");
    this.link.setAttribute("href", this.href || "#");
    this.link.setAttribute("aria-busy", String(!!this.loading));
    this.status.hidden = !this.message;
    this.status.textContent = this.message ? this.t(this.message) : "";
    this.renderedMessage = this.message;
    if (revealStatus) this.status.scrollIntoView?.({ block: "nearest" });
  }

  invalidate() {
    ++this.version;
    this.href = this.source = this.message = null;
    this.loading = false;
    this.relabel();
  }

  async load() {
    this.invalidate();
    if (!this.canUse()) return;
    const version = this.version, source = this.getSource();
    this.loading = true;
    this.relabel();
    try {
      const contact = await this.api("feedback/contact", {});
      if (!this.current(version, source)) return;
      this.href = contact?.status === "ready" ? feedbackMailto(contact.href) : null;
      this.source = source;
    } catch { /* Contact availability must never disrupt Settings. */ }
    finally {
      if (this.current(version, source)) { this.loading = false; this.relabel(); }
    }
  }

  compose(event) {
    event.preventDefault();
    if (!this.canUse() || this.source !== this.getSource() || !this.href) {
      this.message = this.loading ? "feedbackLoading" : "feedbackUnavailable";
      this.relabel();
      return;
    }
    const version = this.version, source = this.source;
    this.message = null;
    this.relabel();
    try {
      Promise.resolve(this.openFeedback(feedbackMailto(this.href))).catch(() => {
        if (this.current(version, source)) { this.message = "feedbackOpenFailed"; this.relabel(); }
      });
    } catch {
      if (this.current(version, source)) { this.message = "feedbackOpenFailed"; this.relabel(); }
    }
  }
}

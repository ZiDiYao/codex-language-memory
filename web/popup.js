import { animate } from "./motion.js";

const visible = new WeakMap();

/** Keep menus and calendars out of the dialog's layout and scroll area. */
export class AnchoredPopup {
  constructor(anchor, panel, { kind = "menu", onDismiss = () => {} } = {}) {
    Object.assign(this, { anchor, panel, kind, onDismiss });
    this.document = panel.ownerDocument ?? globalThis.document;
    this.view = this.document?.defaultView ?? globalThis.window;
    this.floating = !!(panel.style && anchor.getBoundingClientRect && panel.getBoundingClientRect && this.view);
    this.native = this.floating && typeof panel.showPopover === "function" && typeof panel.hidePopover === "function";
    this.revision = 0;
    this.opened = false;
    this.listeners = [];
    panel.dataset.popup = kind;
    if (this.floating) panel.dataset.popupFloating = "true";
    if (this.native) {
      panel.setAttribute("popover", "manual");
      panel.addEventListener("toggle", (event) => {
        if (event.newState === "closed" && this.opened && !panel.matches(":popover-open")) {
          void this.hide(true);
          this.onDismiss();
        }
      });
    }
    anchor.closest?.("dialog")?.addEventListener("close", () => {
      void this.hide(true);
      this.onDismiss();
    });
    this.reposition = (event) => {
      // Scrolling the popup's own list must not scroll or resize its parent.
      if (event?.target && panel.contains(event.target)) return;
      this.position();
    };
  }

  listen(target, type, options) {
    if (!target?.addEventListener) return;
    target.addEventListener(type, this.reposition, options);
    this.listeners.push(() => target.removeEventListener(type, this.reposition, options));
  }

  stopTracking() {
    this.listeners.splice(0).forEach((remove) => remove());
    this.observer?.disconnect();
    this.observer = null;
  }

  position() {
    if (!this.opened || !this.floating) return;
    if (this.anchor.isConnected === false || this.anchor.closest?.("dialog")?.open === false) {
      void this.hide(true);
      this.onDismiss();
      return;
    }
    const viewport = this.view.visualViewport;
    const bounds = {
      left: viewport?.offsetLeft ?? 0, top: viewport?.offsetTop ?? 0,
      width: viewport?.width ?? this.view.innerWidth, height: viewport?.height ?? this.view.innerHeight,
    };
    const gutter = 12, gap = 6;
    const rect = this.anchor.getBoundingClientRect();
    let leftEdge = bounds.left + gutter, rightEdge = bounds.left + bounds.width - gutter;
    let topEdge = bounds.top + gutter, bottomEdge = bounds.top + bounds.height - gutter;
    // A calendar belongs to its modal: a top-layer popover must still fit inside
    // that dialog, even when the screen has more space outside it.
    const dialog = this.kind === "calendar" ? this.anchor.closest?.("dialog") : null;
    if (dialog?.getBoundingClientRect) {
      const modal = dialog.getBoundingClientRect();
      leftEdge = Math.max(leftEdge, modal.left + gutter);
      rightEdge = Math.min(rightEdge, modal.right - gutter);
      topEdge = Math.max(topEdge, modal.top + gutter);
      bottomEdge = Math.min(bottomEdge, modal.bottom - gutter);
    }
    if (rect.bottom < topEdge || rect.top > bottomEdge || rect.right < leftEdge || rect.left > rightEdge) {
      void this.hide(true);
      this.onDismiss();
      return;
    }
    const preferredWidth = this.kind === "menu" ? rect.width : 300;
    const width = Math.max(0, Math.min(rightEdge - leftEdge, preferredWidth));
    const maximum = Math.max(0, bottomEdge - topEdge);
    this.panel.style.width = `${width}px`;
    this.panel.style.maxHeight = `${Math.min(maximum, this.kind === "menu" ? 280 : maximum)}px`;
    const desiredHeight = this.panel.getBoundingClientRect().height;
    const below = Math.max(0, bottomEdge - rect.bottom - gap);
    const above = Math.max(0, rect.top - topEdge - gap);
    const up = below < desiredHeight && above > below;
    const room = up ? above : below;
    // On a short viewport, allow the surface to overlap its anchor rather than
    // leave only a sliver of scrollable calendar with an unreachable footer.
    if (room >= 120) this.panel.style.maxHeight = `${Math.min(room, this.kind === "menu" ? 280 : maximum)}px`;
    const height = this.panel.getBoundingClientRect().height;
    const left = Math.max(leftEdge, Math.min(rect.left, rightEdge - width));
    const top = Math.max(topEdge, Math.min(up ? rect.top - height - gap : rect.bottom + gap, bottomEdge - height));
    this.panel.style.left = `${left}px`;
    this.panel.style.top = `${top}px`;
  }

  focus(node) {
    if (!node) return;
    node.focus({ preventScroll: true });
    if (!this.floating || !this.panel.contains(node) || !node.getBoundingClientRect) return;
    const surface = this.panel.getBoundingClientRect(), target = node.getBoundingClientRect();
    // Scroll only this surface, never the enclosing dialog or page.
    if (target.top < surface.top) this.panel.scrollTop += target.top - surface.top;
    else if (target.bottom > surface.bottom) this.panel.scrollTop += target.bottom - surface.bottom;
  }

  async show() {
    const revision = ++this.revision;
    const previous = visible.get(this.document);
    if (previous && previous !== this) { void previous.hide(true); previous.onDismiss(); }
    visible.set(this.document, this);
    this.opened = true;
    this.stopTracking();
    this.panel.hidden = false;
    this.panel.inert = false;
    if (this.native && !this.panel.matches(":popover-open")) this.panel.showPopover();
    this.position();
    if (this.floating) {
      this.listen(this.view, "resize", { passive: true });
      this.listen(this.document, "scroll", { passive: true, capture: true });
      this.listen(this.view.visualViewport, "resize", { passive: true });
      this.listen(this.view.visualViewport, "scroll", { passive: true });
      if (typeof this.view.ResizeObserver === "function") {
        this.observer = new this.view.ResizeObserver(() => this.position());
        this.observer.observe(this.anchor);
        const dialog = this.kind === "calendar" ? this.anchor.closest?.("dialog") : null;
        if (dialog) this.observer.observe(dialog);
      }
    }
    const completed = await animate(this.panel, [
      { opacity: 0, transform: "translateY(-3px)" },
      { opacity: 1, transform: "translateY(0)" },
    ], 140);
    return completed && this.opened && revision === this.revision;
  }

  async hide(immediate = false) {
    const revision = ++this.revision;
    this.opened = false;
    this.stopTracking();
    if (visible.get(this.document) === this) visible.delete(this.document);
    this.panel.inert = true;
    if (!immediate && !this.panel.hidden) {
      const style = typeof getComputedStyle === "function" ? getComputedStyle(this.panel) : { opacity: "1", transform: "none" };
      await animate(this.panel, [
        { opacity: style.opacity, transform: style.transform },
        { opacity: 0, transform: "translateY(-3px)" },
      ], 100);
    }
    if (revision !== this.revision || this.opened) return false;
    if (this.native && this.panel.matches(":popover-open")) this.panel.hidePopover();
    this.panel.hidden = true;
    return true;
  }
}

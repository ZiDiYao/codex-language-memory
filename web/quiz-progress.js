const clamp = (value) => Math.min(1, Math.max(0, value));
const scale = (value) => `scaleX(${value})`;

/** Decorative progress follows confirmed server totals, once per advance. */
export class QuizProgress {
  constructor({ fill, head, streak, preference = globalThis.matchMedia?.("(prefers-reduced-motion: reduce)"),
    readStyle = (node) => globalThis.getComputedStyle?.(node) }) {
    Object.assign(this, { fill, head, streak, preference, readStyle });
    this.animations = [];
    this.revision = 0;
    this.onPreference = () => { if (this.preference?.matches) this.snap(this.ratio || 0); };
    this.listen();
    this.reset();
  }

  listen() {
    if (this.listening) return;
    this.preference?.addEventListener?.("change", this.onPreference);
    this.listening = true;
  }

  cancel() {
    ++this.revision;
    for (const animation of this.animations) { try { animation.cancel(); } catch { /* A finished effect needs no cleanup. */ } }
    this.animations = [];
  }

  paint(ratio) {
    this.ratio = ratio;
    this.fill.style.transform = scale(ratio);
    this.head.style.left = `${ratio * 100}%`;
    this.head.style.opacity = this.streak.style.opacity = "0";
  }

  snap(ratio) { this.cancel(); this.paint(ratio); }

  visibleRatio() {
    try {
      const transform = this.readStyle(this.fill)?.transform;
      const match = transform?.match(/^matrix(?:3d)?\(([^)]+)\)$/);
      const value = match ? Number(match[1].split(",")[0]) : Number(transform?.match(/^scaleX\(([^)]+)\)$/)?.[1]);
      if (Number.isFinite(value)) return clamp(value);
    } catch { /* Unsupported computed transforms use the last confirmed fraction. */ }
    return this.ratio || 0;
  }

  update(session, source) {
    this.listen();
    if (!session) { this.reset(); return; }
    const { id, answered, total } = session;
    const ratio = total > 0 ? clamp(answered / total) : 0;
    const previous = this.previous;
    const sameSession = previous?.id === id && previous.source === source;
    if (sameSession && previous.answered === answered && previous.total === total) return;
    const advance = sameSession && total > 0 && previous.total === total && answered > previous.answered;
    this.previous = { id, source, answered, total };
    if (!advance || this.preference?.matches || ![this.fill, this.head, this.streak].every((node) => node.animate)) {
      this.snap(ratio);
      return;
    }
    // Read before canceling so a second accepted response can retarget smoothly.
    const from = Math.min(ratio, this.visibleRatio());
    this.cancel();
    this.paint(ratio);
    const revision = this.revision, rush = from + (ratio - from) * .9;
    const timing = { duration: 600, easing: "linear", fill: "none" };
    const movement = (property, format) => [
      { [property]: format(from), offset: 0, easing: "cubic-bezier(.12,.78,.18,1)" },
      { [property]: format(rush), offset: .48, easing: "cubic-bezier(.18,.65,.3,1)" },
      { [property]: format(ratio), offset: 1 },
    ];
    const launch = (node, frames) => {
      const animation = node.animate(frames, timing);
      // Attach immediately: a later unsupported effect may cancel this one.
      animation.finished.catch(() => {});
      this.animations.push(animation);
    };
    try {
      launch(this.fill, movement("transform", scale));
      launch(this.head, movement("left", (value) => `${value * 100}%`).map((frame, index) =>
        ({ ...frame, opacity: [0, .8, 0][index] })));
      launch(this.streak, [
        { opacity: 0, transform: "translateX(-70%)", offset: 0 },
        { opacity: .55, transform: "translateX(-15%)", offset: .28 },
        { opacity: 0, transform: "translateX(65%)", offset: 1 },
      ]);
      Promise.allSettled(this.animations.map((animation) => animation.finished)).then(() => {
        if (revision === this.revision) this.animations = [];
      });
    } catch { this.snap(ratio); }
  }

  reset() { this.previous = null; this.snap(0); }

  dispose() {
    this.reset();
    this.preference?.removeEventListener?.("change", this.onPreference);
    this.listening = false;
  }
}

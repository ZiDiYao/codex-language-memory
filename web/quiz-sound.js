function audioContext() {
  const Context = globalThis.AudioContext || globalThis.webkitAudioContext;
  return Context ? new Context() : null;
}

/** A short original confirmation sound, synthesized locally without audio files. */
export class QuizSuccessSound {
  constructor({ createContext = audioContext, canPlay = () => true, activationTimeoutMs = 700 } = {}) {
    Object.assign(this, { createContext, canPlay, activationTimeoutMs });
    this.context = null;
    this.generation = 0;
    this.played = new Set();
    this.voices = new Set();
  }

  // Called in the submit gesture, before waiting for an authenticated answer.
  arm() {
    this.stop();
    try {
      if (!this.context || this.context.state === "closed") this.context = this.createContext();
      const context = this.context;
      if (!context) return null;
      const activation = context.state === "running" ? Promise.resolve(true)
        : Promise.resolve(context.resume()).then(() => context.state === "running", () => false);
      return { generation: this.generation, context, activation };
    } catch { return null; }
  }

  async playOnce(key, token) {
    if (!token || token.generation !== this.generation || !this.canPlay() || this.played.has(key)) return false;
    this.played.add(key);
    let timer;
    try {
      const activated = await Promise.race([token.activation, new Promise((resolve) => {
        timer = globalThis.setTimeout(() => resolve(false), this.activationTimeoutMs);
      })]);
      if (!activated || token.generation !== this.generation || !this.canPlay() || token.context.state !== "running") return false;
      const context = token.context, now = context.currentTime;
      for (const [offset, frequency, volume] of [[0, 1108.73, .04], [.075, 1661.22, .035]]) {
        const oscillator = context.createOscillator(), gain = context.createGain();
        const voice = { oscillator, gain };
        this.voices.add(voice);
        oscillator.type = "sine";
        oscillator.frequency.setValueAtTime(frequency, now + offset);
        gain.gain.setValueAtTime(.0001, now + offset);
        gain.gain.exponentialRampToValueAtTime(volume, now + offset + .006);
        gain.gain.exponentialRampToValueAtTime(.0001, now + offset + .22);
        oscillator.connect(gain);
        gain.connect(context.destination);
        oscillator.onended = () => {
          this.voices.delete(voice);
          try { oscillator.disconnect(); gain.disconnect(); } catch { /* Audio cleanup is best effort. */ }
        };
        oscillator.start(now + offset);
        oscillator.stop(now + offset + .24);
      }
      return true;
    } catch {
      if (token.generation === this.generation) this.stop();
      return false;
    } finally { globalThis.clearTimeout(timer); }
  }

  stop() {
    ++this.generation;
    for (const { oscillator, gain } of this.voices) {
      try { oscillator.stop(); } catch { /* A finished oscillator cannot restart. */ }
      try { oscillator.disconnect(); gain.disconnect(); } catch { /* Audio cleanup is best effort. */ }
    }
    this.voices.clear();
  }

  reset() {
    this.stop();
    const context = this.context;
    this.context = null;
    this.played.clear();
    try { Promise.resolve(context?.close()).catch(() => {}); } catch { /* Never block quiz interaction. */ }
  }
}

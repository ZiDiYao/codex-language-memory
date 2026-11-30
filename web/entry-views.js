/** Only explicit opens reach this recorder. Rendering/restoring cards is read-only. */
export class EntryViews {
  constructor({ request, canUse, onError }) {
    Object.assign(this, { request, canUse, onError });
    this.generation = 0;
    this.recorded = new Set();
    this.pending = new Map();
    this.forgotten = new Set();
  }
  record(id) {
    if (!this.canUse() || this.recorded.has(id) || this.forgotten.has(id)) return Promise.resolve(false);
    if (this.pending.has(id)) return this.pending.get(id);
    const generation = this.generation;
    const recording = Promise.resolve().then(() => {
      if (generation === this.generation && this.canUse() && !this.forgotten.has(id)) return this.request(id);
    }).then((response) => {
      if (generation !== this.generation || this.forgotten.has(id)) return false;
      if (!response && !this.canUse()) return false;
      if (response?.status !== "recorded" || response.record_id !== id || response.viewed !== true) throw new Error("viewSaveFailed");
      this.recorded.add(id);
      return true;
    }).catch((error) => {
      if (generation === this.generation && !this.forgotten.has(id)) this.onError(error);
      return false;
    }).finally(() => { if (this.pending.get(id) === recording) this.pending.delete(id); });
    this.pending.set(id, recording);
    return recording;
  }
  forget(id) { this.forgotten.add(id); this.recorded.delete(id); this.pending.delete(id); }
  invalidate() { ++this.generation; this.recorded.clear(); this.pending.clear(); this.forgotten.clear(); }
}

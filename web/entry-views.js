/** Only explicit opens reach this recorder. Rendering/restoring cards is read-only. */
export class EntryViews {
  constructor({ request, canUse, onError }) {
    Object.assign(this, { request, canUse, onError });
    this.generation = 0;
    this.recorded = new Set();
    this.pending = new Map();
  }
  record(id) {
    if (!this.canUse() || this.recorded.has(id)) return Promise.resolve(false);
    if (this.pending.has(id)) return this.pending.get(id);
    const generation = this.generation;
    const recording = Promise.resolve().then(() => {
      if (generation === this.generation && this.canUse()) return this.request(id);
    }).then((response) => {
      if (generation !== this.generation) return false;
      if (!response && !this.canUse()) return false;
      if (response?.status !== "recorded" || response.record_id !== id || response.viewed !== true) throw new Error("viewSaveFailed");
      this.recorded.add(id);
      return true;
    }).catch((error) => {
      if (generation === this.generation) this.onError(error);
      return false;
    }).finally(() => { if (this.pending.get(id) === recording) this.pending.delete(id); });
    this.pending.set(id, recording);
    return recording;
  }
  invalidate() { ++this.generation; this.recorded.clear(); this.pending.clear(); }
}

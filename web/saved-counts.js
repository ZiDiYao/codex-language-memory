import { validSaveCounts } from "./advanced-filter-model.js";

const fields = ["keyword", "kind", "language", "status", "scene", "include_variants", "needs_enrichment",
  "date_field", "start_at", "end_at", "viewed"];

/** The Saved choices count all matches of the other active library filters. */
export function savedCountScope(filters = {}) {
  const scope = Object.fromEntries(fields.filter((key) => filters[key] != null).map((key) => [key, filters[key]]));
  if (filters.max_encounters === 1 && (filters.min_encounters == null || filters.min_encounters === 1))
    scope.min_encounters = scope.max_encounters = 1;
  else if (filters.min_encounters === 2 && filters.max_encounters == null) scope.min_encounters = 2;
  return scope;
}

/** Own request generations independently of card pagination and account state. */
export class SavedCountLoader {
  constructor({ request, onChange = () => {}, canCommit = () => true, getSource = () => 0 }) {
    Object.assign(this, { request, onChange, canCommit, getSource });
    this.version = 0;
    this.state = "idle";
    this.counts = null;
    this.key = null;
    this.source = null;
    this.pending = null;
  }

  publish(state, counts = null) {
    this.state = state;
    this.counts = counts;
    this.onChange({ state, counts });
  }

  invalidate() {
    ++this.version;
    this.key = this.source = this.pending = null;
    this.publish("idle");
  }

  matches(filters) {
    return this.key !== null && this.source === this.getSource() && this.key === JSON.stringify(savedCountScope(filters));
  }

  refresh(filters, { force = false } = {}) {
    const scope = savedCountScope(filters), key = JSON.stringify(scope), source = this.getSource();
    if (!this.canCommit(scope, source)) {
      this.invalidate();
      return Promise.resolve(false);
    }
    if (!force && this.key === key && this.source === source) {
      if (this.pending) return this.pending;
      if (this.state === "ready") return Promise.resolve(true);
    }
    const version = ++this.version;
    this.key = key;
    this.source = source;
    this.publish("loading");
    const ownsRequest = () => version === this.version;
    const isCurrent = () => ownsRequest() && source === this.getSource() && this.canCommit(scope, source);
    const discard = () => {
      if (ownsRequest()) {
        this.key = this.source = null;
        this.publish("idle");
      }
      return false;
    };
    const { min_encounters, max_encounters, ...base } = scope;
    const bucket = max_encounters === 1 ? "once" : min_encounters === 2 ? "repeated" : "total";
    const reading = (async () => {
      try {
        // Establish pending ownership before a supplied request can throw, and
        // avoid starting reads if the scope/account was invalidated meanwhile.
        await Promise.resolve();
        if (!isCurrent()) return discard();
        const [saved, notSaved] = await Promise.all([
          this.request({ ...base, favorite: true }), this.request({ ...base, favorite: false }),
        ]);
        if (!isCurrent()) return discard();
        if (!validSaveCounts(saved) || !validSaveCounts(notSaved)) throw new Error("invalid");
        const counts = { total: saved[bucket] + notSaved[bucket], saved: saved[bucket], notSaved: notSaved[bucket] };
        if (!Number.isSafeInteger(counts.total)) throw new Error("invalid");
        this.publish("ready", counts);
        return true;
      } catch {
        if (!isCurrent()) return discard();
        this.publish("error");
        return false;
      } finally {
        if (ownsRequest()) this.pending = null;
      }
    })();
    this.pending = reading;
    return reading;
  }
}

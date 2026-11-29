import { exportRange, localDate } from "./export-model.js";

const fields = ["date_field", "start_at", "end_at", "min_encounters", "max_encounters", "viewed"];

export function advancedFilters(filters = {}) {
  const result = Object.fromEntries(fields.filter((key) => filters[key] != null).map((key) => [key, filters[key]]));
  // The simplified date range always uses the library's default date basis.
  if (result.start_at || result.end_at) result.date_field = "last_seen_at";
  else delete result.date_field;
  // Retire ranges from the earlier preview rather than leave a hidden bound.
  if (!countSelection(result)) { delete result.min_encounters; delete result.max_encounters; }
  return result;
}

function countSelection(filters) {
  if (filters.max_encounters === 1 && (filters.min_encounters == null || filters.min_encounters === 1)) return "once";
  if (filters.min_encounters === 2 && filters.max_encounters == null) return "repeated";
  return "";
}

export function filterDraft(filters = {}) {
  const result = { from: "", through: "", viewed: "", countMode: countSelection(filters) };
  if (filters.start_at) result.from = localDate(new Date(filters.start_at));
  if (filters.end_at) {
    // The stored end is exclusive. Subtract an instant, not a 24-hour day (DST).
    result.through = localDate(new Date(Date.parse(filters.end_at) - 1));
  }
  if (typeof filters.viewed === "boolean") result.viewed = filters.viewed ? "yes" : "no";
  return result;
}

export function filterDraftMatches(draft, filters) {
  const applied = filterDraft(filters);
  return ["from", "through", "viewed", "countMode"].every((key) => draft[key] === applied[key]);
}

export function filterSelectionStates(draft, filters) {
  const applied = filterDraft(filters);
  const state = (selected, matches) => ({ selected: !!selected, applied: !!selected && matches });
  return {
    dates: state(draft.from || draft.through, draft.from === applied.from && draft.through === applied.through),
    viewed: state(draft.viewed, draft.viewed === applied.viewed),
    countMode: state(draft.countMode, draft.countMode === applied.countMode),
  };
}

export function draftFilters(draft) {
  const result = {};
  if (draft.from || draft.through) {
    if ([draft.from, draft.through].some((date) => date && date.startsWith("0000"))) throw new Error("filterDateInvalid");
    try { Object.assign(result, { date_field: "last_seen_at" }, exportRange("custom", draft.from, draft.through)); }
    catch { throw new Error("filterDateInvalid"); }
  }
  if (!["", "yes", "no"].includes(draft.viewed)) throw new Error("invalid");
  if (draft.viewed) result.viewed = draft.viewed === "yes";
  if (draft.countMode === "once") result.min_encounters = result.max_encounters = 1;
  else if (draft.countMode === "repeated") result.min_encounters = 2;
  else if (draft.countMode !== "") throw new Error("invalid");
  return result;
}

export function saveCountScope(context, draft) {
  const basic = ["keyword", "kind", "scene", "language", "status", "favorite", "include_variants", "needs_enrichment"];
  return { ...Object.fromEntries(basic.filter((key) => context[key] != null).map((key) => [key, context[key]])),
    ...draftFilters({ ...draft, countMode: "" }) };
}

export function saveCountScopeMatches(scope, context, draft) {
  try { return JSON.stringify(scope) === JSON.stringify(saveCountScope(context, draft)); }
  catch { return false; }
}

export function validSaveCounts(value) {
  return value && ["total", "once", "repeated"].every((key) => Number.isSafeInteger(value[key]) && value[key] >= 0) &&
    value.once + value.repeated === value.total;
}

/** An old scope or closed account/dialog must never supply the visible counts. */
export class SaveCountLoader {
  constructor({ fetchCounts, onChange, canCommit = () => true }) {
    Object.assign(this, { fetchCounts, onChange, canCommit });
    this.version = 0;
  }
  invalidate(state = "idle") { ++this.version; this.onChange({ state, counts: null }); }
  async load(scope) {
    const version = ++this.version;
    this.onChange({ state: "loading", counts: null });
    try {
      const counts = await this.fetchCounts(scope);
      if (version !== this.version || !this.canCommit(scope)) return false;
      if (!validSaveCounts(counts)) throw new Error("invalid");
      this.onChange({ state: "ready", counts });
      return true;
    } catch {
      if (version === this.version && this.canCommit(scope)) this.onChange({ state: "error", counts: null });
      return false;
    }
  }
}

export function advancedFilterCount(filters) {
  return Number(!!(filters.start_at || filters.end_at)) + Number(typeof filters.viewed === "boolean") +
    Number(filters.min_encounters != null || filters.max_encounters != null);
}

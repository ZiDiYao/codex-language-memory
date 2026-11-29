import { exportRange, localDate } from "./export-model.js";

const fields = ["date_field", "start_at", "end_at", "min_encounters", "max_encounters", "viewed"];

export function advancedFilters(filters = {}) {
  return Object.fromEntries(fields.filter((key) => filters[key] != null).map((key) => [key, filters[key]]));
}

export function filterDraft(filters = {}) {
  const result = { dateField: filters.date_field ?? "last_seen_at", from: "", through: "", viewed: "", countMode: "", count: "1", maximum: "2" };
  if (filters.start_at) result.from = localDate(new Date(filters.start_at));
  if (filters.end_at) {
    // The stored end is exclusive. Subtract an instant, not a 24-hour day (DST).
    result.through = localDate(new Date(Date.parse(filters.end_at) - 1));
  }
  if (typeof filters.viewed === "boolean") result.viewed = filters.viewed ? "yes" : "no";
  const min = filters.min_encounters, max = filters.max_encounters;
  if (min != null && max != null) {
    result.countMode = min === max ? "eq" : "between";
    result.count = String(min); result.maximum = String(max);
  } else if (min != null) {
    result.countMode = min > 1 ? "gt" : "gte";
    result.count = String(min > 1 ? min - 1 : min);
  } else if (max != null) {
    result.countMode = "lte"; result.count = String(max);
  }
  return result;
}

function positive(value) {
  if (typeof value !== "string" || !/^[1-9]\d*$/.test(value) || !Number.isSafeInteger(Number(value)))
    throw new Error("filterCountInvalid");
  return Number(value);
}

export function draftFilters(draft) {
  const result = {};
  if (draft.from || draft.through) {
    if (!["created_at", "last_seen_at"].includes(draft.dateField)) throw new Error("filterDateInvalid");
    if ([draft.from, draft.through].some((date) => date && date.startsWith("0000"))) throw new Error("filterDateInvalid");
    try { Object.assign(result, { date_field: draft.dateField }, exportRange("custom", draft.from, draft.through)); }
    catch { throw new Error("filterDateInvalid"); }
  }
  if (!["", "yes", "no"].includes(draft.viewed)) throw new Error("invalid");
  if (draft.viewed) result.viewed = draft.viewed === "yes";
  if (draft.countMode) {
    const count = positive(draft.count);
    switch (draft.countMode) {
      case "gt":
        if (!Number.isSafeInteger(count + 1)) throw new Error("filterCountInvalid");
        result.min_encounters = count + 1; break;
      case "gte": result.min_encounters = count; break;
      case "eq": result.min_encounters = result.max_encounters = count; break;
      case "lte": result.max_encounters = count; break;
      case "between":
        result.min_encounters = count; result.max_encounters = positive(draft.maximum);
        if (result.max_encounters < count) throw new Error("filterCountInvalid");
        break;
      default: throw new Error("filterCountInvalid");
    }
  }
  return result;
}

export function advancedFilterCount(filters) {
  return Number(!!(filters.start_at || filters.end_at)) + Number(typeof filters.viewed === "boolean") +
    Number(filters.min_encounters != null || filters.max_encounters != null);
}

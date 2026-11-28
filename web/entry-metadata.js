export function savedCount(record, t) {
  const count = record.encounter_count;
  if (!Number.isSafeInteger(count) || count < 1) return "";
  return t(count === 1 ? "savedOnce" : "savedTimes", { count });
}

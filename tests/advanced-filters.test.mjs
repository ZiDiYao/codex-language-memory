import assert from "node:assert/strict";
import test from "node:test";
import { advancedFilters, advancedFilterCount, filterDraft, draftFilters } from "../web/advanced-filter-model.js";
import { EntryViews } from "../web/entry-views.js";
import { messages } from "../web/i18n.js";

test("advanced conditions combine without dropping false or changing basic filters", () => {
  const draft = { ...filterDraft(), from: "2026-11-28", through: "2026-11-28", viewed: "no", countMode: "gt", count: "1" };
  const scope = draftFilters(draft);
  assert.equal(scope.date_field, "last_seen_at");
  assert.equal(scope.viewed, false);
  assert.equal(scope.min_encounters, 2);
  assert.equal(advancedFilterCount(scope), 3);
  assert.deepEqual(advancedFilters({ ...scope, favorite: true, language: "en", scene: "Food" }), scope);
  assert.deepEqual(draftFilters(filterDraft()), {});
  assert.equal(advancedFilterCount({ date_field: "last_seen_at" }), 0);
});

test("calendar ranges include the entire end date and round trip over DST", () => {
  const before = process.env.TZ;
  process.env.TZ = "America/Toronto";
  try {
    const scope = draftFilters({ ...filterDraft(), dateField: "created_at", from: "2026-11-01", through: "2026-11-01" });
    assert.equal(scope.start_at, "2026-11-01T04:00:00.000Z");
    assert.equal(scope.end_at, "2026-11-02T05:00:00.000Z");
    assert.equal(Date.parse(scope.end_at) - Date.parse(scope.start_at), 25 * 60 * 60 * 1000);
    const restored = filterDraft(scope);
    assert.equal(restored.from, "2026-11-01"); assert.equal(restored.through, "2026-11-01");
    assert.deepEqual(draftFilters(restored), scope);
  } finally { if (before === undefined) delete process.env.TZ; else process.env.TZ = before; }
  const base = filterDraft();
  assert.equal("start_at" in draftFilters({ ...base, through: "2026-11-28" }), false);
  assert.equal("end_at" in draftFilters({ ...base, from: "2026-11-28" }), false);
  for (const patch of [{ from: "2026-02-30" }, { through: "0000-01-01" }, { from: "2026-11-29", through: "2026-11-28" }])
    assert.throws(() => draftFilters({ ...base, ...patch }), /filterDateInvalid/);
});

test("count comparisons have exact inclusive bounds and reject unsafe values", () => {
  const draft = { ...filterDraft(), count: "2", maximum: "4" };
  for (const [countMode, expected] of Object.entries({
    gt: { min_encounters: 3 }, gte: { min_encounters: 2 }, eq: { min_encounters: 2, max_encounters: 2 },
    lte: { max_encounters: 2 }, between: { min_encounters: 2, max_encounters: 4 },
  })) {
    const scope = draftFilters({ ...draft, countMode });
    assert.deepEqual(scope, expected);
    assert.deepEqual(draftFilters(filterDraft(scope)), scope);
  }
  for (const count of ["", "0", "-1", "1.5", "1e3", "true", "9007199254740992"])
    assert.throws(() => draftFilters({ ...draft, countMode: "gte", count }), /filterCountInvalid/);
  assert.throws(() => draftFilters({ ...draft, countMode: "gt", count: "9007199254740991" }), /filterCountInvalid/);
  assert.throws(() => draftFilters({ ...draft, countMode: "between", maximum: "1" }), /filterCountInvalid/);
});

test("view writes are deduplicated, retry on failure and never survive an account switch", async () => {
  let resolve, calls = 0, errors = 0, fail = false, active = true;
  const views = new EntryViews({
    canUse: () => active,
    request: async (id) => { calls++; if (fail) throw new Error("offline"); return new Promise((yes) => { resolve = () => yes({ status: "recorded", record_id: id, viewed: true }); }); },
    onError: () => { errors++; },
  });
  const first = views.record(1);
  assert.equal(views.record(1), first);
  await Promise.resolve(); resolve(); await first;
  await views.record(1); assert.equal(calls, 1);
  fail = true; assert.equal(await views.record(2), false); assert.equal(errors, 1);
  fail = false; const retry = views.record(2); await Promise.resolve(); resolve(); assert.equal(await retry, true);
  const oldAccount = views.record(3); views.invalidate(); await oldAccount;
  assert.equal(calls, 3, "the queued old-account request never starts");
  const nextAccount = views.record(1); await Promise.resolve(); views.invalidate(); resolve(); await nextAccount;
  assert.equal(views.recorded.size, 0, "a stale response never marks the next account's entry");
  active = false; await views.record(5); assert.equal(errors, 1);
});

test("all interface languages include every advanced filter label", () => {
  const keys = Object.keys(messages.en).filter((key) => key.startsWith("filter") || key === "viewSaveFailed");
  for (const strings of Object.values(messages)) for (const key of keys) assert.equal(typeof strings[key], "string", key);
});

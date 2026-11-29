import assert from "node:assert/strict";
import test from "node:test";
import { advancedFilters, advancedFilterCount, filterDraft, draftFilters, filterDraftMatches, filterSelectionStates, saveCountScope, saveCountScopeMatches, validSaveCounts, SaveCountLoader } from "../web/advanced-filter-model.js";
import { EntryViews } from "../web/entry-views.js";
import { messages } from "../web/i18n.js";
import { calendarDate, localDate } from "../web/export-model.js";

test("advanced conditions combine without dropping false or changing basic filters", () => {
  const draft = { ...filterDraft(), from: "2026-11-28", through: "2026-11-28", viewed: "no", countMode: "repeated" };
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
    const scope = draftFilters({ ...filterDraft(), from: "2026-11-01", through: "2026-11-01" });
    assert.equal(scope.date_field, "last_seen_at");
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

test("future draft dates cannot reach Apply or scoped count requests", () => {
  const date = calendarDate(localDate()); date.setDate(date.getDate() + 1);
  const tomorrow = localDate(date), base = filterDraft();
  const current = saveCountScope({}, base);
  for (const patch of [{ from: tomorrow }, { through: tomorrow }, { from: localDate(), through: tomorrow }]) {
    const draft = { ...base, ...patch };
    assert.throws(() => draftFilters(draft), /filterDateInvalid/);
    assert.throws(() => saveCountScope({}, draft), /filterDateInvalid/);
    assert.equal(saveCountScopeMatches(current, {}, draft), false);
  }
});

test("saved-frequency choices are only once or more than once", () => {
  for (const [countMode, scope] of Object.entries({ once: { min_encounters: 1, max_encounters: 1 }, repeated: { min_encounters: 2 } })) {
    assert.deepEqual(draftFilters({ ...filterDraft(), countMode }), scope);
    assert.equal(filterDraft(scope).countMode, countMode);
    assert.deepEqual(advancedFilters(scope), scope);
  }
  for (const countMode of ["gt", "gte", "eq", "lte", "between"])
    assert.throws(() => draftFilters({ ...filterDraft(), countMode }), /invalid/);
  assert.deepEqual(advancedFilters({ language: "en", viewed: false, max_encounters: 3 }), { viewed: false }, "retired preview ranges cannot hide behind an Any label");
  assert.equal("count" in filterDraft(), false);
  assert.equal("maximum" in filterDraft(), false);
});

test("retired date-type selections cannot leave a hidden date basis", () => {
  const prior = { date_field: "created_at", start_at: "2026-11-28T05:00:00.000Z", end_at: "2026-11-29T05:00:00.000Z", viewed: false, min_encounters: 2 };
  assert.deepEqual(advancedFilters(prior), { ...prior, date_field: "last_seen_at" });
  const draft = filterDraft(prior);
  assert.equal("dateField" in draft, false);
  assert.equal(draftFilters(draft).date_field, "last_seen_at");
  assert.equal(saveCountScope(prior, draft).date_field, "last_seen_at");
  assert.deepEqual(advancedFilters({ date_field: "created_at", viewed: false }), { viewed: false });
});

test("selected conditions are distinct from the conditions applied to the result list", () => {
  const applied = { start_at: "2026-11-28T05:00:00.000000+00:00", end_at: "2026-11-29T05:00:00.000000+00:00", viewed: false, min_encounters: 2 };
  const draft = filterDraft(applied);
  assert.equal(filterDraftMatches(draft, applied), true);
  assert.deepEqual(filterSelectionStates(draft), { dates: true, viewed: true, countMode: true });
  draft.from = "2026-11-27"; draft.countMode = "once";
  assert.equal(filterDraftMatches(draft, applied), false);
  assert.deepEqual(filterSelectionStates(draft), { dates: true, viewed: true, countMode: true });
  assert.deepEqual(filterSelectionStates(filterDraft()), { dates: false, viewed: false, countMode: false });
});

test("option counts follow all other draft filters and ignore the current frequency selection", () => {
  const context = { include_variants: true, language: "en", kind: "word", keyword: "term", scene: "Food", favorite: true, status: "new", min_encounters: 2, start_at: "2026-01-01T00:00:00Z", viewed: true };
  const draft = { ...filterDraft(), from: "2026-11-28", through: "2026-11-28", viewed: "no", countMode: "once" };
  const scope = saveCountScope(context, draft);
  assert.deepEqual(scope, { include_variants: true, keyword: "term", kind: "word", scene: "Food", language: "en", status: "new", favorite: true, ...draftFilters({ ...draft, countMode: "" }) });
  assert.deepEqual(saveCountScope(context, { ...draft, countMode: "repeated" }), scope);
  assert.equal("min_encounters" in scope, false); assert.equal("max_encounters" in scope, false);
  assert.equal("start_at" in saveCountScope(context, filterDraft()), false);
  assert.equal("viewed" in saveCountScope(context, filterDraft()), false);
  assert.equal(validSaveCounts({ total: 0, once: 0, repeated: 0 }), true);
  assert.equal(validSaveCounts({ total: 95, once: 50, repeated: 45 }), true);
  for (const counts of [{ total: 3, once: 1, repeated: 1 }, { total: 0, once: -1, repeated: 1 }, { total: "3", once: 1, repeated: 2 }])
    assert.equal(validSaveCounts(counts), false);
});

test("count loading rejects stale scope/account responses and retries without showing invented zeros", async () => {
  const pending = [], states = [];
  let current = true;
  const loader = new SaveCountLoader({ fetchCounts: (scope) => new Promise((resolve, reject) => pending.push({ scope, resolve, reject })), canCommit: () => current, onChange: (state) => states.push(state) });
  const old = loader.load({ viewed: true });
  const latest = loader.load({ viewed: false });
  pending[1].resolve({ total: 3, once: 2, repeated: 1 }); assert.equal(await latest, true);
  pending[0].resolve({ total: 7, once: 5, repeated: 2 }); assert.equal(await old, false);
  assert.equal(states.at(-1).counts.total, 3);
  const failed = loader.load({}); assert.deepEqual(states.at(-1), { state: "loading", counts: null });
  pending[2].reject(new Error("offline")); await failed; assert.deepEqual(states.at(-1), { state: "error", counts: null });
  const retry = loader.load({}); pending[3].resolve({ total: 0, once: 0, repeated: 0 }); assert.equal(await retry, true);
  const switched = loader.load({}); loader.invalidate(); pending[4].resolve({ total: 2, once: 1, repeated: 1 }); await switched;
  assert.deepEqual(states.at(-1), { state: "idle", counts: null });
  const closed = loader.load({}); current = false; pending[5].resolve({ total: 2, once: 1, repeated: 1 }); assert.equal(await closed, false);
});

test("a background change to the basic scope cannot commit old frequency totals", async () => {
  const pending = [], states = [];
  let context = { include_variants: true, language: "en", scene: "Food" }, draft = filterDraft();
  const loader = new SaveCountLoader({
    fetchCounts: (scope) => new Promise((resolve) => pending.push({ scope, resolve })),
    canCommit: (scope) => saveCountScopeMatches(scope, context, draft),
    onChange: (state) => states.push(state),
  });
  const old = loader.load(saveCountScope(context, draft));
  context = { ...context, language: "fr", scene: "" };
  pending[0].resolve({ total: 8, once: 5, repeated: 3 });
  assert.equal(await old, false);
  assert.equal(states.some(({ state }) => state === "ready"), false, "totals for the old basic filters never appear");
  const current = loader.load(saveCountScope(context, draft));
  pending[1].resolve({ total: 2, once: 2, repeated: 0 });
  assert.equal(await current, true);
  assert.deepEqual(states.at(-1), { state: "ready", counts: { total: 2, once: 2, repeated: 0 } });
  const previousScope = saveCountScope(context, draft);
  draft = { ...draft, from: "2026-02-30" };
  assert.equal(saveCountScopeMatches(previousScope, context, draft), false, "an invalid in-progress draft safely rejects a pending result");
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

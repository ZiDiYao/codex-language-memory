import assert from "node:assert/strict";
import test from "node:test";
import { webcrypto } from "node:crypto";
import { createBrowserHistoryStorage, HistoryPosition, historyFilterKey, validHistoryState } from "../web/history-position.js";

const filters = { include_variants: true, language: "en" };
const view = (latest = 10) => ({ anchor_id: 17, anchor_top: -24, scroll_y: 4200, loaded_count: 120, expanded_ids: [17, 18], latest_point_id: latest });
const state = (latest = 10, scope = filters) => ({ filter_key: JSON.stringify(scope), filters: { ...scope }, view: view(latest) });
function deferred() { let resolve, reject; const promise = new Promise((yes, no) => { resolve = yes; reject = no; }); return { promise, resolve, reject }; }

test("Saved view checkpoints keep their boolean favorite scope distinct from all entries", () => {
  const saved = { ...filters, favorite: true };
  assert.equal(validHistoryState(state(10, saved)), true);
  assert.notEqual(historyFilterKey(saved), historyFilterKey(filters));
  assert.notEqual(historyFilterKey({ ...filters, favorite: false }), historyFilterKey(filters));
  assert.equal(historyFilterKey({ ...filters, favorite: "true" }), null);
});
test("advanced date checkpoints keep valid microsecond boundaries and reject reversed instants", () => {
  const scope = { ...filters, start_at: "2026-11-28T00:00:00.000001Z", end_at: "2026-11-28T00:00:00.000002Z" };
  assert.notEqual(historyFilterKey(scope), null);
  assert.equal(validHistoryState(state(10, scope)), true);
  assert.equal(validHistoryState({ ...state(10, scope), filters: { ...scope,
    start_at: "2026-11-28T00:00:00.000001+00:00", end_at: "2026-11-28T00:00:00.000002+00:00" } }), true);
  assert.equal(historyFilterKey({ ...scope, start_at: scope.end_at, end_at: scope.start_at }), null);
  assert.equal(historyFilterKey({ ...scope, start_at: scope.end_at }), null);
  assert.equal(validHistoryState({ ...state(10, scope), filters: { ...scope, end_at: "2026-11-28T00:00:00.000003Z" } }), false);
});
function fixture({ saved = state(), restore = async () => true, storage, ...options } = {}) {
  const writes = [], plans = [];
  let currentFilters = { ...filters };
  const position = new HistoryPosition({
    storage: storage ?? { read: async () => saved, write: async (next) => { writes.push(next); return next; } },
    getFilters: () => currentFilters,
    capture: () => { const { latest_point_id, ...captured } = view(); return captured; },
    restore: async (plan) => { plans.push(plan); position.committed(plan.filters); return restore(plan); },
    ...options,
  });
  return { position, writes, plans, select(next) { currentFilters = next; position.committed(next); } };
}

test("advanced history scopes persist ranges and unviewed, including canonical backend defaults", () => {
  const scope = { ...filters, date_field: "created_at", start_at: "2026-11-28T05:00:00.000Z", end_at: "2026-11-29T05:00:00.000Z", viewed: false, min_encounters: 2 };
  const saved = state(10, scope);
  assert.equal(validHistoryState(saved), true);
  saved.filters.start_at = "2026-11-28T05:00:00.000000+00:00";
  saved.filters.end_at = "2026-11-29T05:00:00.000000+00:00";
  saved.filters.max_encounters = null;
  assert.equal(validHistoryState(saved), true);
  assert.notEqual(historyFilterKey(scope), historyFilterKey({ ...scope, viewed: true }));
  for (const patch of [{ viewed: "false" }, { min_encounters: 0 }, { max_encounters: 1 }, { date_field: "updated_at" }, { start_at: "2026-02-30T00:00:00Z" }, { start_at: scope.end_at }])
    assert.equal(historyFilterKey({ ...scope, ...patch }), null);
  const defaulted = state(); defaulted.filters.date_field = "last_seen_at";
  assert.equal(validHistoryState(defaulted), true);
});

test("a reopen without a new point restores its deep page, anchor and expanded cards", async () => {
  const f = fixture();
  f.position.observe(10);
  assert.equal(await f.position.resume({ initial: true, contentVersion: 99 }), true);
  assert.equal(f.plans[0].toTop, false);
  assert.equal(f.plans[0].state.view.loaded_count, 120);
  assert.equal(f.plans[0].state.view.anchor_id, 17);
  assert.deepEqual(f.plans[0].state.view.expanded_ids, [17, 18]);
  f.position.observe(10); // An edit, merged encounter or enrichment changes content, not creation identity.
  assert.equal(await f.position.resume({ contentVersion: 100 }), true);
  assert.equal(f.plans.at(-1).toTop, false);
  assert.equal(f.position.acknowledgedPointId, 10);
});

test("background synchronization retains an unacknowledged creation even if total record count is unchanged", async () => {
  const f = fixture();
  f.position.observe(10);
  await f.position.resume({ initial: true });
  f.position.observe(11); // A new row replaces a deleted row: count is irrelevant.
  await f.position.save();
  assert.equal(f.writes.at(-1).view.latest_point_id, 10);
  assert.equal(f.plans.length, 1, "polling/scroll saves never move the reader");
  await f.position.resume();
  assert.equal(f.plans.at(-1).toTop, true);
  assert.equal(f.position.acknowledgedPointId, 11);
  await f.position.save();
  assert.equal(f.writes.at(-1).view.latest_point_id, 11);
});

test("failed or user-canceled top restoration does not acknowledge the new point", async () => {
  const pending = deferred();
  let succeed = true;
  const f = fixture({ restore: (plan) => plan.toTop ? pending.promise : Promise.resolve(succeed) });
  f.position.observe(10);
  await f.position.resume({ initial: true });
  f.position.observe(11);
  const restoring = f.position.resume();
  await Promise.resolve(); await Promise.resolve();
  f.position.cancelRestore();
  pending.resolve(true);
  assert.equal(await restoring, false);
  assert.equal(f.position.acknowledgedPointId, 10);
  await f.position.save();
  assert.equal(f.writes.at(-1).view.latest_point_id, 10);
  const failed = fixture({ restore: async () => false });
  failed.position.observe(11);
  assert.equal(await failed.position.resume({ initial: true }), false);
  assert.equal(failed.position.acknowledgedPointId, null);
});

test("late account reads cannot restore or save another account's checkpoint", async () => {
  const old = deferred(), writes = [], plans = [];
  const position = new HistoryPosition({ storage: { read: () => old.promise, write: async (value) => writes.push(value) },
    getFilters: () => filters, capture: () => view(), restore: async (plan) => { plans.push(plan); return true; } });
  position.observe(10);
  const reading = position.resume({ initial: true });
  await Promise.resolve();
  position.invalidate();
  position.observe(1);
  old.resolve(state());
  assert.equal(await reading, false);
  assert.deepEqual(plans, []);
  assert.deepEqual(writes, []);
  assert.equal(position.latestPointId, 1);
});

test("the acknowledged watermark never goes backwards when selecting an older filter checkpoint", async () => {
  const french = { include_variants: true, language: "fr" };
  const f = fixture({ storage: { read: async ({ filter_key } = {}) => filter_key === JSON.stringify(french) ? state(4, french) : state(10), write: async (next) => next } });
  f.position.observe(20);
  await f.position.resume({ initial: true });
  assert.equal(f.position.acknowledgedPointId, 20);
  f.select(french);
  await f.position.resume();
  assert.equal(f.plans.at(-1).toTop, false);
  assert.equal(f.position.acknowledgedPointId, 20);
  f.position.observe(19); // Deleting the largest current row is not a creation event.
  await f.position.resume();
  assert.equal(f.position.acknowledgedPointId, 20);
});

test("native responses may expand default filters without changing the saved scope", async () => {
  const expanded = { ...state(), filters: { keyword: null, kind: null, scene: null, status: null, language: "en", include_variants: true, needs_enrichment: false } };
  assert.equal(validHistoryState(expanded), true);
  const f = fixture({ saved: expanded });
  f.position.observe(10);
  await f.position.resume({ initial: true });
  assert.deepEqual(f.plans[0].filters, filters);
  assert.equal(validHistoryState({ ...expanded, filters: { ...expanded.filters, language: "fr" } }), false);
  assert.equal(historyFilterKey({ user_id: "another" }), null);
});

test("browser checkpoints persist metadata with hashed origin/issuer/account isolation", async () => {
  const values = new Map(), store = { getItem: (key) => values.get(key) ?? null, setItem: (key, value) => values.set(key, value) };
  const options = { apiBaseUrl: "https://api.example/path", issuer: "https://issuer.example/", subject: "alice-private-id", storage: store, crypto: webcrypto };
  const first = createBrowserHistoryStorage(options);
  await first.write(state());
  assert.equal([...values.keys()][0].includes("alice"), false);
  assert.match([...values.keys()][0], /^sayrove\.history\.v1\.[a-f0-9]{64}$/);
  assert.deepEqual(await createBrowserHistoryStorage(options).read(), state());
  for (const changed of [{ subject: "bob" }, { issuer: "https://other.example/" }, { apiBaseUrl: "https://other-api.example" }])
    assert.equal((await createBrowserHistoryStorage({ ...options, ...changed }).read()).view, null);
  assert.equal([...values.values()][0].includes("alice-private-id"), false);
});

test("blocked browser storage, unavailable native storage and malformed snapshots do not block the library", async () => {
  const browser = createBrowserHistoryStorage({ apiBaseUrl: "https://api.example", issuer: "https://issuer.example", subject: "alice", crypto: webcrypto,
    storage: { getItem() { throw new Error("blocked"); }, setItem() { throw new Error("quota"); } } });
  await browser.write(state());
  assert.deepEqual(await browser.read(), state(), "storage failures retain this page's memory snapshot");
  const f = fixture({ storage: { read: async () => { throw new Error("offline"); }, write: async () => { throw new Error("offline"); } } });
  f.position.observe(10);
  assert.equal(await f.position.resume({ initial: true }), true);
  assert.equal(f.plans[0].state, null);
  assert.equal(validHistoryState({ ...state(), view: { ...view(), scroll_y: Infinity } }), false);
  assert.equal(validHistoryState({ ...state(), view: { ...view(), loaded_count: 2001 } }), false);
});

test("Reset detects a failed durable browser save and can retry without restoring the old selection", async () => {
  const values = new Map();
  let blocked = false;
  const options = { apiBaseUrl: "https://api.example", issuer: "https://issuer.example", subject: "alice", crypto: webcrypto,
    storage: { getItem: (key) => values.get(key) ?? null, setItem(key, value) { if (blocked) throw new Error("quota"); values.set(key, value); } } };
  const browser = createBrowserHistoryStorage(options), f = fixture({ storage: browser });
  const selected = { ...filters, viewed: true, min_encounters: 2 };
  f.select(selected); assert.equal(await f.position.save(), true);
  blocked = true;
  f.select(filters); assert.equal(await f.position.save(), false);
  assert.deepEqual((await browser.read()).filters, filters, "the current page retains the explicit Reset");
  assert.deepEqual((await createBrowserHistoryStorage(options).read()).filters, selected, "a failed save is not reported as persistent");
  blocked = false; assert.equal(await f.position.save(), true);
  assert.deepEqual((await createBrowserHistoryStorage(options).read()).filters, filters, "retry persists the cleared scope");
});

test("deletion removes only its record references from every persisted browser filter and keeps account isolation", async () => {
  const values = new Map();
  const options = { apiBaseUrl: "https://api.example", issuer: "https://issuer.example", subject: "alice", crypto: webcrypto,
    storage: { getItem: (key) => values.get(key) ?? null, setItem: (key, value) => values.set(key, value) } };
  const browser = createBrowserHistoryStorage(options), before = [];
  for (let index = 0; index < 12; index++) {
    const checkpoint = state(10, { ...filters, keyword: `filter ${index}`, favorite: index % 2 === 0 });
    if (index % 2) checkpoint.view.anchor_id = 18;
    before.push(checkpoint);
    await browser.write(checkpoint);
  }
  const other = createBrowserHistoryStorage({ ...options, subject: "bob" });
  await other.write(state());
  // A new instance has no visited-view cache and must clean all persisted scopes.
  const reopened = createBrowserHistoryStorage(options);
  assert.equal(await reopened.forgetRecord(17), true);
  const restarted = createBrowserHistoryStorage(options);
  for (const checkpoint of before) {
    const actual = await restarted.read({ filter_key: checkpoint.filter_key });
    assert.deepEqual(actual.filters, checkpoint.filters);
    assert.deepEqual(actual.view.expanded_ids, [18]);
    assert.equal(actual.view.anchor_id, checkpoint.view.anchor_id === 17 ? null : 18);
    assert.equal(actual.view.anchor_top, checkpoint.view.anchor_id === 17 ? 0 : -24);
    assert.equal(actual.view.scroll_y, checkpoint.view.scroll_y);
    assert.equal(actual.view.loaded_count, checkpoint.view.loaded_count);
    assert.equal(actual.view.latest_point_id, checkpoint.view.latest_point_id);
  }
  assert.equal((await restarted.read()).filter_key, before.at(-1).filter_key, "deletion retains the selected filter");
  assert.deepEqual(await createBrowserHistoryStorage({ ...options, subject: "bob" }).read(), state());
  assert.equal(await reopened.write(before.at(-1)) !== false, true);
  assert.deepEqual((await reopened.read()).view.expanded_ids, [18], "an older queued snapshot cannot reintroduce deleted references");
});

test("deletion waits for an in-flight checkpoint, skips old queued writes and preserves a newer scope save", async () => {
  const first = deferred(), writes = [], stored = new Map();
  let capture = view();
  const storage = { read: async () => null, write: async (next) => {
    writes.push(next);
    if (writes.length === 1) await first.promise;
    stored.set(next.filter_key, next);
    return next;
  } };
  const f = fixture({ storage, capture: () => capture });
  f.select(filters);
  const inFlight = f.position.save();
  await Promise.resolve();
  const second = { ...filters, favorite: false };
  f.select(second);
  const staleQueued = f.position.save();
  const deleting = f.position.forgetRecord(17);
  for (const checkpoint of f.position.views.values()) {
    assert.equal(checkpoint.view.anchor_id, null);
    assert.deepEqual(checkpoint.view.expanded_ids, [18]);
  }
  capture = { ...view(), anchor_id: 18, anchor_top: -9, expanded_ids: [17, 18, 19] };
  const newer = f.position.save();
  assert.equal(writes.length, 1, "cleanup must wait for the old transport");
  first.resolve();
  assert.equal(await inFlight, true);
  assert.equal(await staleQueued, false);
  assert.equal(await deleting, true);
  assert.equal(await newer, true);
  assert.equal(writes.length, 3);
  assert.equal(stored.get(JSON.stringify(filters)).view.anchor_id, null);
  const latest = stored.get(JSON.stringify(second));
  assert.equal(latest.view.anchor_id, 18);
  assert.equal(latest.view.anchor_top, -9);
  assert.deepEqual(latest.view.expanded_ids, [18, 19]);
  assert.deepEqual(latest.filters, second);
});

test("deletion cancels an older restore and delegates cleanup of browser views outside the current cache", async () => {
  const old = deferred(), options = { apiBaseUrl: "https://api.example", issuer: "https://issuer.example", subject: "alice", crypto: webcrypto };
  const values = new Map();
  options.storage = { getItem: (key) => values.get(key) ?? null, setItem: (key, value) => values.set(key, value) };
  const browser = createBrowserHistoryStorage(options);
  const hidden = { ...filters, favorite: true };
  await browser.write(state(10, filters));
  await browser.write(state(10, hidden));
  const plans = [];
  const f = fixture({ storage: { ...browser, read: () => old.promise }, restore: async (plan) => { plans.push(plan); return true; } });
  const restoring = f.position.resume({ initial: true });
  await Promise.resolve();
  const deleting = f.position.forgetRecord(17);
  old.resolve(state());
  assert.equal(await restoring, false);
  assert.equal(await deleting, true);
  assert.deepEqual(plans, []);
  const reopened = createBrowserHistoryStorage(options);
  for (const scope of [filters, hidden]) {
    const checkpoint = await reopened.read({ filter_key: JSON.stringify(scope) });
    assert.equal(checkpoint.view.anchor_id, null);
    assert.deepEqual(checkpoint.view.expanded_ids, [18]);
  }
});

test("account invalidation cancels queued deletion cleanup and does not forget a reused ID in the new account", async () => {
  const old = deferred(), oldWrites = [], forgotten = [], nextWrites = [];
  const f = fixture({ storage: { read: async () => null,
    write: async (next) => { oldWrites.push(next); await old.promise; return next; },
    forgetRecord: async (id) => { forgotten.push(id); return true; } } });
  f.select(filters);
  const saving = f.position.save();
  await Promise.resolve();
  const deleting = f.position.forgetRecord(17);
  f.position.invalidate();
  f.position.storage = { read: async () => null, write: async (next) => { nextWrites.push(next); return next; } };
  f.select(filters);
  assert.equal(await f.position.save(), true);
  old.resolve();
  assert.equal(await saving, false);
  assert.equal(await deleting, false);
  assert.equal(oldWrites.length, 1);
  assert.deepEqual(forgotten, []);
  assert.equal(nextWrites[0].view.anchor_id, 17);
  assert.deepEqual(nextWrites[0].view.expanded_ids, [17, 18]);
});

test("failed browser deletion cleanup retains the pruned memory view and can retry durable storage", async () => {
  let blocked = false;
  const values = new Map();
  const options = { apiBaseUrl: "https://api.example", issuer: "https://issuer.example", subject: "alice", crypto: webcrypto,
    storage: { getItem: (key) => values.get(key) ?? null, setItem(key, value) { if (blocked) throw new Error("quota"); values.set(key, value); } } };
  const browser = createBrowserHistoryStorage(options);
  await browser.write(state());
  blocked = true;
  assert.equal(await browser.forgetRecord(17), false);
  assert.equal((await browser.read()).view.anchor_id, null);
  assert.equal((await createBrowserHistoryStorage(options).read()).view.anchor_id, 17);
  blocked = false;
  assert.equal(await browser.forgetRecord(17), true);
  assert.equal((await createBrowserHistoryStorage(options).read()).view.anchor_id, null);
});

test("a browser cleanup that loses its account generation while waiting for identity hashing cannot persist", async () => {
  const hashing = deferred(), writes = [];
  let current = true;
  const browser = createBrowserHistoryStorage({ apiBaseUrl: "https://api.example", issuer: "https://issuer.example", subject: "alice",
    crypto: { subtle: { digest: () => hashing.promise } },
    storage: { getItem: () => JSON.stringify({ last_key: state().filter_key, entries: [state()] }),
      setItem: (...args) => writes.push(args) } });
  const deleting = browser.forgetRecord(17, { isCurrent: () => current });
  await Promise.resolve();
  current = false;
  hashing.resolve(new Uint8Array(32).buffer);
  assert.equal(await deleting, false);
  assert.deepEqual(writes, []);
});

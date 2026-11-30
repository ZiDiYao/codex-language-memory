import assert from "node:assert/strict";
import test from "node:test";
import { savedCountScope, SavedCountLoader } from "../web/saved-counts.js";

const response = (once, repeated) => ({ total: once + repeated, once, repeated });
function deferred() {
  let resolve, reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}
function pendingLoader(options = {}) {
  const calls = [], states = [];
  const loader = new SavedCountLoader({
    request(scope) { const pending = deferred(); calls.push({ scope, ...pending }); return pending.promise; },
    onChange: (state) => states.push(state), ...options,
  });
  const complete = (offset, saved = response(2, 3), notSaved = response(7, 11)) => {
    calls[offset].resolve(saved); calls[offset + 1].resolve(notSaved);
  };
  return { loader, calls, states, complete };
}

test("saved scope retains the other filters, removes own selection and pagination, and canonicalizes supported count modes", () => {
  const filters = { favorite: true, cursor: "old-page", offset: 50, limit: 20, ignored: "no", keyword: "starch",
    kind: "word", language: "en", scene: "Food", include_variants: true, needs_enrichment: false,
    date_field: "last_seen_at", start_at: "2026-11-01T00:00:00Z", end_at: "2026-12-01T00:00:00Z", viewed: false,
    max_encounters: 1 };
  const original = structuredClone(filters);
  const scope = savedCountScope(filters);
  assert.deepEqual(scope, { keyword: "starch", kind: "word", language: "en", scene: "Food", include_variants: true,
    needs_enrichment: false, date_field: "last_seen_at", start_at: filters.start_at, end_at: filters.end_at, viewed: false,
    min_encounters: 1, max_encounters: 1 });
  assert.equal(JSON.stringify(scope), JSON.stringify(savedCountScope(Object.fromEntries(Object.entries({ ...filters, favorite: false }).reverse()))));
  assert.deepEqual(savedCountScope({ min_encounters: 2, max_encounters: null }), { min_encounters: 2 });
  assert.deepEqual(savedCountScope({ min_encounters: 3, max_encounters: 7 }), {}, "retired ranges follow the current filter model's normalization");
  assert.deepEqual(savedCountScope({ status: "new" }), { status: "new" }, "supported legacy context stays part of the API scope");
  assert.deepEqual(filters, original);
});

test("counts use complete server aggregates for all, once and repeated without adding card pagination", async () => {
  const saved = response(100, 37), notSaved = response(40, 360), original = structuredClone([saved, notSaved]);
  for (const [bounds, expected] of [
    [{}, { total: 537, saved: 137, notSaved: 400 }],
    [{ max_encounters: 1 }, { total: 140, saved: 100, notSaved: 40 }],
    [{ min_encounters: 2 }, { total: 397, saved: 37, notSaved: 360 }],
  ]) {
    const calls = [];
    const loader = new SavedCountLoader({ request: async (scope) => {
      calls.push(scope); return scope.favorite ? saved : notSaved;
    } });
    assert.equal(await loader.refresh({ language: "en", viewed: false, favorite: false, limit: 20, offset: 40, cursor: "page", ...bounds }), true);
    assert.deepEqual(loader.counts, expected);
    assert.equal(loader.state, "ready");
    assert.deepEqual(calls, [{ language: "en", viewed: false, favorite: true }, { language: "en", viewed: false, favorite: false }]);
    assert.ok(loader.counts.total > 50, "the dropdown is independent of the number of loaded cards");
  }
  assert.deepEqual([saved, notSaved], original);
});

test("zero matches remain real zero counts", async () => {
  const loader = new SavedCountLoader({ request: async () => response(0, 0) });
  assert.equal(await loader.refresh({}), true);
  assert.deepEqual(loader.counts, { total: 0, saved: 0, notSaved: 0 });
});

test("same pending and successful scope is reused across Saved selections while force refreshes it", async () => {
  const { loader, calls, complete } = pendingLoader();
  const first = loader.refresh({ language: "en", favorite: true });
  assert.equal(loader.counts, null);
  assert.equal(loader.refresh({ favorite: false, language: "en" }), first);
  await Promise.resolve();
  assert.equal(calls.length, 2);
  assert.equal(loader.matches({ language: "en", favorite: false, limit: 20 }), true);
  assert.equal(loader.matches({ language: "ja" }), false);
  complete(0);
  assert.equal(await first, true);
  assert.equal(await loader.refresh({ language: "en" }), true);
  assert.equal(calls.length, 2);
  const forced = loader.refresh({ language: "en" }, { force: true });
  await Promise.resolve();
  assert.equal(calls.length, 4);
  assert.equal(loader.state, "loading");
  assert.equal(loader.counts, null, "a mutation refresh hides outdated counts immediately");
  complete(2, response(1, 2), response(0, 0));
  assert.equal(await forced, true);
  assert.deepEqual(loader.counts, { total: 3, saved: 3, notSaved: 0 });
});

test("older scope successes and errors cannot replace the newest completed counts", async () => {
  for (const oldFails of [false, true]) {
    const { loader, calls, states, complete } = pendingLoader();
    const old = loader.refresh({ keyword: "old" });
    await Promise.resolve();
    const next = loader.refresh({ keyword: "new" });
    await Promise.resolve();
    complete(2, response(1, 0), response(0, 0));
    assert.equal(await next, true);
    const published = states.length;
    if (oldFails) { calls[0].reject(new Error("old failure")); calls[1].resolve(response(100, 200)); }
    else complete(0);
    assert.equal(await old, false);
    assert.equal(states.length, published);
    assert.deepEqual(loader.counts, { total: 1, saved: 1, notSaved: 0 });
    assert.equal(loader.matches({ keyword: "new" }), true);
  }
});

test("a forced mutation refresh supersedes older reads even when their filter scope is identical", async () => {
  const { loader, calls, states, complete } = pendingLoader();
  const beforeMutation = loader.refresh({ language: "en" });
  await Promise.resolve();
  const afterMutation = loader.refresh({ language: "en" }, { force: true });
  await Promise.resolve();
  assert.equal(calls.length, 4);
  complete(2, response(0, 1), response(1, 0));
  assert.equal(await afterMutation, true);
  const published = states.length;
  complete(0, response(100, 100), response(200, 200));
  assert.equal(await beforeMutation, false);
  assert.equal(states.length, published);
  assert.deepEqual(loader.counts, { total: 2, saved: 1, notSaved: 1 });
});

test("invalidation drops pending results and permits the identical scope to load again", async () => {
  const { loader, complete, calls } = pendingLoader();
  const old = loader.refresh({});
  await Promise.resolve();
  loader.invalidate();
  assert.equal(loader.state, "idle");
  assert.equal(loader.counts, null);
  assert.equal(loader.matches({}), false);
  complete(0);
  assert.equal(await old, false);
  assert.equal(loader.state, "idle");
  const next = loader.refresh({});
  await Promise.resolve();
  assert.equal(calls.length, 4);
  complete(2);
  assert.equal(await next, true);
});

test("constructor stays silent and invalidation before a queued refresh starts prevents API reads", async () => {
  const { loader, calls, states } = pendingLoader();
  assert.equal(states.length, 0, "initialization may safely capture the loader in onChange");
  const reading = loader.refresh({});
  loader.invalidate();
  assert.equal(await reading, false);
  assert.equal(calls.length, 0);
  assert.equal(loader.state, "idle");
  assert.equal(loader.counts, null);
  let allowed = true;
  const paused = pendingLoader({ canCommit: () => allowed });
  const pending = paused.loader.refresh({});
  allowed = false;
  assert.equal(await pending, false);
  assert.equal(paused.calls.length, 0, "an account pause also cancels reads queued before it");
});

test("a synchronously throwing request remains retryable under the same scope", async () => {
  let fail = true, requests = 0;
  const loader = new SavedCountLoader({ request: () => {
    requests++;
    if (fail) throw new Error("synchronous failure");
    return response(1, 0);
  } });
  assert.equal(await loader.refresh({}), false);
  assert.equal(loader.state, "error");
  assert.equal(loader.pending, null);
  fail = false;
  assert.equal(await loader.refresh({}), true);
  assert.equal(requests, 3);
  assert.deepEqual(loader.counts, { total: 2, saved: 1, notSaved: 1 });
});

test("failed or malformed aggregates hide counts and retry without requiring a filter change", async () => {
  for (const invalid of [null, response(-1, 2), { total: 4, once: 1, repeated: 1 },
    { total: "2", once: 1, repeated: 1 }, { total: 2, once: NaN, repeated: 1 },
    { total: Number.MAX_SAFE_INTEGER + 1, once: Number.MAX_SAFE_INTEGER, repeated: 1 }, "reject"]) {
    let fail = true;
    const calls = [];
    const loader = new SavedCountLoader({ request: async (scope) => {
      calls.push(scope);
      if (fail && scope.favorite) {
        if (invalid === "reject") throw new Error("unavailable");
        return invalid;
      }
      return response(1, 1);
    } });
    assert.equal(await loader.refresh({}), false);
    assert.equal(loader.state, "error");
    assert.equal(loader.counts, null);
    fail = false;
    assert.equal(await loader.refresh({}), true);
    assert.equal(calls.length, 4);
    assert.deepEqual(loader.counts, { total: 4, saved: 2, notSaved: 2 });
  }
  const overflow = new SavedCountLoader({ request: async () => response(Number.MAX_SAFE_INTEGER, 0) });
  assert.equal(await overflow.refresh({}), false);
  assert.equal(overflow.counts, null);
});

test("pause, account changes and rejected current filter scopes discard pending and visible counts", async () => {
  let allowed = true, source = 1, currentKeyword = "word";
  const { loader, calls, complete } = pendingLoader({ getSource: () => source,
    canCommit: (scope) => allowed && scope.keyword === currentKeyword });
  const oldAccount = loader.refresh({ keyword: "word" });
  await Promise.resolve();
  source = 2;
  assert.equal(loader.matches({ keyword: "word" }), false);
  complete(0);
  assert.equal(await oldAccount, false);
  assert.equal(loader.state, "idle");
  assert.equal(loader.counts, null);
  const paused = loader.refresh({ keyword: "word" });
  await Promise.resolve();
  allowed = false;
  complete(2);
  assert.equal(await paused, false);
  assert.equal(loader.counts, null);
  allowed = true;
  const ready = loader.refresh({ keyword: "word" });
  await Promise.resolve();
  complete(4);
  assert.equal(await ready, true);
  allowed = false;
  assert.equal(await loader.refresh({ keyword: "word" }), false);
  assert.equal(calls.length, 6, "a paused refresh makes no API calls");
  assert.equal(loader.state, "idle");
  assert.equal(loader.counts, null, "already visible counts are also hidden during a pause");
  allowed = true;
  const changed = loader.refresh({ keyword: "word" });
  await Promise.resolve();
  currentKeyword = "new word";
  complete(6);
  assert.equal(await changed, false);
  assert.equal(loader.state, "idle");
  assert.equal(loader.counts, null);
});

import assert from "node:assert/strict";
import test from "node:test";
import { EntryViews } from "../web/entry-views.js";

function deferred() {
  let resolve, reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}
const tick = async () => { for (let index = 0; index < 5; index++) await Promise.resolve(); };
const recorded = (id) => ({ status: "recorded", record_id: id, viewed: true });

test("forget prevents a queued view request and leaves other entries recordable", async () => {
  const calls = [], errors = [];
  const views = new EntryViews({ canUse: () => true, request: async (id) => { calls.push(id); return recorded(id); }, onError: (error) => errors.push(error) });
  const deleted = views.record(1);
  views.forget(1);
  assert.equal(await deleted, false);
  assert.equal(await views.record(1), false);
  assert.equal(await views.record(2), true);
  views.forget(1);
  assert.equal(await views.record(2), false, "a different entry retains normal deduplication");
  assert.deepEqual(calls, [2]);
  assert.deepEqual(errors, []);
  assert.deepEqual([...views.recorded], [2]);
});

test("late view success or failure for a deleted entry stays silent and cannot restore its viewed state", async () => {
  for (const outcome of ["success", "error"]) {
    const response = deferred(), errors = [], calls = [];
    const views = new EntryViews({ canUse: () => true, request: (id) => { calls.push(id); return response.promise; }, onError: (error) => errors.push(error) });
    const pending = views.record(7); await tick();
    assert.deepEqual(calls, [7]);
    views.forget(7);
    if (outcome === "success") response.resolve(recorded(7));
    else response.reject(new Error("notFound"));
    assert.equal(await pending, false);
    assert.equal(views.recorded.has(7), false);
    assert.equal(await views.record(7), false);
    assert.deepEqual(errors, []);
    assert.equal(views.pending.has(7), false);
  }
});

test("forgetting one entry preserves another in-flight view and its acknowledgement", async () => {
  const response = deferred(), calls = [];
  const views = new EntryViews({ canUse: () => true, request: (id) => { calls.push(id); return response.promise; }, onError(error) { throw error; } });
  const pending = views.record(8); await tick();
  views.forget(7);
  assert.equal(views.record(8), pending);
  response.resolve(recorded(8));
  assert.equal(await pending, true);
  assert.deepEqual(calls, [8]);
  assert.equal(views.recorded.has(8), true);
});

test("account invalidation clears forgotten IDs without allowing an old acknowledgement to own a new request", async () => {
  const old = deferred(), current = deferred(), calls = [], errors = [];
  const views = new EntryViews({ canUse: () => true, request: (id) => { calls.push(id); return calls.length === 1 ? old.promise : current.promise; }, onError: (error) => errors.push(error) });
  const stale = views.record(7); await tick();
  views.forget(7);
  views.invalidate();
  const next = views.record(7); await tick();
  old.reject(new Error("old-account failure"));
  assert.equal(await stale, false);
  assert.equal(views.pending.get(7), next, "an old finally cannot clear the new account's request");
  current.resolve(recorded(7));
  assert.equal(await next, true);
  assert.deepEqual(calls, [7, 7]);
  assert.deepEqual(errors, []);
  assert.equal(views.recorded.has(7), true);
});

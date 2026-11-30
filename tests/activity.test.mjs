import test from "node:test";
import assert from "node:assert/strict";
import { ActivityController, isStudyClick, activityEventId } from "../web/activity.js";

const instant = Date.parse("2026-11-24T20:00:00.000Z");
const tick = () => new Promise((resolve) => setImmediate(resolve));
function deferred() { let resolve, reject; const promise = new Promise((yes, no) => { resolve = yes; reject = no; }); return { promise, resolve, reject }; }
function heatmap(timezone = "America/Toronto") {
  return { timezone, start_date: "2026-05-27", end_date: "2026-11-24", weights: { learning: 0.7, interaction: 0.3 },
    targets: { learning: 5, interaction: 10 }, days: Array.from({ length: 182 }, (_, offset) => ({
      date: new Date(Date.parse("2026-05-27T00:00:00Z") + offset * 86400000).toISOString().slice(0, 10),
      learning_count: 0, interaction_count: 0, score: 0, level: 0,
    })) };
}
function annualActivity(year, timezone = "America/Toronto", today = "2026-11-24") {
  const start = Date.UTC(year, 0, 1), end = Date.UTC(year, 11, 31);
  return { timezone, year, today, available_years: [Number(today.slice(0, 4)), 2024],
    start_date: `${year}-01-01`, end_date: `${year}-12-31`,
    days: Array.from({ length: (end - start) / 86400000 + 1 }, (_, offset) => ({
      date: new Date(start + offset * 86400000).toISOString().slice(0, 10), learning_count: 0, interaction_count: 0, score: 0, level: 0,
    })) };
}
function fixture(options = {}) {
  const requests = [], data = [], errors = [], loading = [], timers = new Map();
  let time = instant, counter = 0, timerId = 0, clears = 0;
  const controller = new ActivityController({
    request: async (action, args) => { requests.push({ action, args }); return action === "activity/read" ? heatmap(args.timezone) : { status: "accepted" }; },
    timezone: () => "America/Toronto", now: () => time,
    uuid: () => `00000000-0000-4000-8000-${String(++counter).padStart(12, "0")}`,
    onData: (value) => data.push(value), onError: (error) => errors.push(error.message),
    onLoading: (value) => loading.push(value), onClear: () => { ++clears; },
    schedule: (callback, delay) => { const id = ++timerId; timers.set(id, { callback, delay }); return id; },
    cancel: (id) => timers.delete(id), ...options,
  });
  return { controller, requests, data, errors, loading, timers, clears: () => clears,
    advance: (elapsed) => { time += elapsed; },
    async fire() { const [id, timer] = timers.entries().next().value; timers.delete(id); timer.callback(); await tick(); },
  };
}

test("activity event UUIDs use secure random bytes when randomUUID is unavailable in a host frame", () => {
  const id = activityEventId({ getRandomValues: (bytes) => bytes.fill(255) });
  assert.equal(id, "ffffffff-ffff-4fff-bfff-ffffffffffff");
});

test("profile prefetch is single-flight and its cached statistics render synchronously on the first open", async () => {
  const pending = deferred(), requests = [];
  const snapshot = { ...heatmap(), summary: { total_records: 14, current_streak: 3, active_learning_days: 9, completed_quizzes: 2 } };
  const f = fixture({ request: (action, args) => { requests.push({ action, args }); return pending.promise; } });
  const warming = f.controller.prefetch();
  assert.equal(f.controller.prefetch(), warming);
  await tick();
  assert.deepEqual(requests, [{ action: "activity/read", args: { timezone: "America/Toronto", year: 2026 } }]);
  assert.deepEqual(f.loading, []);
  assert.deepEqual(f.data, []);
  pending.resolve(snapshot);
  assert.equal(await warming, true);
  assert.equal(f.data[0], snapshot, "completed background preparation can build the hidden Profile before the click");
  const opening = f.controller.open();
  assert.equal(f.data[0], snapshot, "the real cached summary and calendar are delivered before awaiting any new work");
  assert.deepEqual(f.loading, []);
  assert.equal(await opening, true);
  assert.equal(requests.length, 1);
  assert.equal(f.timers.size, 0, "preloading never schedules an interaction event");
});

test("opening during an unfinished prefetch joins it without issuing a duplicate read", async () => {
  const pending = deferred();
  let requests = 0;
  const f = fixture({ request: () => { requests++; return pending.promise; } });
  const warming = f.controller.prefetch();
  await tick();
  assert.equal(f.controller.open(), warming);
  assert.equal(f.controller.open(), warming);
  assert.equal(requests, 1);
  assert.deepEqual(f.loading, [true], "only a genuinely uncached open reports loading");
  pending.resolve(heatmap());
  await warming;
  assert.equal(f.data.length, 1);
  assert.deepEqual(f.loading, [true, false]);
});

test("background prefetch never flushes genuine queued interactions and opening still reads after delivery", async () => {
  const actions = [];
  let delivered = 0;
  const f = fixture({ request: async (action, args) => {
    actions.push(action);
    if (action === "activity/events") { delivered += args.events.length; return { status: "accepted" }; }
    const data = heatmap(); data.days.at(-1).interaction_count = delivered; return data;
  } });
  f.controller.record("button");
  f.controller.record("pronunciation");
  await f.controller.prefetch();
  assert.deepEqual(actions, ["activity/read"]);
  assert.equal(f.controller.queue.length, 2);
  assert.equal(f.timers.size, 1, "preparation does not deliver or erase an existing interaction batch");
  const opening = f.controller.open();
  assert.equal(f.data[0].days.at(-1).interaction_count, 0, "the last actual server snapshot displays immediately");
  await opening;
  assert.deepEqual(actions, ["activity/read", "activity/events", "activity/read"]);
  assert.equal(f.data.at(-1).days.at(-1).interaction_count, 2);
  assert.equal(f.controller.queue.length, 0);
  assert.deepEqual(f.loading, [false], "existing real data never becomes a busy placeholder");
});

test("an in-flight prefetch cannot bypass a newly queued interaction on open or overwrite the post-delivery result", async () => {
  const old = deferred(), actions = [];
  let reads = 0;
  const f = fixture({ request: (action) => {
    actions.push(action);
    return action === "activity/read" && ++reads === 1 ? old.promise : Promise.resolve(action === "activity/read"
      ? { ...heatmap(), marker: "after delivery" } : { status: "accepted" });
  } });
  const warming = f.controller.prefetch();
  await tick();
  f.controller.record("button");
  const opening = f.controller.open();
  assert.notEqual(opening, warming);
  assert.equal(f.controller.open(), opening, "duplicate foreground opens still share the same required delivery/read");
  await opening;
  old.resolve({ ...heatmap(), marker: "before delivery" });
  await warming;
  assert.deepEqual(actions, ["activity/read", "activity/events", "activity/read"]);
  assert.equal(f.controller.cache.marker, "after delivery");
  assert.deepEqual(f.data.map((value) => value.marker), ["after delivery"]);
});

test("background refresh preserves a valid snapshot and silent failure never clears or marks it busy", async () => {
  let attempts = 0;
  const f = fixture({ request: async () => { if (++attempts === 2) throw new Error("private network detail"); return heatmap(); } });
  await f.controller.prefetch();
  await f.controller.open();
  const previous = f.controller.cache;
  f.advance(60000);
  assert.equal(await f.controller.prefetch(), false);
  assert.equal(f.controller.cache, previous);
  assert.deepEqual(f.loading, [false]);
  assert.deepEqual(f.errors, []);
  assert.equal(f.clears(), 0);
  f.controller.close();
  assert.equal(await f.controller.prefetch(), true, "a later background attempt can retry the failed warm-up");
});

test("prefetch cache and pending results remain bound to account source, timezone, selected year and local day", async () => {
  let source = 1;
  const old = deferred(), requests = [];
  const f = fixture({ getSource: () => source, request: async (_action, args) => {
    requests.push({ source, ...args });
    return source === 1 ? old.promise : annualActivity(args.year, args.timezone);
  } });
  const warming = f.controller.prefetch();
  await tick();
  source = 2;
  await f.controller.prefetch();
  old.resolve(annualActivity(2026));
  assert.equal(await warming, false);
  assert.equal(f.controller.cachedSource, 2);
  assert.equal(f.data.length, 1, "only the current account may prepare hidden Profile content");
  f.controller.open();
  assert.equal(f.data.length, 2);
  assert.deepEqual(requests.map((value) => value.source), [1, 2]);

  const midnight = fixture({ cacheLifetime: 2 * 86400000 });
  await midnight.controller.prefetch();
  midnight.advance(86400000);
  await midnight.controller.prefetch();
  assert.equal(midnight.requests.length, 2, "a new local day refreshes the lifetime streak even inside the cache lifetime");

  const historical = fixture({ request: async (_action, args) => annualActivity(args.year, args.timezone) });
  await historical.controller.prefetch();
  await historical.controller.selectYear(2024);
  const selected = historical.controller.cache;
  await historical.controller.prefetch();
  assert.equal(historical.controller.cache, selected);
  assert.equal(historical.controller.cachedYear, 2024);
});

test("an interaction committed during background reading leaves that snapshot stale for the next warm-up", async () => {
  const pending = deferred();
  let reads = 0;
  const f = fixture({ request: async (action) => action === "activity/read"
    ? ++reads === 1 ? pending.promise : heatmap() : { status: "accepted" } });
  const warming = f.controller.prefetch();
  await tick();
  f.controller.record("button");
  await f.controller.flush();
  pending.resolve(heatmap());
  await warming;
  assert.equal(f.controller.cachedAt, -Infinity);
  await f.controller.prefetch();
  assert.equal(reads, 2, "an older GET finishing late cannot make pre-write statistics look fresh");
});

test("a confirmed Quiz answer expires and preloads statistics immediately while retaining the cached Profile", async () => {
  const updated = deferred(), actions = [];
  let reads = 0;
  const old = { ...heatmap(), summary: { total_records: 3, current_streak: 2, active_learning_days: 4, completed_quizzes: 0 } };
  const fresh = { ...heatmap(), summary: { ...old.summary, completed_quizzes: 1 } };
  const f = fixture({ request: (action) => { actions.push(action); return ++reads === 1 ? Promise.resolve(old) : updated.promise; } });
  await f.controller.prefetch();
  assert.equal(f.controller.observeResult("changes/read", { content: 10 }), false);
  assert.equal(f.controller.observeResult("quiz/start", { newly_accepted: true }), false);
  assert.equal(f.controller.observeResult("quiz/answer", { newly_accepted: false }), false);
  assert.equal(reads, 1);
  assert.equal(f.controller.observeResult("quiz/answer", { newly_accepted: true }), true);
  assert.equal(f.controller.cache, old);
  assert.equal(f.controller.cachedAt, -Infinity);
  const opening = f.controller.open();
  assert.equal(f.data.at(-1), old, "a pending statistics refresh never blanks the existing profile");
  updated.resolve(fresh);
  await opening;
  assert.equal(f.controller.cache.summary.completed_quizzes, 1);
  assert.equal(f.data.at(-1), fresh);
  assert.deepEqual(actions, ["activity/read", "activity/read"], "Quiz changes trigger only statistics reads, never synthetic activity events");
  assert.equal(f.loading.includes(true), false);
  assert.equal(f.clears(), 0);
});

test("only real deletion and a changed content version refresh prepared statistics, without rereading on ordinary UI results", async () => {
  let reads = 0;
  const f = fixture({ request: async () => { reads++; return heatmap(); } });
  await f.controller.prefetch();
  assert.equal(f.controller.observeResult("changes/read", { content: "version-one" }), false);
  for (const action of ["points/query", "points/update", "points/view", "settings/update", "quiz/next"])
    assert.equal(f.controller.observeResult(action, { status: "updated" }), false);
  assert.equal(f.controller.observeResult("points/delete", { status: "not_found" }), false);
  assert.equal(f.controller.observeResult("changes/read", { content: "version-one" }), false);
  assert.equal(reads, 1);
  assert.equal(f.controller.observeResult("points/delete", { status: "deleted" }), true);
  await f.controller.pendingRead;
  assert.equal(reads, 2);
  assert.equal(f.controller.observeResult("changes/read", { content: "version-two" }), true);
  const reading = f.controller.pendingRead;
  assert.equal(f.controller.observeResult("changes/read", { content: "version-two" }), false);
  assert.equal(f.controller.prefetch(), reading);
  await reading;
  assert.equal(reads, 3);
  f.controller.invalidate();
  assert.equal(f.controller.observeResult("changes/read", { content: "another-account-version" }), false,
    "the first version in a new account is a baseline rather than an old-account mutation");
});

test("confirmed changes supersede an older pending warm-up so late snapshots cannot restore pre-completion counts", async () => {
  const old = deferred(), current = deferred();
  let reads = 0;
  const f = fixture({ request: () => ++reads === 1 ? old.promise : current.promise });
  const warming = f.controller.prefetch();
  await tick();
  f.controller.observeResult("quiz/answer", { newly_accepted: true });
  const newer = f.controller.pendingRead;
  assert.notEqual(newer, warming);
  current.resolve({ ...heatmap(), marker: "after completion" });
  await newer;
  old.resolve({ ...heatmap(), marker: "before completion" });
  assert.equal(await warming, false);
  assert.equal(f.controller.cache.marker, "after completion");
  assert.deepEqual(f.data.map((value) => value.marker), ["after completion"]);
});

test("interactions batch after ten seconds, contain only allowed fields and never trigger per-click requests", async () => {
  const f = fixture();
  assert.deepEqual(f.requests, []);
  for (let index = 0; index < 21; ++index) assert.equal(f.controller.record(index === 0 ? "pronunciation" : "button"), true);
  assert.equal(f.controller.record("auth"), false);
  assert.equal(f.timers.size, 1);
  assert.equal([...f.timers.values()][0].delay, 10000);
  assert.deepEqual(f.requests, []);
  await f.fire();
  assert.equal(f.requests.length, 1);
  assert.equal(f.requests[0].action, "activity/events");
  assert.equal(f.requests[0].args.events.length, 20);
  assert.deepEqual(f.requests[0].args.events[0], {
    event_id: "00000000-0000-4000-8000-000000000001", kind: "pronunciation", occurred_at: "2026-11-24T20:00:00.000Z",
  });
  for (const event of f.requests[0].args.events) assert.deepEqual(Object.keys(event).sort(), ["event_id", "kind", "occurred_at"]);
  assert.equal(f.timers.size, 1);
  await f.fire();
  assert.equal(f.requests[1].args.events.length, 1);
  assert.equal(f.timers.size, 0);
  assert.equal(new Set(f.requests.flatMap((request) => request.args.events.map((event) => event.event_id))).size, 21);
});

test("opening immediately after a click or pronunciation submits the queued batch before reading", async () => {
  const actions = [];
  let interactions = 0;
  const f = fixture({ request: async (action, args) => {
    actions.push(action);
    if (action === "activity/events") { interactions += args.events.length; return { status: "accepted" }; }
    const data = heatmap();
    data.days.at(-1).interaction_count = interactions;
    return data;
  } });
  f.controller.record("button");
  f.controller.record("pronunciation");
  assert.deepEqual(actions, []);
  assert.equal(await f.controller.open(), true);
  assert.deepEqual(actions, ["activity/events", "activity/read"]);
  assert.equal(f.data[0].days.at(-1).interaction_count, 2, "displayed counts come from the server after delivery");
  assert.equal(f.controller.queue.length, 0);
  assert.equal(f.timers.size, 0);
});

test("opening during a background write waits for it and one newly queued batch before GET", async () => {
  const first = deferred(), second = deferred();
  const actions = [];
  let writes = 0;
  const f = fixture({ request: (action) => {
    actions.push(action);
    return action === "activity/events" ? (++writes === 1 ? first.promise : second.promise) : Promise.resolve(heatmap());
  } });
  f.controller.record("button");
  const sending = f.controller.flush();
  f.controller.record("pronunciation");
  const reading = f.controller.open();
  await tick();
  assert.deepEqual(actions, ["activity/events"]);
  first.resolve({ status: "accepted" });
  await tick();
  assert.deepEqual(actions, ["activity/events", "activity/events"]);
  second.resolve({ status: "accepted" });
  await Promise.all([sending, reading]);
  assert.deepEqual(actions, ["activity/events", "activity/events", "activity/read"]);
  assert.equal(f.controller.queue.length, 0);
  assert.equal(f.timers.size, 0);
});

test("account invalidation while waiting for delivery cannot flush old queued events or read/render", async () => {
  const pending = deferred();
  const actions = [];
  const f = fixture({ request: (action) => { actions.push(action); return pending.promise; } });
  f.controller.record("button");
  const sending = f.controller.flush();
  f.controller.record("pronunciation");
  const reading = f.controller.open();
  await tick();
  f.controller.invalidate();
  assert.equal(await reading, false, "invalidation releases the read without waiting for a stalled write");
  pending.resolve({ status: "accepted" });
  await sending;
  assert.deepEqual(actions, ["activity/events"]);
  assert.deepEqual(f.data, []);
  assert.deepEqual(f.errors, []);
  assert.equal(f.controller.queue.length, 0);
  assert.equal(f.timers.size, 0);
});

test("a stalled explicit delivery wait is bounded and retains the last real heatmap without retries", async () => {
  const pending = deferred();
  const actions = [];
  const f = fixture({ writeWaitMs: 5, request: (action) => {
    actions.push(action);
    return action === "activity/events" ? pending.promise : Promise.resolve(heatmap());
  } });
  await f.controller.open();
  const previous = f.controller.cache;
  f.controller.close();
  f.controller.record("button");
  assert.equal(await f.controller.open(), false);
  assert.equal(f.controller.cache, previous);
  assert.deepEqual(actions, ["activity/read", "activity/events"]);
  assert.deepEqual(f.errors, ["activityUnavailable"]);
  pending.resolve({ status: "accepted" });
  await tick();
  assert.deepEqual(actions, ["activity/read", "activity/events"]);
  assert.equal(f.data.length, 2, "the previous real snapshot renders immediately before waiting for new event delivery");
  assert.equal(f.controller.cache, previous);
  assert.equal(f.timers.size, 0);
});

test("failed event delivery is silent and never replayed or scheduled under another account", async () => {
  let calls = 0;
  const f = fixture({ request: async () => { ++calls; throw new Error("private token error"); } });
  f.controller.record("button");
  await f.fire();
  assert.equal(calls, 1);
  assert.deepEqual(f.errors, []);
  assert.equal(f.controller.queue.length, 0);
  assert.equal(f.timers.size, 0);
  f.controller.invalidate();
  assert.equal(await f.controller.flush(), false);
  assert.equal(calls, 1);
});

test("queue limits and event expiry keep background work bounded", async () => {
  const f = fixture();
  for (let index = 0; index < 100; ++index) assert.equal(f.controller.record("button"), true);
  assert.equal(f.controller.record("button"), false);
  f.advance(4 * 60 * 1000 + 1);
  await f.fire();
  assert.deepEqual(f.requests, []);
  assert.equal(f.controller.queue.length, 0);
  assert.equal(f.timers.size, 0);
});

test("account or page invalidation drops queued work and ignores late event completion", async () => {
  const old = deferred();
  const f = fixture({ request: () => old.promise });
  f.controller.record("button");
  const sending = f.controller.flush();
  f.controller.record("pronunciation");
  f.controller.invalidate();
  assert.equal(f.controller.queue.length, 0);
  assert.equal(f.timers.size, 0);
  old.resolve({ status: "accepted" });
  assert.equal(await sending, false);
  assert.equal(f.timers.size, 0);
  assert.equal(f.controller.cache, null);
  assert.equal(f.clears(), 1);
});

test("activity open is single-flight and cached relabel never fetches or makes a valid snapshot busy", async () => {
  const f = fixture({ cacheLifetime: 60000 });
  const first = f.controller.open();
  assert.equal(f.controller.open(), first);
  await first;
  assert.deepEqual(f.requests, [{ action: "activity/read", args: { timezone: "America/Toronto", year: 2026 } }]);
  f.controller.relabel();
  assert.equal(f.data.length, 2);
  assert.equal(f.requests.length, 1);
  f.controller.close();
  await f.controller.open();
  assert.equal(f.requests.length, 1);
  await f.controller.refresh();
  assert.equal(f.requests.length, 2, "explicit refresh reads again without creating interaction events");
  assert.equal(f.timers.size, 0);
  assert.deepEqual(f.loading, [true, false, false, false]);
});

test("a stale profile cache renders immediately while a shared refresh preserves the last real view", async () => {
  const f = fixture();
  await f.controller.open();
  assert.equal(f.requests.length, 1);
  const previous = f.controller.cache;
  f.controller.close();
  f.advance(60000);
  const reopening = f.controller.open();
  assert.equal(f.controller.cache, previous);
  assert.equal(f.clears(), 0);
  assert.equal(f.controller.open(), reopening, "an in-flight reopen is shared");
  assert.equal(f.data.at(-1), previous);
  assert.equal(f.loading.filter(Boolean).length, 1, "a cached foreground open never re-enters the loading state");
  await reopening;
  assert.equal(f.requests.length, 2);
  assert.equal(f.timers.size, 0);
  f.controller.relabel();
  assert.equal(f.requests.length, 2);
});

test("closing a profile suppresses late rendering while preserving a same-account cache", async () => {
  const pending = deferred();
  const f = fixture({ request: () => pending.promise });
  const reading = f.controller.open();
  await tick();
  f.controller.close();
  pending.resolve(heatmap());
  await reading;
  assert.equal(f.data.length, 0);
  assert.ok(f.controller.cache);
  await f.controller.open();
  assert.equal(f.data.length, 1);
});

test("account invalidation suppresses stale activity data and errors before and after request start", async () => {
  const pending = deferred();
  const f = fixture({ request: () => pending.promise });
  const reading = f.controller.open();
  await tick();
  f.controller.invalidate();
  pending.resolve(heatmap());
  await reading;
  assert.equal(f.controller.cache, null);
  assert.deepEqual(f.data, []);
  assert.deepEqual(f.errors, []);
  const neverSent = fixture();
  const opening = neverSent.controller.open();
  neverSent.controller.invalidate();
  await opening;
  assert.deepEqual(neverSent.requests, []);
});

test("an older refresh cannot overwrite the newer heatmap or show a stale failure", async () => {
  const first = deferred(), second = deferred();
  let calls = 0;
  const f = fixture({ request: () => ++calls === 1 ? first.promise : second.promise });
  const old = f.controller.open();
  await tick();
  const latest = f.controller.refresh();
  second.resolve({ ...heatmap(), totals: { learning_count: 5 } });
  await latest;
  first.reject(new Error("private previous account detail"));
  await old;
  assert.equal(f.data.length, 1);
  assert.deepEqual(f.data[0].totals, { learning_count: 5 });
  assert.deepEqual(f.errors, []);
});

test("a malformed or failed activity read is localized and retryable without interaction writes", async () => {
  let calls = 0;
  const f = fixture({ request: () => {
    if (++calls === 1) throw new Error("private transport data");
    return Promise.resolve(heatmap());
  } });
  await f.controller.open();
  assert.deepEqual(f.errors, ["activityUnavailable"]);
  assert.equal(f.controller.pendingRead, null);
  await f.controller.refresh();
  assert.equal(f.data.length, 1);
  assert.equal(f.timers.size, 0);
});

test("incomplete activity results never become a cached successful heatmap", async () => {
  const f = fixture({ request: async () => ({ timezone: "America/Toronto", days: [] }) });
  assert.equal(await f.controller.open(), false);
  assert.equal(f.controller.cache, null);
  assert.deepEqual(f.errors, ["activityUnavailable"]);
  assert.deepEqual(f.data, []);
});

test("blocked accounts do not read or collect events", async () => {
  const f = fixture({ canUse: () => false });
  assert.equal(f.controller.record("button"), false);
  assert.equal(await f.controller.open(), false);
  assert.equal(await f.controller.refresh(), false);
  assert.equal(await f.controller.prefetch(), false);
  assert.equal(await f.controller.flush(), false);
  assert.deepEqual(f.requests, []);
});

test("only genuine marked study controls count; speaker, profile/auth, disabled, inert and programmatic clicks do not", () => {
  function event({ marked = true, speaker = false, disabled = false, inert = false, trusted = true, control = true } = {}) {
    const button = { disabled, closest(selector) {
      return selector === "[inert]" ? inert && {} : selector === "[data-study-activity]" ? marked && {} : null;
    } };
    return { isTrusted: trusted, target: { closest(selector) {
      return selector === "[data-activity-ignore], .entry-listen" ? speaker && {} : control ? button : null;
    } } };
  }
  assert.equal(isStudyClick(event()), true);
  for (const options of [{ marked: false }, { speaker: true }, { disabled: true }, { inert: true }, { trusted: false }, { control: false }])
    assert.equal(isStudyClick(event(options)), false);
  assert.equal(isStudyClick({ isTrusted: true, target: {} }), false);
});

test("year selection reads full leap years, clears stale day data and rejects an older response", async () => {
  const old = deferred(), latest = deferred();
  const requests = [], cleared = [];
  const f = fixture({ onClear: (options) => cleared.push(options), request: (action, args) => {
    requests.push(args.year);
    return args.year === 2025 ? old.promise : args.year === 2024 ? latest.promise : Promise.resolve(annualActivity(2026));
  } });
  await f.controller.open();
  const first = f.controller.selectYear(2025);
  assert.equal(f.controller.cache, null);
  await tick();
  const second = f.controller.selectYear(2024);
  latest.resolve(annualActivity(2024));
  await second;
  old.resolve(annualActivity(2025));
  await first;
  assert.deepEqual(requests, [2026, 2025, 2024]);
  assert.equal(f.controller.cache.year, 2024);
  assert.equal(f.controller.cache.days.length, 366);
  assert.deepEqual(cleared, [{ preserveYears: true, year: 2025 }, { preserveYears: true, year: 2024 }]);
  assert.deepEqual(f.data.map((data) => data.year), [2026, 2024]);
});

test("account invalidation resets selected year and suppresses late previous-account history", async () => {
  const pending = deferred();
  const requests = [];
  const f = fixture({ request: (action, args) => { requests.push(args.year);
    return args.year === 2024 ? pending.promise : Promise.resolve(annualActivity(2026));
  } });
  await f.controller.open();
  const old = f.controller.selectYear(2024);
  await tick();
  f.controller.invalidate();
  assert.equal(f.controller.selectedYear, null);
  await f.controller.open();
  pending.resolve(annualActivity(2024));
  await old;
  assert.deepEqual(requests, [2026, 2024, 2026]);
  assert.equal(f.controller.cache.year, 2026);
  assert.deepEqual(f.data.map((data) => data.year), [2026, 2026]);
});

test("legacy182 responses remain partial current-year data and never impersonate a selected historical year", async () => {
  const f = fixture();
  assert.equal(await f.controller.open(), true);
  assert.equal(f.controller.cache.year, undefined);
  assert.equal(await f.controller.selectYear(2024), false);
  assert.equal(f.controller.cache, null);
  assert.equal(f.data.length, 1);
  assert.deepEqual(f.errors, ["activityYearUnavailable"]);
});

test("a timezone change cannot retain a selection that became a future year", async () => {
  let timezone = "Pacific/Auckland";
  const years = [];
  const f = fixture({ now: () => Date.parse("2026-12-31T12:00:00Z"), timezone: () => timezone,
    request: async (_action, args) => { years.push(args.year);
      return annualActivity(args.year, timezone, timezone === "Pacific/Auckland" ? "2027-01-01" : "2026-12-31");
    } });
  await f.controller.open(); f.controller.close();
  timezone = "America/Toronto";
  await f.controller.open();
  assert.deepEqual(years, [2027, 2026]);
  assert.equal(f.controller.selectedYear, 2026);
});

test("reopening in a new timezone replaces an in-flight year scope and discards the old result", async () => {
  let timezone = "Pacific/Auckland";
  const pending = deferred(), requests = [];
  const f = fixture({ now: () => Date.parse("2026-12-31T12:00:00Z"), timezone: () => timezone,
    request: (_action, args) => {
      requests.push(args);
      return args.timezone === "Pacific/Auckland" ? pending.promise :
        Promise.resolve(annualActivity(args.year, args.timezone, "2026-12-31"));
    } });
  const old = f.controller.open();
  await tick();
  f.controller.close();
  timezone = "America/Toronto";
  const current = f.controller.open();
  assert.notEqual(current, old);
  assert.equal(f.controller.open(), current, "the new matching scope still shares its in-flight request");
  await current;
  pending.resolve(annualActivity(2027, "Pacific/Auckland", "2027-01-01"));
  await old;
  assert.deepEqual(requests, [{ timezone: "Pacific/Auckland", year: 2027 }, { timezone: "America/Toronto", year: 2026 }]);
  assert.deepEqual(f.data.map((data) => [data.timezone, data.year]), [["America/Toronto", 2026]]);
  assert.equal(f.controller.selectedYear, 2026);
  assert.equal(f.controller.cache.year, 2026);
});

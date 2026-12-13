import assert from "node:assert/strict";
import test from "node:test";
import { WordImageView, WordImageRetry, wordImageRetryDelay, wordImageSource, createWordImageView, WORD_IMAGES_RELEASE_ENABLED, wordImagesAvailable, wordImageFormat } from "../web/word-images.js";
import { createCloudTransport } from "../web/cloud-transport.js";

class Node {
  constructor(tag = "div") { this.tag = tag; this.children = []; this.hidden = false; this.textContent = ""; this.dataset = {}; }
  replaceChildren(...children) { this.children = children; }
  append(...children) { this.children.push(...children); }
  removeAttribute(key) { delete this[key]; }
}

const data = "data:image/png;base64,aGVsbG8=";
const ready = (patch = {}) => ({ status: "ready", data_url: data,
  url: "https://upload.wikimedia.org/wikipedia/commons/thumb/a/ab/Cat.jpg/480px-Cat.jpg",
  source_url: "https://commons.wikimedia.org/wiki/File:Cat.jpg", source_name: "Wikimedia Commons",
  alt: "The word must not be leaked in Quiz", author: "A photographer", license: "CC BY-SA 4.0",
  license_url: "https://creativecommons.org/licenses/by-sa/4.0/", ...patch });
function fixture(quiz = false) {
  globalThis.document = { createElement: tag => new Node(tag) };
  const changes = [], view = createWordImageView({ quiz, releaseEnabled: true, onVisibilityChange: visible => changes.push(visible) });
  return { view, changes };
}

test("word images accept bounded raster data first and only the provider's public raster HTTPS URLs", () => {
  assert.equal(wordImageSource(ready()), data);
  assert.match(wordImageSource(ready({ data_url: undefined })), /^https:\/\/upload.wikimedia.org\//);
  for (const image of [
    ready({ status: "not_needed" }), ready({ data_url: "data:image/svg+xml;base64,aGVsbG8=", url: undefined }),
    ready({ data_url: "data:image/png;base64," + "A".repeat(8 * 1024 * 1024), url: undefined }),
    ...["javascript:alert(1)", "http://upload.wikimedia.org/wikipedia/commons/a/a.jpg", "https://evil.example/a.jpg",
      "https://upload.wikimedia.org.evil.example/wikipedia/commons/a/a.jpg", "https://me@upload.wikimedia.org/wikipedia/commons/a/a.jpg",
      "https://upload.wikimedia.org/wikipedia/commons/a/a.svg", "https://upload.wikimedia.org/wikipedia/commons/a/a.jpg?redirect=1"]
      .map(url => ready({ data_url: undefined, url })),
  ]) assert.equal(wordImageSource(image), null);
});

test("shared rendering reveals only decoded images, renders credits as inert text and preserves a loaded image on refresh", () => {
  const { view, changes } = fixture();
  view.render(ready({ author: "<img src=x onerror=alert(1)>" }));
  assert.equal(view.root.hidden, true);
  assert.equal(view.image.src, data);
  assert.equal(view.image.referrerPolicy, "no-referrer");
  assert.equal(view.image.alt, "Word illustration");
  assert.equal(view.credit.children[0].textContent, "Image source");
  assert.equal(view.credit.children[0].rel, "noopener noreferrer");
  assert.equal(view.credit.children[1].textContent, "<img src=x onerror=alert(1)>");
  const loaded = view.image.onload;
  loaded();
  assert.equal(view.root.hidden, false);
  assert.equal(view.credit.hidden, false);
  assert.equal(view.loaded, true);
  view.render(ready());
  assert.equal(view.image.onload, loaded);
  assert.equal(view.root.hidden, false);
  assert.deepEqual(changes, [true]);
});

test("unavailable, disabled and failed pictures leave no placeholder and stale callbacks cannot restore them", () => {
  const { view, changes } = fixture();
  view.render(ready());
  const oldLoad = view.image.onload;
  view.render({ status: "not_needed" });
  oldLoad();
  assert.equal(view.root.hidden, true);
  assert.equal(view.image.src, undefined);
  view.render(ready());
  const currentLoad = view.image.onload;
  oldLoad();
  assert.equal(view.root.hidden, true);
  currentLoad();
  view.image.onerror();
  currentLoad();
  assert.equal(view.root.hidden, true);
  assert.equal(view.image.src, undefined);
  view.render(ready(), { enabled: false });
  assert.equal(view.image.src, undefined);
  assert.equal(view.credit.children.length, 0);
  assert.deepEqual(changes, [true, false]);
});

test("Quiz uses a generic clue alt and generic source label without exposing the provider's answer text", () => {
  const { view } = fixture(true);
  view.render(ready());
  assert.equal(view.image.alt, "Image clue");
  assert.equal(view.image.title, undefined);
  assert.equal(view.credit.children[0].textContent, "Image source");
  view.render(ready({ source_url: "javascript:alert(1)", author: "", license_url: "https://evil.example/", license: "Public domain" }));
  assert.equal(view.credit.children.length, 1);
  assert.equal(view.credit.children[0].tag, "span");
  assert.equal(view.credit.children[0].textContent, "Public domain");
});

test("image transport authorizes record and Quiz lookups and rejects URL overrides or malformed identifiers", async () => {
  const calls = [], session = { epoch: 1, async getToken() { return "test-token"; }, assertActive() {} };
  const transport = createCloudTransport({ apiBaseUrl: "https://memory.example", session,
    fetchImpl: async (url, options) => { calls.push({ url, options }); return Response.json({ status: "ok", image: { status: "not_needed" } }); } });
  const session_id = "11111111-1111-4111-8111-111111111111", question_id = "22222222-2222-4222-8222-222222222222";
  await transport.request("api", { action: "points/image", arguments: { record_id: 7 } });
  await transport.request("api", { action: "quiz/image", arguments: { session_id, question_id } });
  assert.equal(calls[0].url, "https://memory.example/v1/points/7/image");
  assert.equal(calls[1].url, `https://memory.example/v1/quiz/sessions/${session_id}/questions/${question_id}/image`);
  for (const { options } of calls) {
    assert.equal(options.method, "GET");
    assert.equal(options.headers.Authorization, "Bearer test-token");
    assert.equal(options.credentials, "omit");
    assert.equal(options.cache, "no-store");
  }
  for (const payload of [
    { action: "points/image", arguments: { record_id: 0 } },
    { action: "points/image", arguments: { record_id: 7, url: "https://evil.example/" } },
    { action: "quiz/image", arguments: { session_id, question_id: "../other" } },
    { action: "quiz/image", arguments: { session_id, question_id, record_id: 7 } },
  ]) await assert.rejects(transport.request("api", payload), /invalid/);
  assert.equal(calls.length, 2);
});

function retryFixture(retry) {
  const timers = new Map(), listeners = new Set();
  let sequence = 0, allowed = true, calls = 0;
  const page = { visibilityState: "visible", addEventListener(_, callback) { listeners.add(callback); },
    removeEventListener(_, callback) { listeners.delete(callback); } };
  const scheduler = new WordImageRetry({ releaseEnabled: true, canRun: () => allowed, retry: () => { calls++; return retry?.(scheduler); },
    page, now: () => Date.parse("2026-12-13T17:00:00Z"),
    setTimer: (callback, delay) => { timers.set(++sequence, { callback, delay }); return sequence; },
    clearTimer: timer => timers.delete(timer) });
  return { scheduler, timers, listeners, calls: () => calls,
    allow(value) { allowed = value; },
    visibility(value) { page.visibilityState = value; for (const callback of [...listeners]) callback(); },
    tick() { const [id, timer] = [...timers][0] || []; if (timer) { timers.delete(id); timer.callback(); } },
  };
}

test("failed picture polling is bounded and only transient unavailability schedules a retry", () => {
  const now = Date.parse("2026-12-13T17:00:00Z");
  assert.equal(wordImageRetryDelay({}, now), 60_000);
  assert.equal(wordImageRetryDelay({ retry_after: "bad date" }, now), 60_000);
  assert.equal(wordImageRetryDelay({ retry_after: "2026-12-13T16:00:00Z" }, now), 60_000);
  assert.equal(wordImageRetryDelay({ retry_after: "2026-12-13T17:02:00Z" }, now), 120_000);
  assert.equal(wordImageRetryDelay({ retry_after: "2026-12-14T17:00:00Z" }, now), 300_000);
  const f = retryFixture();
  for (const status of ["ready", "not_needed", "disabled"]) {
    f.scheduler.schedule({ status });
    assert.equal(f.timers.size, 0);
    assert.equal(f.listeners.size, 0);
  }
  f.scheduler.schedule({ status: "unavailable", retry_after: "2026-12-13T17:02:00Z" });
  assert.equal([...f.timers.values()][0].delay, 120_000);
  f.tick();
  assert.equal(f.calls(), 1);
  assert.equal(f.timers.size, 0);
  assert.equal(f.listeners.size, 0);
});

test("hidden pages pause picture polling and visibility resumes without requests while hidden", () => {
  const f = retryFixture(scheduler => scheduler.schedule({ status: "unavailable" }));
  f.scheduler.schedule({ status: "unavailable" });
  const stale = [...f.timers.values()][0].callback;
  f.visibility("hidden");
  assert.equal(f.timers.size, 0);
  stale();
  assert.equal(f.calls(), 0);
  assert.equal(f.timers.size, 0);
  assert.equal(f.listeners.size, 1);
  f.visibility("visible");
  assert.equal(f.timers.size, 1);
  stale();
  assert.equal(f.calls(), 0, "a canceled timer cannot run after visibility returns");
  assert.equal(f.timers.size, 1);
  f.tick();
  assert.equal(f.calls(), 1);
  assert.equal(f.timers.size, 1);
  f.scheduler.clear();
});

test("closing, disabling or clearing a picture cancels both polling and stale callbacks", () => {
  const f = retryFixture();
  f.scheduler.schedule({ status: "unavailable" });
  const old = [...f.timers.values()][0].callback;
  f.scheduler.clear();
  old();
  assert.equal(f.calls(), 0);
  assert.equal(f.timers.size, 0);
  assert.equal(f.listeners.size, 0);
  f.scheduler.schedule({ status: "unavailable" });
  f.allow(false);
  f.tick();
  assert.equal(f.calls(), 0);
  assert.equal(f.listeners.size, 0);
  f.visibility("visible");
  assert.equal(f.timers.size, 0);
});

test("a retry transport failure schedules another bounded retry while the picture remains active", async () => {
  const f = retryFixture(async () => { throw new Error("offline"); });
  f.scheduler.schedule({ status: "unavailable" });
  f.tick();
  await Promise.resolve();
  assert.equal(f.calls(), 1);
  assert.equal(f.timers.size, 1);
  assert.equal([...f.timers.values()][0].delay, 60_000);
  f.scheduler.clear();
});

test("the release pause overrides stale image capabilities and saved preferences without altering them", () => {
  const settings = { _capabilities: { word_images: true }, word_images_enabled: true };
  assert.equal(WORD_IMAGES_RELEASE_ENABLED, false);
  assert.equal(wordImagesAvailable(settings), false);
  assert.equal(settings.word_images_enabled, true);
  assert.equal(settings._capabilities.word_images, true);
});

test("default image views never assign a source or credit while paused, and Quiz alone can retain a placeholder", () => {
  globalThis.document = { createElement: tag => new Node(tag) };
  const card = createWordImageView();
  assert.equal(card.render(ready(), { enabled: true }), false);
  assert.equal(card.root.hidden, true);
  assert.equal(card.image.hidden, true);
  assert.equal(card.image.src, undefined);
  assert.equal(card.image.onload, null);
  assert.equal(card.credit.children.length, 0);
  const root = new Node(), image = new Node("img"), credit = new Node(), placeholder = new Node();
  const quiz = new WordImageView({ root, image, credit, placeholder, quiz: true });
  assert.equal(quiz.render(ready(), { enabled: true, showPlaceholder: true }), false);
  assert.equal(root.hidden, false);
  assert.equal(placeholder.hidden, false);
  assert.equal(image.hidden, true);
  assert.equal(image.src, undefined);
  assert.equal(credit.hidden, true);
  assert.equal(credit.children.length, 0);
  quiz.render(ready(), { enabled: true });
  assert.equal(root.hidden, true, "a non-image cue must not leave an image placeholder");
  assert.equal(placeholder.hidden, true);
});

test("the release pause clears an already cached view and blocks a legacy load callback", () => {
  const { view } = fixture();
  view.render(ready());
  const oldLoad = view.image.onload;
  oldLoad();
  view.releaseEnabled = WORD_IMAGES_RELEASE_ENABLED;
  view.render(ready(), { enabled: true });
  oldLoad();
  assert.equal(view.root.hidden, true);
  assert.equal(view.loaded, false);
  assert.equal(view.image.src, undefined);
  assert.equal(view.credit.children.length, 0);
});

test("default paused retries never arm timers or visibility listeners even for stale enabled callers", () => {
  let timers = 0, listeners = 0, requests = 0;
  const retry = new WordImageRetry({ canRun: () => true, retry: () => requests++,
    page: { visibilityState: "visible", addEventListener() { listeners++; }, removeEventListener() {} },
    setTimer() { timers++; return 1; }, clearTimer() {} });
  retry.schedule({ status: "unavailable", retry_after: "2026-12-13T17:00:00Z" });
  retry.onVisibility();
  retry.arm();
  assert.equal(timers, 0);
  assert.equal(listeners, 0);
  assert.equal(requests, 0);
  assert.equal(retry.active, false);
});


test("shared image frames permit only square or wide formats, including portrait and unknown dimensions", () => {
  for (const [width, height, expected] of [[600, 600, "square"], [300, 900, "square"], [1920, 1080, "landscape"],
    [2000, 300, "landscape"], [undefined, undefined, "landscape"], [0, 900, "landscape"], [Infinity, 100, "landscape"]]) {
    assert.equal(wordImageFormat(width, height), expected);
    const { view } = fixture();
    assert.equal(view.root.children[0], view.stage);
    assert.equal(view.stage.children[0], view.frame);
    assert.equal(view.frame.children[0], view.image);
    assert.equal(view.root.children[1], view.credit);
    assert.equal(view.frame.dataset.format, "landscape");
    view.image.naturalWidth = width;
    view.image.naturalHeight = height;
    view.render(ready());
    assert.equal(view.frame.dataset.format, "landscape", "loading uses the default wide frame");
    view.image.onload();
    assert.equal(view.frame.dataset.format, expected);
    view.setFormat("portrait");
    assert.equal(view.frame.dataset.format, "landscape", "an unsupported format cannot enter the DOM");
    view.clear();
    assert.equal(view.frame.dataset.format, "landscape");
  }
});

test("the paused shared frame stays wide without inspecting or loading image dimensions", () => {
  globalThis.document = { createElement: tag => new Node(tag) };
  const view = createWordImageView();
  Object.defineProperty(view.image, "naturalWidth", { get() { throw new Error("paused images are not inspected"); } });
  view.render(ready(), { enabled: true });
  assert.equal(view.frame.dataset.format, "landscape");
  assert.equal(view.root.hidden, true);
  assert.equal(view.image.src, undefined);
});

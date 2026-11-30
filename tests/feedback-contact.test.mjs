import assert from "node:assert/strict";
import test from "node:test";
import { FeedbackContact, feedbackMailto } from "../web/feedback-contact.js";
import { openFeedback, openExternal } from "../web/transport.js";
import { messages } from "../web/i18n.js";

const href = "mailto:team%2Bfeedback%40example.com?subject=Sayrove%20feedback";
const deferred = () => { let resolve, reject; const promise = new Promise((yes, no) => { resolve = yes; reject = no; }); return { promise, resolve, reject }; };
class Node {
  constructor() { this.textContent = ""; this.hidden = false; this.attributes = new Map(); this.listeners = {}; }
  setAttribute(name, value) { this.attributes.set(name, value); }
  addEventListener(name, handler) { this.listeners[name] = handler; }
}
function fixture(api) {
  const link = new Node(), status = new Node(), calls = [], opened = [];
  let source = 1, usable = true;
  const view = new FeedbackContact({ querySelector: (selector) => selector.includes("link") ? link : status }, {
    api: (...args) => { calls.push(args); return api(...args); }, t: (key) => messages.en[key],
    getSource: () => source, canUse: () => usable,
    openFeedback: (target) => { opened.push(target); },
  });
  const click = () => { let prevented = false; link.listeners.click({ preventDefault() { prevented = true; } }); assert.equal(prevented, true); };
  return { view, link, status, calls, opened, click, source: (value) => { source = value; }, usable: (value) => { usable = value; } };
}

test("feedback accepts only a canonical one-recipient mailto with the fixed subject", () => {
  assert.equal(feedbackMailto(href), href);
  for (const mailbox of ["hello@example.com", "first.last@sub.example.co", "x_y-z@example.com"])
    assert.equal(feedbackMailto(`mailto:${encodeURIComponent(mailbox)}?subject=Sayrove%20feedback`), `mailto:${encodeURIComponent(mailbox)}?subject=Sayrove%20feedback`);
  for (const target of [null, "", "https://example.com", "javascript:alert(1)", "mailto:team@example.com?subject=Sayrove%20feedback",
    "mailto:team%40example.com?subject=Sayrove+feedback", "mailto:team%40example.com?subject=Sayrove%20feedback&body=private",
    "mailto:team%40example.com?bcc=other%40example.com&subject=Sayrove%20feedback", "mailto:a%40example.com%2Cb%40example.com?subject=Sayrove%20feedback",
    "mailto:a%0D%0ABcc%3Ab%40example.com?subject=Sayrove%20feedback", "mailto:a%2540example.com?subject=Sayrove%20feedback",
    "mailto:%GG?subject=Sayrove%20feedback", "mailto:a%40localhost?subject=Sayrove%20feedback", "mailto:a..b%40example.com?subject=Sayrove%20feedback"])
    assert.throws(() => feedbackMailto(target), /unavailable/);
});

test("preloading never composes mail; the ready click opens only the validated composer synchronously", async () => {
  const pending = deferred(), f = fixture(() => pending.promise);
  const loaded = f.view.load();
  assert.deepEqual(f.calls, [["feedback/contact", {}]]);
  assert.equal(f.link.textContent, "Send feedback");
  assert.equal(f.link.attributes.get("href"), "#");
  f.click();
  assert.equal(f.status.textContent, messages.en.feedbackLoading);
  assert.deepEqual(f.opened, []);
  pending.resolve({ status: "ready", href });
  await loaded;
  assert.equal(f.link.attributes.get("href"), href);
  assert.equal(f.link.textContent.includes("@"), false, "recipient must never become visible link text");
  f.click();
  assert.deepEqual(f.opened, [href], "the composer opens directly inside the click, without another authenticated fetch");
  assert.equal(f.status.hidden, true);
});

test("unavailable, malformed and failed contact lookups keep a visible usable feedback link with brief help", async () => {
  for (const response of [{ status: "unavailable" }, { status: "ready", href: "https://example.com" }, new Error("private backend detail")]) {
    const f = fixture(async () => { if (response instanceof Error) throw response; return response; });
    await f.view.load();
    f.click();
    assert.equal(f.link.textContent, "Send feedback");
    assert.equal(f.link.attributes.get("href"), "#");
    assert.equal(f.status.textContent, messages.en.feedbackUnavailable);
    assert.deepEqual(f.opened, []);
  }
});

test("only the current settings opening and account can expose a contact or a composer error", async () => {
  for (const change of ["invalidate", "account", "unusable"]) {
    const pending = deferred(), f = fixture(() => pending.promise);
    const loaded = f.view.load();
    if (change === "invalidate") f.view.invalidate();
    else if (change === "account") f.source(2); else f.usable(false);
    pending.resolve({ status: "ready", href });
    await loaded;
    assert.equal(f.link.attributes.get("href"), "#");
    f.click();
    assert.deepEqual(f.opened, []);
  }
  const f = fixture(async () => ({ status: "ready", href })), opened = deferred();
  await f.view.load();
  f.view.openFeedback = () => opened.promise;
  f.click();
  f.view.invalidate();
  opened.reject(new Error("host declined"));
  await Promise.resolve();
  assert.equal(f.status.hidden, true, "a closed or superseded settings view cannot show an old host error");
});

test("denied or unsupported native composing reports a friendly status without bypassing the host", async () => {
  const f = fixture(async () => ({ status: "ready", href }));
  await f.view.load();
  f.view.openFeedback = async () => { throw new Error("private SDK error"); };
  f.click();
  await Promise.resolve();
  assert.equal(f.status.textContent, messages.en.feedbackOpenFailed);
  assert.equal(f.link.attributes.get("href"), href);
});

test("new feedback messages scroll into view after rendering while preloading and silent relabeling stay still", async () => {
  let ready = false;
  const f = fixture(async () => ready ? { status: "ready", href } : { status: "unavailable" }), scrolls = [];
  f.status.scrollIntoView = (options) => {
    assert.equal(f.status.hidden, false);
    scrolls.push({ options, text: f.status.textContent });
  };
  await f.view.load();
  f.view.relabel();
  assert.equal(scrolls.length, 0, "opening Settings and resolving contact never move the viewport");
  f.click();
  assert.deepEqual(scrolls, [{ options: { block: "nearest" }, text: messages.en.feedbackUnavailable }]);
  f.view.relabel();
  assert.equal(scrolls.length, 1, "an unchanged visible message does not repeatedly scroll");
  ready = true;
  await f.view.load();
  assert.equal(scrolls.length, 1, "clearing a message and preloading a new opening stay still");
  f.view.openFeedback = async () => { throw new Error("host declined"); };
  f.click();
  await Promise.resolve();
  assert.deepEqual(scrolls[1], { options: { block: "nearest" }, text: messages.en.feedbackOpenFailed });
  f.view.invalidate();
  assert.equal(scrolls.length, 2);
});

test("browser composing uses an ordinary mailto anchor and never opens a tab or sends a request", async () => {
  const previous = { document: globalThis.document, window: globalThis.window, host: globalThis.languageMemoryHost };
  const events = [];
  try {
    delete globalThis.languageMemoryHost;
    globalThis.window = { open() { assert.fail("feedback must not open a blank browser tab"); } };
    globalThis.document = { createElement(tag) {
      assert.equal(tag, "a");
      return { click() { events.push(["click", this.href]); }, remove() { events.push("remove"); } };
    }, body: { append() { events.push("append"); } } };
    const opened = openFeedback(href);
    assert.deepEqual(events, ["append", ["click", href], "remove"]);
    await opened;
    await assert.rejects(openFeedback("https://example.com"), /unavailable/);
    await assert.rejects(openExternal(href), /unavailable/);
    assert.equal(events.length, 3, "mailto does not weaken the OAuth-only external URL path");
  } finally { for (const [name, value] of Object.entries(previous)) {
    const key = name === "host" ? "languageMemoryHost" : name;
    if (value === undefined) delete globalThis[key]; else globalThis[key] = value;
  } }
});

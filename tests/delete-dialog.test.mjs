import assert from "node:assert/strict";
import test from "node:test";

const preference = { matches: true, addEventListener() {}, removeEventListener() {} };
globalThis.matchMedia = () => preference;
globalThis.getComputedStyle = () => ({ opacity: "1", transform: "none" });
globalThis.cancelAnimationFrame = () => {};
const { DeleteDialog, renderDeleteAction } = await import("../web/delete-dialog.js");
const { closeDialog } = await import("../web/motion.js");
const tick = async () => { for (let index = 0; index < 10; index++) await Promise.resolve(); };

class Node {
  constructor() { this.dataset = {}; this.listeners = new Map(); this.textContent = ""; }
  addEventListener(type, listener) {
    if (!this.listeners.has(type)) this.listeners.set(type, []);
    this.listeners.get(type).push(listener);
  }
  fire(type) { for (const listener of this.listeners.get(type) ?? []) listener({ target: this }); }
  focus(options) { this.focusOptions = options; }
  set innerHTML(_value) { throw new Error("Entry titles must never be interpreted as HTML"); }
}

function fixture() {
  const nodes = Object.fromEntries(["title", "cancel", "confirm"].map((key) => [key, new Node()]));
  const root = Object.assign(new Node(), {
    open: false, closes: 0,
    querySelector(selector) { return nodes[selector.replace("#delete-", "")]; },
    showModal() { this.open = true; },
    close() { this.open = false; this.closes++; this.fire("close"); },
  });
  const dialog = new DeleteDialog(root, { t: (key, params = {}) => key === "deleteEntryTitle" ? `Delete “${params.title}”?` : "Delete entry" });
  return { dialog, root, ...nodes };
}

test("summary and locale refreshes retain deletion feedback until the operation finishes", () => {
  const attributes = new Map(), label = new Node();
  const button = Object.assign(new Node(), {
    querySelector: () => label,
    getAttribute: (name) => attributes.get(name) ?? null,
    setAttribute: (name, value) => attributes.set(name, value),
  });
  const en = (key) => ({ deleteEntry: "Delete", deleting: "Deleting…" })[key];
  const zh = (key) => ({ deleteEntry: "删除", deleting: "正在删除…" })[key];
  renderDeleteAction(button, en, "Original title");
  renderDeleteAction(button, en, "Original title", true);
  // A save sent before deletion can update the summary while DELETE is pending.
  renderDeleteAction(button, en, "Updated title");
  assert.equal(label.textContent, "Deleting…");
  assert.equal(button.title, "Deleting…");
  assert.equal(attributes.get("aria-label"), "Deleting…: Updated title");
  assert.equal(attributes.get("aria-busy"), "true");
  renderDeleteAction(button, zh, "Updated title");
  assert.equal(label.textContent, "正在删除…");
  assert.equal(attributes.get("aria-label"), "正在删除…: Updated title");
  // Failed deletion restores the action without retaining a stale busy label.
  renderDeleteAction(button, zh, "Updated title", false);
  assert.equal(label.textContent, "删除");
  assert.equal(button.title, "删除");
  assert.equal(attributes.get("aria-label"), "删除: Updated title");
  assert.equal(attributes.get("aria-busy"), "false");
});

test("only the explicit confirmation returns true and entry titles remain literal text", async () => {
  const f = fixture(), privateTitle = '<img src=x onerror="private()"> & word';
  const choice = f.dialog.confirm(privateTitle);
  assert.equal(f.root.open, true);
  assert.equal(f.title.textContent, `Delete “${privateTitle}”?`);
  assert.deepEqual(JSON.parse(f.title.dataset.params), { title: privateTitle });
  assert.deepEqual(f.cancel.focusOptions, { preventScroll: true }, "the initial focus protects against an accidental destructive Enter");
  f.confirm.fire("click");
  assert.equal(await choice, true);
  await tick();
  assert.equal(f.root.open, false);
  assert.equal(f.title.textContent, "Delete entry");
  assert.deepEqual(JSON.parse(f.title.dataset.params), {});
  assert.equal(f.dialog.pending, null);
});

test("Cancel and shared Escape/backdrop native-close paths never confirm deletion", async () => {
  for (const dismissal of ["cancel", "escape", "backdrop", "native-close"]) {
    const f = fixture(), choice = f.dialog.confirm("Private entry");
    if (dismissal === "cancel") f.cancel.fire("click");
    else if (dismissal === "native-close") f.root.close();
    else await closeDialog(f.root); // app.js uses this common path for Escape and the backdrop.
    assert.equal(await choice, false, dismissal);
    await tick();
    assert.equal(f.root.open, false);
    assert.equal(f.title.textContent, "Delete entry");
    assert.deepEqual(JSON.parse(f.title.dataset.params), {});
  }
});

test("a concurrent prompt is rejected without replacing the currently displayed entry", async () => {
  const f = fixture(), first = f.dialog.confirm("First private entry");
  const heading = f.title.textContent;
  assert.equal(await f.dialog.confirm("Second private entry"), false);
  assert.equal(f.title.textContent, heading);
  assert.deepEqual(JSON.parse(f.title.dataset.params), { title: "First private entry" });
  f.cancel.fire("click");
  assert.equal(await first, false);
  await tick();
  const next = f.dialog.confirm("Second private entry");
  f.confirm.fire("click");
  assert.equal(await next, true);
});

test("the first choice wins even if the other action is clicked during dismissal", async () => {
  for (const first of ["cancel", "confirm"]) {
    const f = fixture(), choice = f.dialog.confirm("Private entry");
    f[first].fire("click");
    f[first === "cancel" ? "confirm" : "cancel"].fire("click");
    assert.equal(await choice, first === "confirm", "a second click must not overwrite a settled intent");
    await tick();
    assert.equal(f.root.closes, 1);
  }
});

test("account invalidation rejects the pending choice and clears private title text and parameters", async () => {
  const f = fixture(), choice = f.dialog.confirm("Account A private entry");
  f.dialog.invalidate();
  assert.equal(await choice, false);
  assert.equal(f.root.open, false);
  assert.equal(f.dialog.pending, null);
  assert.equal(f.title.textContent, "Delete entry");
  assert.deepEqual(JSON.parse(f.title.dataset.params), {});
  assert.equal(f.title.dataset.i18n, "deleteEntry");
  const next = f.dialog.confirm("Account B entry");
  f.cancel.fire("click");
  assert.equal(await next, false);
});

test("invalidation during dismissal cannot let an old close finish a new account's prompt", async () => {
  const f = fixture(), old = f.dialog.confirm("Account A private entry");
  f.confirm.fire("click");
  f.dialog.invalidate();
  const tooSoon = f.dialog.confirm("Account B private entry");
  assert.equal(await old, false);
  assert.equal(await tooSoon, false, "the old closing frame must finish before a new prompt can own it");
  await tick();
  const current = f.dialog.confirm("Account B private entry");
  await tick();
  assert.equal(f.root.open, true);
  assert.equal(f.title.textContent, "Delete “Account B private entry”?");
  f.confirm.fire("click");
  assert.equal(await current, true);
});

test("a queued close event from an older prompt cannot resolve a newly opened one", async () => {
  const f = fixture(), old = f.dialog.confirm("Account A private entry");
  f.dialog.invalidate();
  assert.equal(await old, false);
  const current = f.dialog.confirm("Account B private entry");
  f.root.fire("close"); // Native close events may arrive after a fresh showModal().
  assert.equal(f.dialog.pending?.title, "Account B private entry");
  assert.equal(f.root.open, true);
  f.confirm.fire("click");
  assert.equal(await current, true);
});

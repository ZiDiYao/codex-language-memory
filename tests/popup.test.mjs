import assert from "node:assert/strict";
import test from "node:test";

globalThis.matchMedia ??= () => ({ matches: true, addEventListener() {}, removeEventListener() {} });
globalThis.getComputedStyle ??= () => ({ opacity: "1", transform: "none" });
const { AnchoredPopup } = await import("../web/popup.js");

function emitter(extra = {}) {
  const events = new Map();
  return Object.assign({
    addEventListener(type, callback) { if (!events.has(type)) events.set(type, new Set()); events.get(type).add(callback); },
    removeEventListener(type, callback) { events.get(type)?.delete(callback); },
    fire(type, fields = {}) { for (const callback of [...(events.get(type) ?? [])]) callback({ type, ...fields }); },
    listeners(type) { return events.get(type)?.size ?? 0; },
  }, extra);
}

function fixture({ width = 320, height = 480, top = 120, left = 16, anchorWidth = 288, naturalWidth = anchorWidth, naturalHeight = 420, native = true, kind = "calendar" } = {}) {
  const viewport = emitter({ width, height, offsetLeft: 0, offsetTop: 0 });
  const view = emitter({ innerWidth: width, innerHeight: height, visualViewport: viewport });
  const document = emitter({ defaultView: view });
  const dialog = emitter({ open: true });
  const rect = { top, left, width: anchorWidth, height: 36, bottom: top + 36, right: left + anchorWidth };
  const anchor = { isConnected: true, getBoundingClientRect: () => ({ ...rect }), closest: () => dialog };
  let shown = false, shows = 0, hides = 0, dismissed = 0;
  const panel = emitter({ ownerDocument: document, dataset: {}, style: {}, hidden: true, scrollTop: 0,
    setAttribute(name, value) { this[name] = value; },
    contains(node) { return node === this || node?.parent === this; },
    matches(selector) { return selector === ":popover-open" && shown; },
    getBoundingClientRect() {
      const panelHeight = Math.min(naturalHeight, parseFloat(this.style.maxHeight) || naturalHeight);
      const y = parseFloat(this.style.top) || 0, x = parseFloat(this.style.left) || 0;
      return { top: y, left: x, height: panelHeight, width: parseFloat(this.style.width) || naturalWidth, bottom: y + panelHeight };
    },
    ...(native ? { showPopover() { shown = true; shows++; }, hidePopover() { shown = false; hides++; } } : {}),
  });
  const popup = new AnchoredPopup(anchor, panel, { kind, onDismiss: () => dismissed++ });
  return { popup, panel, anchor, rect, dialog, view, viewport, document,
    shown: () => shown, shows: () => shows, hides: () => hides, dismissed: () => dismissed };
}

test("floating calendars stay within a narrow viewport and use their own scrollable height", async () => {
  const f = fixture();
  await f.popup.show();
  assert.equal(f.panel.popover, "manual");
  assert.equal(f.panel.dataset.popupFloating, "true");
  assert.equal(f.shown(), true);
  assert.equal(f.panel.style.width, "296px");
  assert.equal(f.panel.style.left, "12px");
  assert.equal(f.panel.style.top, "162px");
  assert.equal(f.panel.style.maxHeight, "306px");
  assert.equal(f.dialog.scrollTop, undefined, "positioning never scrolls the parent dialog");
  await f.popup.hide();
  assert.equal(f.shown(), false); assert.equal(f.panel.hidden, true);
  assert.equal(f.document.listeners("scroll"), 0); assert.equal(f.viewport.listeners("resize"), 0);
});

test("surfaces flip above low anchors and follow viewport resize and anchor movement", async () => {
  const f = fixture({ width: 1280, height: 720, top: 640, left: 800, anchorWidth: 450, naturalHeight: 300 });
  await f.popup.show();
  assert.equal(f.panel.style.top, "334px");
  f.rect.left = 100; f.rect.right = 550;
  f.document.fire("scroll", { target: f.dialog });
  assert.equal(f.panel.style.left, "100px");
  f.viewport.width = 400; f.rect.left = 16; f.rect.right = 466;
  f.viewport.fire("resize");
  assert.equal(f.panel.style.width, "376px"); assert.equal(f.panel.style.left, "12px");
  f.rect.top = -100; f.rect.bottom = -64;
  f.document.fire("scroll", { target: f.dialog });
  assert.equal(f.panel.hidden, true); assert.equal(f.dismissed(), 1);
});

test("a close finishing after a reopen cannot hide the newly opened popover", async () => {
  const f = fixture();
  await f.popup.show();
  const closing = f.popup.hide();
  const reopening = f.popup.show();
  await Promise.all([closing, reopening]);
  assert.equal(f.popup.opened, true); assert.equal(f.panel.hidden, false); assert.equal(f.shown(), true);
  assert.equal(f.hides(), 0);
  f.dialog.open = false; f.dialog.fire("close");
  assert.equal(f.shown(), false); assert.equal(f.panel.hidden, true); assert.equal(f.dismissed(), 1);
  assert.equal(f.view.listeners("resize"), 0);
});

test("focus restoration avoids parent scrolling while offscreen popup items scroll locally", async () => {
  const f = fixture(); await f.popup.show();
  const surface = f.panel.getBoundingClientRect();
  const item = { parent: f.panel,
    focus(options) { this.options = options; },
    getBoundingClientRect: () => ({ top: surface.bottom + 10, bottom: surface.bottom + 40 }),
  };
  f.popup.focus(item);
  assert.deepEqual(item.options, { preventScroll: true });
  assert.equal(f.panel.scrollTop, 40);
  f.document.fire("scroll", { target: f.panel });
  assert.equal(f.panel.style.top, "162px", "scrolling the popup never moves its anchor alignment");
  await f.popup.hide();
});

test("fixed-position fallback retains open and close semantics without native popovers", async () => {
  const f = fixture({ native: false });
  await f.popup.show();
  assert.equal(f.popup.floating, true); assert.equal(f.popup.native, false);
  assert.equal(f.panel.hidden, false); assert.equal(f.panel.style.left, "12px");
  await f.popup.hide(); assert.equal(f.panel.hidden, true);
});

test("a browser-dismissed native popover clears its component's open state", async () => {
  const f = fixture(); await f.popup.show();
  f.panel.hidePopover(); f.panel.fire("toggle", { newState: "closed" });
  assert.equal(f.popup.opened, false); assert.equal(f.panel.hidden, true); assert.equal(f.dismissed(), 1);
  assert.equal(f.document.listeners("scroll"), 0);
});

test("compact menu triggers allow selection marks and natural labels while staying viewport-bounded", async () => {
  for (const [naturalWidth, expected] of [[70, "80px"], [180, "180px"], [500, "296px"]]) {
    const f = fixture({ kind: "menu", anchorWidth: 56, naturalWidth });
    await f.popup.show();
    assert.equal(f.panel.style.width, expected);
    assert.ok(parseFloat(f.panel.style.width) > f.rect.width);
    await f.popup.hide();
  }
});

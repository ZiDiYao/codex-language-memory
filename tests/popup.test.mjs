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

function fixture({ width = 320, height = 480, top = 120, left = 16, anchorWidth = 288, naturalWidth = anchorWidth, naturalHeight = 420, native = true, kind = "calendar", dialogBounds } = {}) {
  const viewport = emitter({ width, height, offsetLeft: 0, offsetTop: 0 });
  const view = emitter({ innerWidth: width, innerHeight: height, visualViewport: viewport });
  const document = emitter({ defaultView: view });
  const dialog = emitter({ open: true, ...(dialogBounds ? { getBoundingClientRect: () => ({ ...dialogBounds }) } : {}) });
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
  assert.equal(f.panel.style.width, "300px", "a calendar stays compact even when its trigger is wider");
  assert.equal(f.panel.style.top, "334px");
  f.rect.left = 100; f.rect.right = 550;
  f.document.fire("scroll", { target: f.dialog });
  assert.equal(f.panel.style.left, "100px");
  f.viewport.width = 400; f.rect.left = 16; f.rect.right = 466;
  f.viewport.fire("resize");
  assert.equal(f.panel.style.width, "300px"); assert.equal(f.panel.style.left, "16px");
  f.rect.top = -100; f.rect.bottom = -64;
  f.document.fire("scroll", { target: f.dialog });
  assert.equal(f.panel.hidden, true); assert.equal(f.dismissed(), 1);
});

test("Filters and Export calendars fit inside the enclosing modal even with a large viewport", async () => {
  for (const native of [true, false]) for (const anchorTop of [220, 500]) {
    const dialogBounds = { left: 400, right: 960, top: 100, bottom: 650 };
    const f = fixture({ width: 1440, height: 900, top: anchorTop, left: 424,
      anchorWidth: 512, naturalHeight: 600, dialogBounds, native });
    await f.popup.show();
    const panel = f.panel.getBoundingClientRect();
    assert.equal(panel.width, 300, "wide Filters and Export triggers do not stretch the calendar");
    assert.ok(panel.left >= dialogBounds.left + 12);
    assert.ok(panel.left + panel.width <= dialogBounds.right - 12);
    assert.ok(panel.top >= dialogBounds.top + 12);
    assert.ok(panel.bottom <= dialogBounds.bottom - 12);
    assert.ok(panel.height < 600, "the calendar scrolls within its own available space");
    assert.equal(f.dialog.scrollTop, undefined);
    await f.popup.hide();
  }
});

test("short narrow dialogs constrain oversized calendars and allow overlap instead of overflowing", async () => {
  const dialogBounds = { left: 300, right: 580, top: 200, bottom: 400 };
  const f = fixture({ width: 1200, height: 800, top: 270, left: 310,
    anchorWidth: 260, naturalHeight: 500, dialogBounds });
  await f.popup.show();
  assert.equal(f.panel.style.width, "256px");
  assert.equal(f.panel.style.left, "312px");
  assert.equal(f.panel.style.top, "212px");
  assert.equal(f.panel.style.maxHeight, "176px");
  assert.equal(f.panel.getBoundingClientRect().bottom, 388);
  await f.popup.hide();
});

test("calendar bounds follow modal resizing and the visual viewport intersection", async () => {
  const dialogBounds = { left: 300, right: 860, top: 100, bottom: 700 };
  const f = fixture({ width: 1280, height: 900, top: 220, left: 324,
    anchorWidth: 512, naturalHeight: 500, dialogBounds });
  const observed = [];
  let observer;
  f.view.ResizeObserver = class {
    constructor(callback) { this.callback = callback; observer = this; }
    observe(node) { observed.push(node); }
    disconnect() {}
  };
  await f.popup.show();
  assert.deepEqual(observed, [f.anchor, f.dialog]);
  Object.assign(dialogBounds, { right: 640, bottom: 520 });
  observer.callback();
  assert.equal(f.panel.style.width, "300px");
  assert.ok(f.panel.getBoundingClientRect().bottom <= 508);
  f.viewport.offsetLeft = 350;
  f.viewport.width = 260;
  f.viewport.height = 420;
  f.viewport.fire("resize");
  const panel = f.panel.getBoundingClientRect();
  assert.ok(panel.left >= 362);
  assert.ok(panel.left + panel.width <= 598);
  assert.ok(panel.bottom <= 408);
  await f.popup.hide();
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

test("menu surfaces match both trigger edges even when natural labels are wider or narrower", async () => {
  for (const native of [true, false]) for (const naturalWidth of [30, 70, 180, 500]) {
    const f = fixture({ kind: "menu", anchorWidth: 56, naturalWidth, naturalHeight: 100, native });
    await f.popup.show();
    assert.equal(f.panel.style.width, "56px", "compact triggers do not inherit a minimum or natural content width");
    assert.equal(parseFloat(f.panel.style.left), f.rect.left);
    assert.equal(parseFloat(f.panel.style.left) + parseFloat(f.panel.style.width), f.rect.right);
    assert.equal(parseFloat(f.panel.style.top), f.rect.bottom + 6, "the menu extends below the trigger when room is available");
    await f.popup.hide();
  }
});

test("fractional trigger measurements remain exact rather than rounding a menu edge", async () => {
  const f = fixture({ kind: "menu", left: 17.5, top: 120.25, anchorWidth: 68.375, naturalWidth: 500, naturalHeight: 100 });
  await f.popup.show();
  assert.equal(f.panel.style.width, "68.375px");
  assert.equal(f.panel.style.left, "17.5px");
  assert.equal(parseFloat(f.panel.style.left) + parseFloat(f.panel.style.width), f.rect.right);
  assert.equal(f.panel.style.top, "162.25px");
  await f.popup.hide();
});

test("open menus keep matching their trigger after anchor and viewport resize", async () => {
  const f = fixture({ kind: "menu", width: 1280, height: 720, left: 800, anchorWidth: 68, naturalWidth: 500, naturalHeight: 100 });
  const observers = [];
  f.view.ResizeObserver = class {
    constructor(callback) { this.callback = callback; observers.push(this); }
    observe(node) { this.node = node; }
    disconnect() { this.disconnected = true; }
  };
  await f.popup.show();
  assert.equal(f.panel.style.width, "68px");
  assert.equal(observers.length, 1);
  assert.equal(observers[0].node, f.anchor);
  Object.assign(f.rect, { left: 802.5, width: 94.5, right: 897 });
  observers[0].callback();
  assert.equal(f.panel.style.width, "94.5px");
  assert.equal(f.panel.style.left, "802.5px");
  assert.equal(parseFloat(f.panel.style.left) + parseFloat(f.panel.style.width), f.rect.right);
  Object.assign(f.rect, { left: 250.25, width: 70.25, right: 320.5 });
  f.viewport.width = 400;
  f.viewport.fire("resize");
  assert.equal(f.panel.style.width, "70.25px");
  assert.equal(f.panel.style.left, "250.25px");
  assert.equal(parseFloat(f.panel.style.left) + parseFloat(f.panel.style.width), f.rect.right);
  assert.equal(parseFloat(f.panel.style.top), f.rect.bottom + 6);
  await f.popup.hide();
  assert.equal(observers[0].disconnected, true);
  assert.equal(f.viewport.listeners("resize"), 0);
});

test("menus clamp to the visible viewport only when the trigger cannot fit within its bounds", async () => {
  const oversized = fixture({ kind: "menu", width: 320, anchorWidth: 450, naturalWidth: 900, naturalHeight: 100 });
  await oversized.popup.show();
  assert.equal(oversized.panel.style.width, "296px");
  assert.equal(oversized.panel.style.left, "12px");
  assert.equal(parseFloat(oversized.panel.style.left) + parseFloat(oversized.panel.style.width), 308);
  oversized.viewport.offsetLeft = 40;
  Object.assign(oversized.rect, { left: 56, right: 506 });
  oversized.viewport.fire("scroll");
  assert.equal(oversized.panel.style.width, "296px");
  assert.equal(oversized.panel.style.left, "52px");
  await oversized.popup.hide();
  const atEdge = fixture({ kind: "menu", width: 320, left: 280, anchorWidth: 68, naturalWidth: 900, naturalHeight: 100 });
  await atEdge.popup.show();
  assert.equal(atEdge.panel.style.width, "68px", "viewport repositioning preserves the trigger width when it fits");
  assert.equal(atEdge.panel.style.left, "240px");
  assert.equal(parseFloat(atEdge.panel.style.left) + parseFloat(atEdge.panel.style.width), 308);
  await atEdge.popup.hide();
});

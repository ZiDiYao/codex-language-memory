import assert from "node:assert/strict";
import test, { beforeEach } from "node:test";
import { messages } from "../web/i18n.js";
import { localDate } from "../web/export-model.js";

globalThis.matchMedia ??= () => ({ matches: true, addEventListener() {}, removeEventListener() {} });
globalThis.getComputedStyle ??= () => ({ opacity: "1", transform: "none" });
const { DateRange } = await import("../web/date-range.js");

beforeEach((t) => {
  t.mock.timers.enable({ apis: ["Date"], now: new Date(2026, 10, 28, 23, 30).getTime() });
});

// A small DOM contract keeps calendar interaction checks independent of a browser.
class Element {
  constructor(document, tag = "div") {
    this.ownerDocument = document; this.tag = tag; this.children = []; this.dataset = {};
    this.attributes = new Map(); this.events = new Map(); this.classes = new Set();
    this.classList = { toggle: (name, enabled) => enabled ? this.classes.add(name) : this.classes.delete(name) };
    this.hidden = false; this.textContent = "";
  }
  setAttribute(name, value) {
    this.attributes.set(name, String(value));
    if (name === "id") this.id = value;
    if (name === "class") this.classes = new Set(value.split(/\s+/));
    if (name.startsWith("data-")) this.dataset[name.slice(5).replace(/-([a-z])/g, (_, letter) => letter.toUpperCase())] = value;
    if (name === "hidden") this.hidden = true;
  }
  getAttribute(name) { return this.attributes.get(name) ?? null; }
  set innerHTML(markup) {
    this.children = [];
    const stack = [this];
    for (const token of markup.matchAll(/<\/?[a-z][^>]*>/gi)) {
      if (token[0].startsWith("</")) { stack.pop(); continue; }
      const tag = /^<([a-z]+)/i.exec(token[0])[1];
      const child = new Element(this.ownerDocument, tag);
      for (const attr of token[0].slice(tag.length + 1, -1).matchAll(/([\w-]+)(?:="([^"]*)")?/g)) child.setAttribute(attr[1], attr[2] ?? "");
      stack.at(-1).append(child); stack.push(child);
    }
  }
  append(...children) { for (const child of children) { child.parentElement = this; this.children.push(child); } }
  replaceChildren(...children) { this.children = []; this.append(...children); }
  matches(selector) {
    if (selector.startsWith(".")) return this.classes.has(selector.slice(1));
    const attr = /^\[([\w-]+)(?:="([^"]*)")?\]$/.exec(selector);
    if (attr?.[1].startsWith("data-")) {
      const key = attr[1].slice(5).replace(/-([a-z])/g, (_, letter) => letter.toUpperCase());
      return this.dataset[key] !== undefined && (attr[2] === undefined || this.dataset[key] === attr[2]);
    }
    if (attr) return this.attributes.has(attr[1]) && (attr[2] === undefined || this.attributes.get(attr[1]) === attr[2]);
    return this.tag === selector;
  }
  querySelectorAll(selector) {
    const split = selector.indexOf(" ");
    if (split >= 0) return this.querySelectorAll(selector.slice(0, split)).flatMap((node) => node.querySelectorAll(selector.slice(split + 1)));
    return this.children.flatMap((child) => [...(child.matches(selector) ? [child] : []), ...child.querySelectorAll(selector)]);
  }
  querySelector(selector) { return this.querySelectorAll(selector)[0] ?? null; }
  closest(selector) { return selector.split(/,\s*/).some((part) => this.matches(part)) ? this : this.parentElement?.closest(selector); }
  contains(node) { return node === this || this.children.some((child) => child.contains(node)); }
  addEventListener(type, handler) { this.events.set(type, handler); }
  fire(type, fields = {}) { return this.events.get(type)?.({ target: this, preventDefault() {}, stopPropagation() {}, ...fields }); }
  focus(options) { this.focusOptions = options; this.ownerDocument.activeElement = this; }
}

function fixture() {
  const events = new Map();
  const document = { activeElement: null, createElement: (tag) => new Element(document, tag),
    addEventListener(type, listener) { if (!events.has(type)) events.set(type, []); events.get(type).push(listener); },
    fire(type, event) { for (const listener of events.get(type) ?? []) listener(event); } };
  globalThis.document = document;
  let locale = "en";
  const create = (id, { observeOpen = false } = {}) => {
    const host = new Element(document); host.id = id;
    let changes = 0, range;
    const commits = [], transitions = [];
    range = new DateRange(host, { t: (key) => messages[locale][key], getLocale: () => locale,
      onChange: () => { changes++; commits.push({ from: range.from, through: range.through }); },
      ...(observeOpen ? { onOpenChange: (open) => transitions.push(open) } : {}) });
    return { host, range, changes: () => changes, commits, transitions };
  };
  return { document, create, locale: (value) => { locale = value; } };
}

test("Export and Filters calendars have separate accessible targets and independent confirmed selections", async () => {
  const f = fixture(), exported = f.create("export-range"), filtered = f.create("filter-range");
  assert.notEqual(exported.range.panel.id, filtered.range.panel.id);
  for (const { host, range } of [exported, filtered]) {
    assert.equal(range.trigger.getAttribute("aria-controls"), range.panel.id);
    assert.ok(range.panel.id.startsWith(host.id + "-calendar-"));
  }
  const sameHostName = f.create("export-range");
  assert.notEqual(exported.range.panel.id, sameHostName.range.panel.id, "even duplicate host labels cannot share an ARIA target");
  exported.range.setRange({ from: "2026-11-01", through: "2026-11-05" });
  exported.range.marker = "2026-11-05"; exported.range.render();
  filtered.range.setRange({ from: "2026-11-02", through: "2026-11-03" });
  await filtered.range.open();
  filtered.range.days.querySelector('[data-date="2026-11-04"]').fire("click");
  assert.equal(filtered.range.confirmButton.disabled, true);
  filtered.range.days.querySelector('[data-date="2026-11-06"]').fire("click");
  assert.deepEqual([exported.range.from, exported.range.through], ["2026-11-01", "2026-11-05"]);
  assert.deepEqual([filtered.range.from, filtered.range.through], ["2026-11-02", "2026-11-03"], "day clicks do not change the caller's dates");
  assert.equal(filtered.changes(), 0);
  filtered.range.confirmButton.fire("click");
  assert.deepEqual([filtered.range.from, filtered.range.through], ["2026-11-04", "2026-11-06"]);
  assert.equal(exported.changes(), 0); assert.equal(filtered.changes(), 1);
  assert.deepEqual(filtered.commits, [{ from: "2026-11-04", through: "2026-11-06" }]);
  assert.equal(filtered.range.expanded, false); assert.equal(f.document.activeElement, filtered.range.trigger);
  assert.equal(exported.host.querySelector(".calendar-legend").hidden, false);
  assert.equal(filtered.host.querySelector(".calendar-legend").hidden, true, "export receipt markers do not leak to Filters");
});

test("silent restoration and reset update the displayed range, endpoint and calendar month", () => {
  const { create } = fixture(), { range, changes } = create("filter-range");
  range.changeMonth(-8);
  range.setRange({ from: "2024-02-29" });
  assert.equal(range.month, "2024-02-29"); assert.equal(range.endpoint, "end");
  assert.equal(range.summary(), `${range.dayLabel("2024-02-29")} – ${messages.en.exportThrough}`);
  range.setRange({ from: "2026-11-01", through: "2026-11-08" });
  assert.equal(range.trigger.dataset.selected, "true");
  assert.equal(range.endpoint, "start");
  assert.equal(range.triggerLabel.textContent, `${range.dayLabel("2026-11-01")} – ${range.dayLabel("2026-11-08")}`);
  range.reset();
  assert.deepEqual([range.from, range.through, range.endpoint, range.month], ["", "", "start", localDate()]);
  assert.equal(range.triggerLabel.textContent, messages.en.exportAllTime);
  assert.equal(range.trigger.dataset.selected, "false");
  assert.equal(changes(), 0, "restoring/resetting does not pretend the user selected a date");
});

test("through-only historical filters remain visible and require a completed confirmed range", async () => {
  const { create } = fixture(), { range, changes } = create("filter-range");
  range.setRange({ through: "2024-02-29" });
  assert.equal(range.summary(), `${messages.en.exportBeginning} – ${range.dayLabel("2024-02-29")}`);
  assert.notEqual(range.summary(), messages.en.exportAllTime);
  await range.open();
  assert.equal(range.month, "2024-02-29"); assert.equal(range.endpoint, "start");
  assert.equal(range.confirmButton.disabled, true);
  range.confirmButton.fire("click"); assert.equal(changes(), 0);
  range.host.querySelector('[data-endpoint="start"]').fire("click");
  assert.equal(range.month, "2024-02-29", "choosing the empty From endpoint retains the restored range month");
  assert.equal(range.trigger.getAttribute("aria-expanded"), "true");
  range.days.querySelector('[data-date="2024-02-27"]').fire("click");
  assert.equal(range.confirmButton.disabled, false);
  assert.deepEqual([range.from, range.through], ["", "2024-02-29"]);
  range.confirmButton.fire("click"); await Promise.resolve();
  assert.deepEqual([range.from, range.through], ["2024-02-27", "2024-02-29"]);
  assert.equal(changes(), 1);
  assert.equal(range.trigger.getAttribute("aria-expanded"), "false");
  assert.equal(range.panel.hidden, true, "the dialog caller can close the old calendar before a reopen");
});

test("a detached selected day stays inside its original calendar for both range clicks", async () => {
  const f = fixture(), { host, range, changes } = f.create("filter-range");
  range.setRange({ from: "2026-11-01", through: "2026-11-05" });
  await range.open();
  for (const value of ["2026-11-02", "2026-11-04"]) {
    const day = range.days.querySelector(`[data-date="${value}"]`);
    const path = [day, range.days, range.panel, host, f.document];
    day.fire("click");
    assert.equal(host.contains(day), false, "the selected button was replaced before the event reaches document");
    f.document.fire("click", { target: day, composedPath: () => path });
    assert.equal(range.expanded, true, "the original event path keeps the calendar open for the range selection");
  }
  assert.deepEqual(range.pendingRange, { from: "2026-11-02", through: "2026-11-04" });
  assert.deepEqual([range.from, range.through], ["2026-11-01", "2026-11-05"]);
  assert.equal(changes(), 0);
  f.document.fire("click", { target: range.trigger });
  assert.equal(range.expanded, true, "contained targets still work without composedPath");
  const outside = new Element(f.document);
  f.document.fire("click", { target: outside, composedPath: () => [outside, f.document] });
  assert.equal(range.expanded, false, "a genuine outside click closes the calendar");
  assert.equal(range.pendingRange, null);
  assert.deepEqual([range.from, range.through], ["2026-11-01", "2026-11-05"], "outside close discards the unconfirmed selection");
});

test("locale relabeling preserves both the pending draft and Export's confirmed dates and receipt metadata", async () => {
  const f = fixture(), { range, changes } = f.create("export-range");
  range.setRange({ from: "2026-11-01", through: "2026-11-08" }); range.marker = "2026-11-05"; range.render();
  await range.open();
  range.days.querySelector('[data-date="2026-11-03"]').fire("click");
  range.days.querySelector('[data-date="2026-11-06"]').fire("click");
  const before = range.summary(), id = range.panel.id;
  f.locale("fr"); range.render();
  assert.notEqual(range.summary(), before);
  assert.deepEqual([range.from, range.through, range.marker, range.panel.id], ["2026-11-01", "2026-11-08", "2026-11-05", id]);
  assert.deepEqual(range.pendingRange, { from: "2026-11-03", through: "2026-11-06" });
  assert.equal(range.trigger.getAttribute("aria-label"), `${messages.fr.exportRangeLabel}: ${range.summary()}`);
  assert.equal(changes(), 0);
  range.confirmButton.fire("click");
  assert.deepEqual([range.from, range.through, range.marker], ["2026-11-03", "2026-11-06", "2026-11-05"]);
  assert.equal(changes(), 1);
});

test("Escape and trigger collapse discard pending days without notifying a caller", async () => {
  const f = fixture(), { host, range, changes } = f.create("filter-range");
  range.setRange({ from: "2026-11-01", through: "2026-11-05" });
  for (const close of [() => host.fire("keydown", { key: "Escape" }), () => range.trigger.fire("click")]) {
    await range.open();
    range.days.querySelector('[data-date="2026-11-02"]').fire("click");
    close();
    assert.equal(range.expanded, false); assert.equal(range.pendingRange, null);
    assert.deepEqual([range.from, range.through], ["2026-11-01", "2026-11-05"]);
    assert.equal(changes(), 0);
  }
});

test("All time is a pending choice and Confirm notifies once only for a changed committed value", async () => {
  const f = fixture(), { host, range, changes, commits } = f.create("filter-range");
  range.setRange({ from: "2026-11-01", through: "2026-11-05" });
  await range.open(); host.querySelector(".calendar-clear").fire("click");
  assert.equal(range.confirmButton.disabled, false);
  assert.deepEqual([range.from, range.through], ["2026-11-01", "2026-11-05"]);
  assert.equal(changes(), 0);
  range.close();
  assert.deepEqual([range.from, range.through], ["2026-11-01", "2026-11-05"]);
  await range.open(); host.querySelector(".calendar-clear").fire("click"); range.confirmButton.fire("click");
  assert.deepEqual(commits, [{ from: "", through: "" }]);
  assert.equal(range.trigger.dataset.selected, "false");
  range.confirmButton.fire("click"); assert.equal(changes(), 1, "a second click after closing cannot recommit");
  await range.open(); range.confirmButton.fire("click");
  assert.equal(changes(), 1, "confirming an unchanged range just closes the calendar");
});

test("silent external restore replaces an open pending draft without emitting a selection", async () => {
  const { create } = fixture(), { range, changes } = create("export-range");
  range.setRange({ from: "2026-11-01", through: "2026-11-05" }); await range.open();
  range.days.querySelector('[data-date="2026-11-02"]').fire("click");
  range.setRange({ from: "2026-10-01", through: "2026-10-03" });
  assert.deepEqual(range.pendingRange, { from: "2026-10-01", through: "2026-10-03" });
  assert.equal(range.month, "2026-10-01"); assert.equal(range.confirmButton.disabled, false);
  range.reset();
  assert.deepEqual(range.pendingRange, { from: "", through: "" });
  range.confirmButton.fire("click"); assert.equal(changes(), 0);
});

test("optional open-state notifications track real transitions and unchanged Confirm closes", async () => {
  const { create } = fixture(), { range, changes, transitions } = create("filter-range", { observeOpen: true });
  assert.deepEqual(transitions, []); range.close(); assert.deepEqual(transitions, []);
  await range.open(); await range.open(); assert.deepEqual(transitions, [true]);
  range.close(); range.close(); assert.deepEqual(transitions, [true, false]);
  await range.open(); range.confirmButton.fire("click");
  assert.deepEqual(transitions, [true, false, true, false]);
  assert.equal(changes(), 0);
});

test("date labels stay inside a dedicated span and calendar focus never requests parent scrolling", async () => {
  const { create } = fixture(), { range } = create("filter-range");
  range.setRange({ from: "2026-11-01", through: "2026-11-05" });
  assert.equal(range.trigger.children.length, 1);
  assert.equal(range.triggerLabel.tag, "span");
  assert.equal(range.triggerLabel.textContent, range.summary());
  assert.ok(range.trigger.getAttribute("aria-label").endsWith(range.summary()));
  assert.equal(range.panel.getAttribute("role"), "dialog");
  assert.equal(range.panel.getAttribute("aria-label"), messages.en.exportRangeLabel);
  await range.open();
  range.days.querySelector('[data-date="2026-11-02"]').fire("click");
  assert.deepEqual(range.days.querySelector('[data-date="2026-11-02"]').focusOptions, { preventScroll: true });
  range.close(true);
  assert.deepEqual(range.trigger.focusOptions, { preventScroll: true });
});

test("a calendar reopened during its close stays visible and keeps the new pending draft", async () => {
  const { create } = fixture(), { range } = create("filter-range");
  range.setRange({ from: "2026-11-01", through: "2026-11-05" });
  await range.open();
  range.close();
  await range.open();
  await Promise.resolve();
  assert.equal(range.expanded, true); assert.equal(range.panel.hidden, false);
  assert.deepEqual(range.pendingRange, { from: "2026-11-01", through: "2026-11-05" });
});

test("Escape after choosing a day closes only the calendar and restores trigger focus", async () => {
  const f = fixture(), { host, range, changes } = f.create("filter-range");
  range.setRange({ from: "2026-11-01", through: "2026-11-05" });
  await range.open();
  range.days.querySelector('[data-date="2026-11-02"]').fire("click");
  assert.equal(f.document.activeElement, range.days.querySelector('[data-date="2026-11-02"]'));
  let prevented = false, stopped = false;
  host.fire("keydown", { key: "Escape", preventDefault() { prevented = true; }, stopPropagation() { stopped = true; } });
  assert.equal(prevented, true); assert.equal(stopped, true, "Escape cannot bubble to the enclosing modal");
  assert.equal(range.expanded, false); assert.equal(f.document.activeElement, range.trigger);
  assert.deepEqual(range.trigger.focusOptions, { preventScroll: true });
  assert.deepEqual([range.from, range.through], ["2026-11-01", "2026-11-05"]);
  assert.equal(changes(), 0);
});

test("Export and Filters disable future days and stop month and keyboard navigation at local today", async () => {
  const { create, document } = fixture();
  assert.equal(localDate(), "2026-11-28");
  for (const id of ["export-range", "filter-range"]) {
    const { host, range, changes } = create(id);
    await range.open();
    const today = range.days.querySelector('[data-date="2026-11-28"]');
    const tomorrow = range.days.querySelector('[data-date="2026-11-29"]');
    assert.equal(today.disabled, false);
    assert.equal(today.tabIndex, 0);
    assert.equal(tomorrow.disabled, true);
    assert.equal(tomorrow.tabIndex, -1);
    assert.equal(host.querySelector(".calendar-next").disabled, true);
    tomorrow.fire("click");
    assert.deepEqual(range.pendingRange, { from: "", through: "" }, "future clicks cannot create a draft, even when dispatched directly");
    range.changeMonth(1);
    range.changeMonth(12);
    assert.equal(range.month, "2026-11-28");
    for (const key of ["ArrowRight", "ArrowDown", "End"]) {
      range.days.fire("keydown", { target: range.days.querySelector('[data-date="2026-11-28"]'), key });
      assert.equal(range.month, "2026-11-28");
      assert.equal(document.activeElement.dataset.date, "2026-11-28");
    }
    range.changeMonth(-1);
    assert.equal(host.querySelector(".calendar-next").disabled, false, "past months retain forward navigation");
    range.changeMonth(1);
    assert.equal(range.month, "2026-11-01");
    assert.equal(host.querySelector(".calendar-next").disabled, true);
    range.days.querySelector('[data-date="2026-11-28"]').fire("click");
    range.days.querySelector('[data-date="2026-11-28"]').fire("click");
    range.confirm();
    assert.deepEqual([range.from, range.through], ["2026-11-28", "2026-11-28"], "today remains a valid inclusive endpoint");
    assert.equal(changes(), 1);
  }
});

test("restored future ranges are capped at today without emitting a user selection", async () => {
  const { create } = fixture(), { range, changes } = create("filter-range");
  range.setRange({ from: "2026-11-13", through: "2027-12-10" });
  assert.deepEqual([range.from, range.through], ["2026-11-13", "2026-11-28"]);
  assert.ok(range.summary().endsWith(range.dayLabel("2026-11-28")));
  await range.open();
  range.setRange({ from: "2027-01-01", through: "2027-01-08" });
  assert.deepEqual(range.pendingRange, { from: "2026-11-28", through: "2026-11-28" });
  assert.equal(range.month, "2026-11-28");
  range.confirm();
  assert.equal(changes(), 0, "clamping a restore does not pretend the user changed a date");
  range.from = "2027-01-01"; range.through = "2027-01-08";
  await range.open();
  assert.deepEqual([range.from, range.through], ["2026-11-28", "2026-11-28"], "opening also repairs stale public values");
});

test("confirmation rejects future pending dates even if they bypass day controls", async () => {
  const { create } = fixture(), { range, changes } = create("export-range");
  await range.open();
  for (const pending of [
    { from: "2026-11-13", through: "2026-11-29" },
    { from: "2027-01-01", through: "2027-01-02" },
  ]) {
    range.pendingRange = pending;
    range.render();
    assert.equal(range.confirmButton.disabled, true);
    range.confirm();
    assert.equal(range.expanded, true);
    assert.deepEqual([range.from, range.through], ["", ""]);
  }
  assert.equal(changes(), 0);
});

test("the date ceiling follows the local day after midnight without reconstructing the calendar", async (t) => {
  const { create } = fixture(), { range } = create("export-range");
  await range.open();
  assert.equal(range.days.querySelector('[data-date="2026-11-29"]').disabled, true);
  t.mock.timers.setTime(new Date(2026, 10, 29, 0, 1).getTime());
  range.render();
  assert.equal(localDate(), "2026-11-29");
  assert.equal(range.days.querySelector('[data-date="2026-11-29"]').disabled, false);
  assert.equal(range.days.querySelector('[data-date="2026-11-30"]').disabled, true);
});

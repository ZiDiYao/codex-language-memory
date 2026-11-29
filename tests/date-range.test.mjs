import assert from "node:assert/strict";
import test from "node:test";
import { messages } from "../web/i18n.js";
import { localDate } from "../web/export-model.js";

globalThis.matchMedia ??= () => ({ matches: true, addEventListener() {}, removeEventListener() {} });
globalThis.getComputedStyle ??= () => ({ opacity: "1", transform: "none" });
const { DateRange } = await import("../web/date-range.js");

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
  focus() { this.ownerDocument.activeElement = this; }
}

function fixture() {
  const events = new Map();
  const document = { activeElement: null, createElement: (tag) => new Element(document, tag),
    addEventListener(type, listener) { if (!events.has(type)) events.set(type, []); events.get(type).push(listener); },
    fire(type, event) { for (const listener of events.get(type) ?? []) listener(event); } };
  globalThis.document = document;
  let locale = "en";
  const create = (id) => {
    const host = new Element(document); host.id = id;
    let changes = 0;
    const range = new DateRange(host, { t: (key) => messages[locale][key], getLocale: () => locale, onChange: () => changes++ });
    return { host, range, changes: () => changes };
  };
  return { document, create, locale: (value) => { locale = value; } };
}

test("Export and Filters calendars have separate accessible targets and independent selections", () => {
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
  filtered.range.days.querySelector('[data-date="2026-11-04"]').fire("click");
  assert.deepEqual([exported.range.from, exported.range.through], ["2026-11-01", "2026-11-05"]);
  assert.deepEqual([filtered.range.from, filtered.range.through], ["2026-11-04", ""]);
  assert.equal(exported.changes(), 0); assert.equal(filtered.changes(), 1);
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
  assert.equal(range.endpoint, "start");
  assert.equal(range.trigger.textContent, `${range.dayLabel("2026-11-01")} – ${range.dayLabel("2026-11-08")}`);
  range.reset();
  assert.deepEqual([range.from, range.through, range.endpoint, range.month], ["", "", "start", localDate()]);
  assert.equal(range.trigger.textContent, messages.en.exportAllTime);
  assert.equal(changes(), 0, "restoring/resetting does not pretend the user selected a date");
});

test("through-only historical filters remain visible and open at their selected month", async () => {
  const { create } = fixture(), { range } = create("filter-range");
  range.setRange({ through: "2024-02-29" });
  assert.equal(range.summary(), `${messages.en.exportBeginning} – ${range.dayLabel("2024-02-29")}`);
  assert.notEqual(range.summary(), messages.en.exportAllTime);
  await range.open();
  assert.equal(range.month, "2024-02-29"); assert.equal(range.endpoint, "start");
  range.host.querySelector('[data-endpoint="start"]').fire("click");
  assert.equal(range.month, "2024-02-29", "choosing the empty From endpoint retains the restored range month");
  assert.equal(range.trigger.getAttribute("aria-expanded"), "true");
  range.close(); await Promise.resolve();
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
  assert.deepEqual([range.from, range.through], ["2026-11-02", "2026-11-04"]);
  assert.equal(changes(), 2);
  f.document.fire("click", { target: range.trigger });
  assert.equal(range.expanded, true, "contained targets still work without composedPath");
  const outside = new Element(f.document);
  f.document.fire("click", { target: outside, composedPath: () => [outside, f.document] });
  assert.equal(range.expanded, false, "a genuine outside click closes the calendar");
});

test("locale relabeling changes dates without changing either range or Export receipt metadata", () => {
  const f = fixture(), { range, changes } = f.create("export-range");
  range.setRange({ from: "2026-11-01", through: "2026-11-08" }); range.marker = "2026-11-05"; range.render();
  const before = range.summary(), id = range.panel.id;
  f.locale("fr"); range.render();
  assert.notEqual(range.summary(), before);
  assert.deepEqual([range.from, range.through, range.marker, range.panel.id], ["2026-11-01", "2026-11-08", "2026-11-05", id]);
  assert.equal(range.trigger.getAttribute("aria-label"), `${messages.fr.exportRangeLabel}: ${range.summary()}`);
  assert.equal(changes(), 0);
});

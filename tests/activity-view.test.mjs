import assert from "node:assert/strict";
import test from "node:test";
import { readFile } from "node:fs/promises";
import { ActivityController } from "../web/activity.js";
globalThis.matchMedia ??= () => ({ matches: true, addEventListener() {}, removeEventListener() {} });
globalThis.getComputedStyle ??= () => ({ opacity: "1", transform: "none" });
const { activityCalendar, activityText, createActivityView } = await import("../web/activity-view.js");

function fixture(end = "2026-11-24") {
  const endAt = Date.parse(`${end}T00:00:00Z`), startAt = endAt - 181 * 86400000;
  const days = Array.from({ length: 182 }, (_, index) => ({
    date: new Date(startAt + index * 86400000).toISOString().slice(0, 10),
    learning_count: 0, interaction_count: 0, score: 0, level: 0,
  }));
  return { timezone: "America/Toronto", start_date: days[0].date, end_date: end, days,
    weights: { learning: .7, interaction: .3 }, targets: { learning: 5, interaction: 10 } };
}

function annual(year = 2026, today = "2026-11-24") {
  const start = Date.UTC(year, 0, 1), end = Date.UTC(year, 11, 31);
  const days = Array.from({ length: (end - start) / 86400000 + 1 }, (_, index) => ({
    date: new Date(start + index * 86400000).toISOString().slice(0, 10), learning_count: 0, interaction_count: 0, score: 0, level: 0,
  }));
  return { timezone: "America/Toronto", year, today, available_years: [2026, 2025, 2024],
    start_date: days[0].date, end_date: days.at(-1).date, days };
}

test("annual calendars cover Jan-Dec, leap years and 53 or54 complete week columns without inventing future activity", () => {
  const leap = activityCalendar(annual(2024));
  assert.equal(leap.days.length, 366);
  assert.equal(leap.days.find((day) => day.date === "2024-02-29").future, false);
  assert.equal(leap.months.length, 12);
  assert.equal(leap.columns, 53);
  const longYear = annual(2000, "2026-11-24");
  assert.equal(activityCalendar(longYear).columns, 54);
  const current = activityCalendar(annual());
  assert.equal(current.days.length, 365);
  assert.equal(current.days.find((day) => day.date === "2026-11-25").future, true);
  assert.equal(current.days.find((day) => day.date === "2026-11-24").future, false);
  const invalid = annual(); invalid.days.at(-1).interaction_count = 1;
  assert.throws(() => activityCalendar(invalid), /future/);
});

test("calendar uses 182 real local dates across DST and pads only partial weeks", () => {
  const data = fixture();
  data.days.at(-1).learning_count = 5;
  data.days.at(-1).interaction_count = 10;
  data.days.at(-1).score = 100;
  data.days.at(-1).level = 4;
  const view = activityCalendar(data);
  assert.equal(view.days.length, 182);
  assert.equal(view.days.find((day) => day.date === "2026-11-01").date, "2026-11-01");
  assert.equal(view.cells.length % 7, 0);
  assert.equal(view.cells.filter(Boolean).length, 182);
  assert.equal(view.columns, 27);
  assert.deepEqual(view.totals, { learning: 5, quiz: 0, interaction: 10, active: 1 });
  assert.equal(view.days[0].date, data.start_date);
  assert.equal(view.days.at(-1).date, data.end_date);
});

test("calendar colors use prior-year context and preceding learning counts while raw activity stays unchanged", () => {
  const data = annual(2026, "2026-01-03");
  data.baseline_days = [{ date: "2025-12-31", learning_count: 5 }];
  Object.assign(data.days[0], { learning_count: 7, interaction_count: 3, score: 79, level: 4 });
  Object.assign(data.days[1], { learning_count: 5, score: 70, level: 3 });
  Object.assign(data.days[2], { interaction_count: 12, score: 30, level: 2 });
  const original = structuredClone(data);
  const model = activityCalendar(data);
  assert.equal(model.days[0].baseline, 5, "January uses the preceding December rather than inventing a new target");
  assert.equal(model.days[0].level, 4, "seven encounters is above a five-per-learning-day baseline");
  assert.equal(model.days[1].baseline, 6, "the next day includes the previous in-year learning day");
  assert.equal(model.days[1].level, 2);
  assert.equal(model.days[2].level, 0, "interactions alone do not color a learning-count heatmap");
  assert.deepEqual(model.totals, { learning: 12, quiz: 0, interaction: 15, active: 3 }, "context is excluded from visible-period totals");
  for (let index = 0; index < data.days.length; index++) {
    for (const field of ["learning_count", "interaction_count", "score"])
      assert.equal(model.days[index][field], data.days[index][field]);
  }
  assert.deepEqual(data, original, "relative colors do not rewrite the API response");
  const { root, node } = dom();
  createActivityView(root).render(data);
  const cells = node("grid").querySelectorAll("[data-activity-date]");
  assert.deepEqual(cells.slice(0, 3).map((cell) => cell.dataset.level), ["4", "2", "0"]);
  assert.match(cells[2].attributes.get("aria-label"), /0 word\/phrase encounters.*12 interactions/);
  assert.doesNotMatch(cells[2].attributes.get("aria-label"), /30\/100/);
  assert.equal(cells[2].disabled, false, "an interaction-only completed day remains available for details");
  assert.deepEqual(data, original);
  const higherBaseline = annual(2026, "2026-01-01");
  higherBaseline.baseline_days = [{ date: "2025-12-31", learning_count: 30 }];
  Object.assign(higherBaseline.days[0], { learning_count: 5, score: 70, level: 3 });
  assert.equal(activityCalendar(higherBaseline).days[0].level, 1, "five encounters is light for a thirty-per-learning-day baseline");
});

test("calendar rejects malformed or out-of-range baseline evidence before it can affect colors", () => {
  for (const history of [
    {}, "invalid", Array.from({ length: 31 }, () => ({ date: "2025-12-31", learning_count: 5 })),
    [null], [{ date: "2025-02-30", learning_count: 5 }],
    [{ date: "2025-12-01", learning_count: 5 }], [{ date: "2026-01-01", learning_count: 5 }],
    [{ date: "2025-12-31", learning_count: -1 }], [{ date: "2025-12-31", learning_count: 1.5 }],
    [{ date: "2025-12-31", learning_count: NaN }], [{ date: "2025-12-31", learning_count: Number.MAX_SAFE_INTEGER + 1 }],
    [{ date: "2025-12-31" }],
    [{ date: "2025-12-31", learning_count: 5 }, { date: "2025-12-31", learning_count: 30 }],
  ]) {
    assert.throws(() => activityCalendar({ ...annual(), baseline_days: history }), TypeError);
  }
  const earliest = { ...annual(2026, "2026-01-01"), baseline_days: [{ date: "2025-12-02", learning_count: 5 }] };
  Object.assign(earliest.days[0], { learning_count: 7, score: 70, level: 3 });
  assert.equal(activityCalendar(earliest).days[0].level, 4, "the thirtieth preceding calendar day is included");
});

test("malformed, duplicate, incomplete and impossible dates cannot become invented activity", () => {
  for (const change of [
    (d) => d.days.pop(), (d) => { d.days[1] = d.days[0]; },
    (d) => { d.days[0].date = "2026-02-30"; }, (d) => { d.end_date = "2026-11-25"; },
    (d) => { d.days[0].learning_count = -1; }, (d) => { d.days[0].level = 5; },
    (d) => { d.days[0].score = NaN; }, (d) => { d.timezone = "unknown/timezone"; },
  ]) {
    const data = fixture(); change(data);
    assert.throws(() => activityCalendar(data));
  }
});

class Element {
  constructor(document) {
    this.ownerDocument = document; this.children = []; this.dataset = {}; this.attributes = new Map(); this.events = new Map();
    const classes = new Set();
    this.style = { setProperty() {} };
    this.classList = { toggle(key, value) { if (value ?? !classes.has(key)) classes.add(key); else classes.delete(key); },
      add(key) { classes.add(key); }, contains(key) { return classes.has(key); } };
    this.textContent = "";
  }
  append(...nodes) { for (const node of nodes) {
    if (node.fragment) this.append(...node.children);
    else { this.children.push(node); node.parentElement = this; }
  } }
  replaceChildren(...nodes) { for (const child of this.children) child.parentElement = null; this.children = []; this.append(...nodes); }
  setAttribute(key, value) { this.attributes.set(key, value); }
  addEventListener(type, handler) { this.events.set(type, handler); }
  matches(selector) {
    const attribute = selector.match(/^\[([\w-]+)="([^"]+)"\]$/);
    if (attribute && !attribute[1].startsWith("data-")) return this.attributes.get(attribute[1]) === attribute[2];
    const match = selector.match(/^\[data-([\w-]+)(?:="([^"]+)")?\]$/);
    const key = match?.[1].replace(/-([a-z])/g, (_, letter) => letter.toUpperCase());
    return Boolean(match && this.dataset[key] !== undefined && (match[2] === undefined || this.dataset[key] === match[2]));
  }
  querySelectorAll(selector) { return this.children.flatMap((child) => [...(child.matches(selector) ? [child] : []), ...child.querySelectorAll(selector)]); }
  querySelector(selector) { return this.querySelectorAll(selector)[0] || null; }
  closest(selector) { return this.matches(selector) ? this : this.parentElement?.closest(selector); }
  contains(node) { return Boolean(node && (node === this || this.children.some((child) => child.contains(node)))); }
  focus() { this.ownerDocument.activeElement = this; }
  fire(type, target = this, fields = {}) { this.events.get(type)?.({ target, preventDefault() {}, ...fields }); }
}
function dom() {
  const document = { activeElement: null, addEventListener() {}, createElement: () => new Element(document),
    createDocumentFragment: () => Object.assign(new Element(document), { fragment: true }) };
  globalThis.document = document;
  const root = new Element(document);
  for (const name of ["grid", "calendar", "range", "status", "detail", "months", "year", "legend", "summary", "total-records", "current-streak", "completed-quizzes"]) {
    const key = ("activity-" + name).replace(/-([a-z])/g, (_, letter) => letter.toUpperCase());
    root.append(Object.assign(new Element(document), { dataset: { [key]: "" } }));
  }
  root.append(Object.assign(new Element(document), { dataset: { activityAction: "retry" } }));
  const node = (name) => root.querySelector(`[data-activity-${name}]`);
  const yearButton = () => node("year").children[0];
  const yearList = () => node("year").children[1];
  return { root, node, document, yearButton, yearList };
}

test("hidden Profile preparation builds real statistics and calendar once, then first open reuses them without loading", async () => {
  const { root, node } = dom();
  let language = "en", reads = 0, replacements = 0;
  const replace = node("grid").replaceChildren.bind(node("grid"));
  node("grid").replaceChildren = (...children) => { replacements++; replace(...children); };
  const snapshot = { ...annual(), summary: { total_records: 12, current_streak: 3, active_learning_days: 8, completed_quizzes: 2 } };
  const view = createActivityView(root, { getLanguage: () => language });
  const busy = [];
  const controller = new ActivityController({ request: async (action) => { assert.equal(action, "activity/read"); reads++; return snapshot; },
    timezone: () => "America/Toronto", now: () => Date.parse("2026-11-24T20:00:00Z"),
    onData: (data) => view.render(data), onLoading: (value) => { busy.push(value); view.loading(value); }, onClear: (options) => view.clear(options) });
  await controller.prefetch();
  const cells = [...node("grid").children];
  assert.equal(node("grid").querySelectorAll("[data-activity-date]").length, 365);
  assert.equal(node("total-records").textContent, "12");
  assert.equal(controller.opened, false);
  const opening = controller.open();
  assert.deepEqual(node("grid").children, cells);
  assert.equal(replacements, 1, "a prepared profile click performs no 365-cell DOM reconstruction");
  assert.equal(await opening, true);
  assert.equal(reads, 1);
  assert.deepEqual(busy, []);
  assert.equal(root.attributes.get("aria-busy"), "false");
  controller.close();
  language = "zh";
  controller.relabel();
  assert.equal(replacements, 2, "a locale change prepares new accessible day labels while still hidden");
  assert.notEqual(node("grid").children[0], cells[0]);
  await controller.open();
  assert.equal(replacements, 2);
  view.loading();
  assert.equal(node("summary").attributes.get("aria-busy"), "true");
  view.render(snapshot);
  assert.equal(node("summary").attributes.get("aria-busy"), "false");
  assert.equal(replacements, 2, "settling a cached summary does not reconstruct its calendar");
  controller.invalidate();
  assert.equal(node("grid").children.length, 0);
  assert.equal(node("total-records").textContent, "—");
  await controller.prefetch();
  assert.equal(node("grid").querySelectorAll("[data-activity-date]").length, 365,
    "account clearing invalidates view memoization even if a fixture returns the same object");
});

test("real zero days, localized details, keyboard navigation and account clearing stay accessible", () => {
  const { root, node, document } = dom();
  let language = "en";
  const view = createActivityView(root, { getLanguage: () => language });
  view.loading();
  assert.equal(root.attributes.get("aria-busy"), "true");
  const data = fixture();
  view.render(data);
  const cells = node("grid").querySelectorAll("[data-activity-date]");
  assert.equal(cells.length, 182);
  assert.equal(cells.filter((cell) => cell.tabIndex === 0).length, 1);
  assert.equal(cells.at(-1).tabIndex, 0);
  assert.match(cells.at(-1).attributes.get("aria-label"), /Nov 24, 2026.*0 word\/phrase encounters.*0 interactions/);
  assert.doesNotMatch(cells.at(-1).attributes.get("aria-label"), /\/100/);
  assert.equal(node("status").textContent, "Only the available recent period is shown.");
  node("grid").fire("keydown", cells.at(-1), { key: "ArrowLeft" });
  assert.equal(document.activeElement.dataset.activityDate, "2026-11-17");
  assert.match(node("detail").textContent, /Nov 17, 2026/);
  language = "zh";
  view.render(data);
  assert.match(node("detail").textContent, /2026年11月17日/);
  assert.equal(document.activeElement.dataset.activityDate, "2026-11-17", "relabel preserves focused date");
  view.error(new Error("private provider detail"));
  assert.doesNotMatch(node("status").textContent, /private/);
  assert.equal(root.querySelector('[data-activity-action="retry"]').hidden, false);
  view.loading(false);
  assert.match(node("status").textContent, /无法读取/);
  view.clear();
  assert.equal(node("grid").children.length, 0);
  assert.equal(node("calendar").hidden, true);
  assert.equal(node("detail").title, node("detail").textContent);
});

test("annual view labels months, disables future cells and selects years without losing navigation on errors", () => {
  const { root, node, document, yearButton, yearList } = dom();
  const years = [];
  const view = createActivityView(root, { onYearChange: (year) => years.push(year) });
  view.render(annual());
  assert.equal(node("months").children.length, 12);
  assert.equal(node("months").children[0].children[0].textContent, "Jan");
  assert.equal(node("months").children.at(-1).children[0].textContent, "Dec");
  assert.equal(yearButton().children[0].textContent, "2026");
  assert.equal(yearButton().disabled, false);
  assert.equal(node("range").hidden, true, "annual navigation does not waste a row on the old rolling range");
  const cells = node("grid").querySelectorAll("[data-activity-date]");
  const today = cells.find((cell) => cell.dataset.activityDate === "2026-11-24");
  const future = cells.find((cell) => cell.dataset.activityDate === "2026-11-25");
  assert.equal(future.disabled, true);
  assert.match(future.title, /Future date/);
  assert.equal(today.tabIndex, 0);
  today.focus();
  node("grid").fire("keydown", today, { key: "End" });
  assert.equal(document.activeElement, today, "End skips all future cells");
  yearList().children[2].fire("click");
  assert.deepEqual(years, [2024]);
  view.clear({ preserveYears: true, year: 2024 });
  view.error(new Error("unavailable"));
  assert.equal(node("grid").children.length, 0);
  assert.equal(yearList().children.length, 3);
  assert.equal(yearButton().disabled, false);
  view.clear();
  assert.equal(yearList().children.length, 0, "account clearing drops previous tenant year choices");
  assert.equal(yearButton().disabled, true);
});

test("pointer departure restores the baseline hint or keyboard-focused day and future cells cannot replace details", () => {
  const { root, node, document } = dom();
  const view = createActivityView(root);
  view.render(annual());
  const hint = activityText("en", "activitySelectDay");
  const cells = node("grid").querySelectorAll("[data-activity-date]");
  const focused = cells.find((cell) => cell.dataset.activityDate === "2026-11-23");
  const hovered = cells.find((cell) => cell.dataset.activityDate === "2026-11-24");
  const future = cells.find((cell) => cell.dataset.activityDate === "2026-11-25");
  node("grid").fire("pointerover", hovered);
  assert.equal(node("detail").textContent, hovered.title);
  node("grid").fire("pointerleave");
  assert.equal(node("detail").textContent, hint);
  assert.equal(node("detail").title, hint);
  focused.focus();
  node("grid").fire("focusin", focused);
  node("grid").fire("pointerover", hovered);
  assert.equal(node("detail").textContent, hovered.title);
  node("grid").fire("pointerleave");
  assert.equal(node("detail").textContent, focused.title, "hovering cannot erase keyboard context");
  node("grid").fire("pointerover", future);
  assert.equal(node("detail").textContent, focused.title, "disabled future dates do not show a live activity detail");
  assert.equal(document.activeElement, focused);
  assert.equal(future.tabIndex, -1);
  node("grid").fire("focusout", focused, { relatedTarget: node("year") });
  document.activeElement = node("year");
  assert.equal(node("detail").textContent, hint);
  node("grid").fire("pointerover", future);
  node("grid").fire("pointerleave");
  assert.equal(node("detail").textContent, hint);
  assert.equal(node("detail").title, hint);
});

test("a malformed baseline refresh keeps the last valid calendar and offers retry", () => {
  const { root, node } = dom();
  const view = createActivityView(root);
  view.render(annual());
  const cells = [...node("grid").children];
  view.render({ ...annual(), baseline_days: [{ date: "2026-01-01", learning_count: 100 }] });
  assert.deepEqual(node("grid").children, cells);
  assert.equal(node("calendar").hidden, false);
  assert.equal(root.attributes.get("aria-busy"), "false");
  assert.equal(node("status").textContent, activityText("en", "activityError"));
  assert.equal(root.querySelector('[data-activity-action="retry"]').hidden, false);
});

test("reopening retains the calendar while refresh announcements stay out of its layout", () => {
  const { root, node } = dom();
  const view = createActivityView(root);
  view.loading();
  assert.equal(node("status").classList.contains("sr-only"), false);
  const data = annual();
  data.days[0] = { ...data.days[0], learning_count: 1, score: 14, level: 1 };
  view.render(data);
  const cells = [...node("grid").children];
  view.loading();
  assert.equal(node("calendar").hidden, false);
  assert.deepEqual(node("grid").children, cells);
  assert.equal(node("status").textContent, "Updating activity…");
  assert.equal(node("status").classList.contains("sr-only"), true);
  view.render(data);
  assert.equal(node("status").hidden, true);
  view.loading();
  view.error(new Error("unavailable"));
  assert.equal(node("calendar").hidden, false);
  assert.equal(node("status").hidden, false);
  assert.equal(node("status").classList.contains("sr-only"), false, "a failed refresh still has a visible retry message");
});

test("a retained historical selection can still return to current year if its last record was deleted", () => {
  const { root, yearButton, yearList } = dom();
  const view = createActivityView(root);
  view.render({ ...annual(2024), available_years: [2026] });
  assert.equal(yearList().children.length, 2);
  assert.equal(yearButton().disabled, false);
});

test("a single available year opens a real menu, closes without reloading and clears safely", async () => {
  const { root, yearButton, yearList, document } = dom();
  const changes = [];
  const view = createActivityView(root, { onYearChange: (year) => changes.push(year) });
  assert.equal(yearButton().disabled, true);
  view.render({ ...annual(), available_years: [2026] });
  assert.equal(yearButton().disabled, false);
  yearButton().fire("click");
  assert.equal(yearButton().attributes.get("aria-expanded"), "true");
  assert.equal(yearList().hidden, false);
  assert.equal(yearList().children.length, 1);
  assert.equal(yearList().children[0].children[0].textContent, "2026");
  assert.equal(document.activeElement, yearList().children[0]);
  yearList().children[0].fire("click");
  await Promise.resolve();
  assert.equal(yearButton().attributes.get("aria-expanded"), "false");
  assert.deepEqual(changes, [], "choosing the current year does not fetch it again");
  yearButton().fire("keydown", yearButton(), { key: "ArrowDown" });
  assert.equal(yearButton().attributes.get("aria-expanded"), "true");
  view.loading();
  assert.equal(yearButton().disabled, true);
  assert.equal(yearButton().attributes.get("aria-expanded"), "false");
  view.loading(false);
  yearButton().fire("click");
  view.clear();
  assert.equal(yearButton().attributes.get("aria-expanded"), "false");
  assert.equal(yearList().children.length, 0);
});

test("profile fits its content and settings retains a bounded shell with an internal scrolling body", async () => {
  const css = await readFile(new URL("../web/style.css", import.meta.url), "utf8");
  const html = await readFile(new URL("../web/index.html", import.meta.url), "utf8");
  assert.match(css, /\bdialog\s*\{[^}]*width: min\(560px[^}]*max-height: min\(650px/s);
  assert.match(css, /#settings-dialog\s*\{[^}]*height: min\(650px/s);
  assert.match(css, /\.profile-dialog\s*\{[^}]*height: fit-content/s);
  assert.match(css, /\.dialog-body\s*\{[^}]*overflow-y: auto/s);
  for (const id of ["local-profile-dialog", "settings-dialog"])
    assert.match(html.match(new RegExp(`<dialog id="${id}"[\\s\\S]*?<\\/dialog>`))[0], /class="dialog-body"/);
  for (const language of ["en", "zh", "ja", "ko", "fr", "es"]) {
    const detail = activityText(language, "activityDayDetail", { date: "date", learning: 1, interactions: 2 });
    assert.match(detail, /date/);
    assert.match(detail, /1/);
    assert.match(detail, /2/);
    assert.doesNotMatch(detail, /activityDayDetail|\/100|\{\w+\}/);
  }
});

test("profile lifetime statistics survive year changes but clear on account changes and missing summaries stay unavailable", () => {
  const { root, node } = dom();
  let language = "en";
  const view = createActivityView(root, { getLanguage: () => language });
  view.loading();
  assert.equal(node("total-records").textContent, "…");
  view.error(new Error("unavailable"));
  assert.equal(node("total-records").textContent, "—");
  const summary = { total_records: 1234, current_streak: 7, active_learning_days: 20, completed_quizzes: 4 };
  view.render({ ...annual(), summary });
  assert.equal(node("total-records").textContent, "1,234");
  assert.equal(node("current-streak").textContent, "7");
  assert.equal(node("current-streak").title, "7 days");
  assert.equal(node("completed-quizzes").textContent, "4");
  view.clear({ preserveYears: true, year: 2024 });
  view.loading();
  assert.equal(node("total-records").textContent, "1,234", "choosing a heatmap year does not replace lifetime numbers with a loading row");
  view.render({ ...annual(2024), summary });
  assert.equal(node("completed-quizzes").textContent, "4");
  view.error(new Error("unavailable"));
  assert.equal(node("current-streak").textContent, "7");
  language = "zh";
  view.render({ ...annual(2024), summary });
  assert.equal(node("current-streak").title, "7 天");
  view.clear();
  for (const name of ["total-records", "current-streak", "completed-quizzes"]) assert.equal(node(name).textContent, "—");
  assert.equal(node("current-streak").title, "");
  view.render(annual());
  assert.equal(node("total-records").textContent, "—", "legacy servers never invent zero lifetime statistics");
  view.render({ ...annual(), summary: { total_records: 0, current_streak: 0, active_learning_days: 0, completed_quizzes: 0 } });
  assert.equal(node("total-records").textContent, "0", "reported zero is different from unavailable");
});

test("malformed lifetime statistics cannot replace the last valid profile snapshot", () => {
  const { root, node } = dom(), view = createActivityView(root);
  const summary = { total_records: 4, current_streak: 1, active_learning_days: 2, completed_quizzes: 1 };
  view.render({ ...annual(), summary });
  for (const invalid of [null, {}, { ...summary, total_records: -1 }, { ...summary, completed_quizzes: "1" }, { ...summary, current_streak: NaN }]) {
    assert.throws(() => activityCalendar({ ...annual(), summary: invalid }), /summary/);
    view.render({ ...annual(), summary: invalid });
    assert.equal(node("total-records").textContent, "4");
    assert.equal(node("status").textContent, activityText("en", "activityError"));
  }
});

test("actual quiz answers color activity while encounter and quiz counts remain separately reported", () => {
  const data = annual(2026, "2026-01-02");
  data.baseline_days = [{ date: "2025-12-31", learning_count: 0, quiz_count: 5 }];
  Object.assign(data.days[0], { learning_count: 0, quiz_count: 7, score: 70, level: 4 });
  Object.assign(data.days[1], { learning_count: 2, quiz_count: 3, score: 70, level: 3 });
  const original = structuredClone(data), model = activityCalendar(data);
  assert.equal(model.days[0].level, 4);
  assert.equal(model.days[0].learning_count, 0);
  assert.equal(model.days[0].quiz_count, 7);
  assert.deepEqual(model.totals, { learning: 2, quiz: 10, interaction: 0, active: 2 });
  assert.deepEqual(data, original);
  const { root, node } = dom();
  createActivityView(root).render(data);
  const label = node("grid").querySelector('[data-activity-date="2026-01-01"]').attributes.get("aria-label");
  assert.match(label, /0 word\/phrase encounters.*7 quiz answers.*0 interactions/);
  const future = structuredClone(data); future.days[2].quiz_count = 1;
  assert.throws(() => activityCalendar(future), /future/);
  for (const quiz_count of [-1, 1.5, NaN, null, "1"])
    assert.throws(() => activityCalendar({ ...data, baseline_days: [{ date: "2025-12-31", learning_count: 0, quiz_count }] }), TypeError);
  for (const language of ["en", "zh", "ja", "ko", "fr", "es"]) {
    const detail = activityText(language, "activityDayQuizDetail", { date: "date", learning: 0, quizzes: 7, interactions: 3 });
    assert.match(detail, /date/); assert.match(detail, /0/); assert.match(detail, /7/); assert.match(detail, /3/);
    assert.doesNotMatch(detail, /\{\w+\}/);
  }
});

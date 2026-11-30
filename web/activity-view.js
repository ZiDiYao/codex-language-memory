import { messages } from "./i18n.js";
import { Picker } from "./picker.js";
import { ACTIVITY_BASELINE_DAYS, relativeActivityDays } from "./activity-scale.js";

const DAY = 86400000;
function calendarDate(value) {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) throw new TypeError("Invalid activity date");
  const date = new Date(`${value}T00:00:00.000Z`);
  if (!Number.isFinite(date.getTime()) || date.toISOString().slice(0, 10) !== value) throw new TypeError("Invalid activity date");
  return date;
}
const count = (value) => Number.isSafeInteger(value) && value >= 0;

function activitySummary(value) {
  if (value === undefined) return null; // Earlier servers do not report lifetime statistics.
  if (!value || typeof value !== "object" || Array.isArray(value)
      || !["total_records", "current_streak", "active_learning_days", "completed_quizzes"].every((key) => count(value[key])))
    throw new TypeError("Invalid activity summary");
  return { total_records: value.total_records, current_streak: value.current_streak,
    active_learning_days: value.active_learning_days, completed_quizzes: value.completed_quizzes };
}

/** Calendar dates are already in the requested timezone. Never offset them again. */
export function activityCalendar(value) {
  if (!value || !Array.isArray(value.days)) throw new TypeError("Invalid activity period");
  const start = calendarDate(value.start_date), end = calendarDate(value.end_date);
  const annual = Number.isInteger(value.year);
  const today = calendarDate(value.today || (annual ? "" : value.end_date));
  const summary = activitySummary(value.summary);
  const year = annual ? value.year : end.getUTCFullYear();
  if (annual ? year < 1970 || year > today.getUTCFullYear() || value.start_date !== `${year}-01-01` || value.end_date !== `${year}-12-31`
    : value.year != null || end - start !== 181 * DAY) throw new TypeError("Invalid activity period");
  if (value.days.length !== (end - start) / DAY + 1) throw new TypeError("Invalid activity period");
  if (typeof value.timezone !== "string" || value.timezone.length > 80) throw new TypeError("Invalid activity timezone");
  new Intl.DateTimeFormat("en", { timeZone: value.timezone });
  const availableYears = annual ? value.available_years : [year];
  if (!Array.isArray(availableYears) || !availableYears.length || availableYears.some((item, index) =>
    !Number.isInteger(item) || item < 1970 || item > today.getUTCFullYear() || (index > 0 && item >= availableYears[index - 1])))
    throw new TypeError("Invalid activity years");
  const days = new Map();
  for (const day of value.days) {
    const date = calendarDate(day?.date);
    const quizzes = day.quiz_count === undefined ? 0 : day.quiz_count;
    if (date < start || date > end || days.has(day.date) || !count(day.learning_count) || !count(day.interaction_count) ||
        !count(quizzes) || !Number.isSafeInteger(day.learning_count + quizzes) ||
        !Number.isInteger(day.score) || day.score < 0 || day.score > 100 || !Number.isInteger(day.level) || day.level < 0 || day.level > 4)
      throw new TypeError("Invalid activity day");
    const future = date > today;
    if (future && (day.learning_count || quizzes || day.interaction_count || day.score || day.level)) throw new TypeError("Invalid future activity");
    days.set(day.date, { ...day, quiz_count: quizzes, future });
  }
  const ordered = [];
  for (let at = start.getTime(); at <= end.getTime(); at += DAY) {
    const day = days.get(new Date(at).toISOString().slice(0, 10));
    if (!day) throw new TypeError("Missing activity day");
    ordered.push(day);
  }
  const history = value.baseline_days ?? [];
  if (!Array.isArray(history) || history.length > ACTIVITY_BASELINE_DAYS || history.some((day) => {
    const date = calendarDate(day?.date);
    return date >= start || date < start - ACTIVITY_BASELINE_DAYS * DAY || date > today;
  })) throw new TypeError("Invalid activity baseline");
  const relativeDays = relativeActivityDays(ordered, today.toISOString().slice(0, 10), { history });
  const cells = [...Array(start.getUTCDay()).fill(null), ...relativeDays];
  while (cells.length % 7) cells.push(null);
  const months = [];
  for (const [index, day] of ordered.entries()) {
    if (index === 0 || day.date.endsWith("-01")) months.push({ date: day.date, column: Math.floor((start.getUTCDay() + index) / 7) });
  }
  return { start, end, today, year, annual, availableYears, months, timezone: value.timezone, days: relativeDays, cells, columns: cells.length / 7, summary,
    totals: ordered.filter((day) => !day.future).reduce((total, day) => ({ learning: total.learning + day.learning_count, quiz: total.quiz + day.quiz_count,
      interaction: total.interaction + day.interaction_count, active: total.active + Number(day.learning_count > 0 || day.quiz_count > 0 || day.interaction_count > 0) }),
    { learning: 0, quiz: 0, interaction: 0, active: 0 }) };
}

function localeFor(value) { return Object.hasOwn(messages, value) ? value : "en"; }
export function activityText(language, key, values = {}) {
  const locale = localeFor(language);
  return (messages[locale][key] || messages.en[key] || key).replace(/\{(\w+)\}/g, (_, name) => String(values[name] ?? ""));
}

/** One compact, accessible view for native, loopback and public-web profiles. */
export function createActivityView(root, { getLanguage = () => "en", onYearChange = () => {} } = {}) {
  if (!root) throw new TypeError("Activity view is missing");
  const $ = (name) => root.querySelector(`[data-activity-${name}]`);
  const grid = $("grid"), calendar = $("calendar"), range = $("range"), status = $("status"), detail = $("detail");
  const months = $("months"), yearHost = $("year"), legend = $("legend");
  const summaryRoot = $("summary");
  const stats = { total_records: $("total-records"), current_streak: $("current-streak"), completed_quizzes: $("completed-quizzes") };
  const retry = root.querySelector('[data-activity-action="retry"]');
  let model = null, summary = null, labels = new Map(), yearChoices = [], annualNavigation = false;
  let renderedValue = null, renderedLocale = null;
  const text = (key, values) => activityText(getLanguage(), key, values);
  const number = (value) => new Intl.NumberFormat(localeFor(getLanguage())).format(value);
  const dateLabel = (value) => new Intl.DateTimeFormat(localeFor(getLanguage()), { dateStyle: "medium", timeZone: "UTC" }).format(calendarDate(value));
  function renderSummary(loading = false) {
    summaryRoot?.setAttribute("aria-busy", String(loading));
    for (const [key, node] of Object.entries(stats)) {
      if (!node) continue;
      node.textContent = summary ? number(summary[key]) : loading ? "…" : "—";
      node.title = key === "current_streak" && summary
        ? text(summary.current_streak === 1 ? "profileStreakDay" : "profileStreakDays", { count: number(summary.current_streak) }) : "";
      if (key === "current_streak") node.setAttribute("aria-label", node.title || node.textContent);
    }
  }
  const yearPicker = yearHost ? new Picker(yearHost, {
    label: text("activityYear"),
    onChange: (value) => { if (Number(value) !== model?.year) onYearChange(Number(value)); },
  }) : null;
  root.closest("dialog")?.addEventListener("close", () => yearPicker?.close());
  const busy = (value) => {
    root.setAttribute("aria-busy", String(value));
    if (value) yearPicker?.close();
    if (yearPicker) yearPicker.button.disabled = value || !annualNavigation || !yearChoices.length;
  };
  const showDetail = (label) => { detail.textContent = detail.title = label; };
  const resetDetail = () => {
    const focused = root.ownerDocument.activeElement;
    showDetail(grid.contains(focused) && labels.has(focused?.dataset.activityDate)
      ? labels.get(focused.dataset.activityDate) : text("activitySelectDay"));
  };
  function showStatus(key, error = false) {
    status.textContent = key ? text(key) : "";
    status.hidden = !key;
    status.classList.toggle("error", error);
    // Refresh the existing calendar without adding a row that moves it on every open.
    status.classList.toggle("sr-only", key === "activityRefreshing");
  }
  function showDay(node) {
    if (node?.disabled) return;
    const label = labels.get(node?.dataset.activityDate);
    if (label) showDetail(label);
  }
  grid.addEventListener("pointerover", (event) => showDay(event.target.closest?.("[data-activity-date]")));
  grid.addEventListener("pointerleave", resetDetail);
  grid.addEventListener("focusin", (event) => showDay(event.target.closest?.("[data-activity-date]")));
  grid.addEventListener("focusout", (event) => {
    if (!grid.contains(event.relatedTarget)) showDetail(text("activitySelectDay"));
  });
  grid.addEventListener("keydown", (event) => {
    const node = event.target.closest?.("[data-activity-date]");
    if (!node) return;
    const cells = [...grid.querySelectorAll("[data-activity-date]")].filter((cell) => !cell.disabled);
    if (node.disabled || !cells.length) return;
    const current = Number(node.dataset.position);
    let position;
    if (event.key === "ArrowRight") position = current + 7;
    else if (event.key === "ArrowLeft") position = current - 7;
    else if (event.key === "ArrowDown" && current % 7 < 6) position = current + 1;
    else if (event.key === "ArrowUp" && current % 7 > 0) position = current - 1;
    else if (event.key === "Home") position = Number(cells[0].dataset.position);
    else if (event.key === "End") position = Number(cells.at(-1).dataset.position);
    else return;
    const target = cells.find((cell) => Number(cell.dataset.position) === position);
    event.preventDefault();
    if (!target) return;
    for (const cell of cells) cell.tabIndex = cell === target ? 0 : -1;
    target.focus({ preventScroll: true });
    showDay(target);
  });
  function clear({ preserveYears = false, year } = {}) {
    renderedValue = renderedLocale = null;
    model = null;
    labels = new Map();
    grid.replaceChildren();
    months?.replaceChildren();
    yearPicker?.close();
    if (!preserveYears) {
      summary = null;
      yearPicker?.setOptions([]);
      yearPicker?.setValue("");
      yearChoices = []; annualNavigation = false;
    } else if (Number.isInteger(year)) yearPicker?.setValue(String(year));
    calendar.hidden = range.hidden = true;
    range.textContent = "";
    showDetail(text("activitySelectDay"));
    showStatus("activityUnavailable");
    retry.hidden = true;
    renderSummary();
    busy(false);
  }
  function error(error) {
    busy(false);
    renderSummary();
    showStatus(error?.message === "activityYearUnavailable" ? "activityYearUnavailable" : "activityError", true);
    retry.hidden = false;
  }
  busy(false);
  renderSummary();
  return {
    clear,
    loading(value = true) {
      busy(value);
      renderSummary(value);
      if (!value) return;
      showStatus(model ? "activityRefreshing" : "activityLoading");
      retry.hidden = true;
    },
    error,
    render(value) {
      const locale = localeFor(getLanguage());
      if (value === renderedValue && locale === renderedLocale && model) {
        renderSummary();
        showStatus(!model.annual ? "activityPartialYear" : model.totals.active ? null : "activityEmpty");
        retry.hidden = true;
        busy(false);
        return;
      }
      let next;
      try { next = activityCalendar(value); }
      catch { error(); return; }
      const focused = grid.contains(root.ownerDocument.activeElement) ? root.ownerDocument.activeElement.dataset.activityDate : null;
      const fragment = root.ownerDocument.createDocumentFragment();
      labels = new Map();
      const eligible = next.days.filter((day) => !day.future);
      const focusDate = eligible.some((day) => day.date === focused) ? focused : eligible.at(-1)?.date;
      for (const [position, day] of next.cells.entries()) {
        const cell = root.ownerDocument.createElement(day ? "button" : "span");
        if (!day) { cell.className = "activity-pad"; cell.setAttribute("aria-hidden", "true"); fragment.append(cell); continue; }
        const label = day.future ? text("activityFutureDay", { date: dateLabel(day.date) }) :
          text(day.quiz_count ? "activityDayQuizDetail" : "activityDayDetail", { date: dateLabel(day.date), learning: number(day.learning_count),
            quizzes: number(day.quiz_count), interactions: number(day.interaction_count) });
        labels.set(day.date, label);
        cell.type = "button";
        cell.className = "activity-cell";
        cell.dataset.activityDate = day.date;
        cell.dataset.position = String(position);
        cell.dataset.level = String(day.level);
        cell.disabled = day.future;
        if (day.future) { cell.dataset.future = "true"; cell.setAttribute("aria-disabled", "true"); }
        cell.tabIndex = day.date === focusDate ? 0 : -1;
        cell.title = label;
        cell.setAttribute("aria-label", label);
        fragment.append(cell);
      }
      grid.style.setProperty("--activity-columns", String(next.columns));
      calendar.style.setProperty("--activity-columns", String(next.columns));
      grid.replaceChildren(fragment);
      model = next;
      renderedValue = value;
      renderedLocale = locale;
      summary = next.summary;
      renderSummary();
      if (months) {
        const formatter = new Intl.DateTimeFormat(localeFor(getLanguage()), { month: "short", timeZone: "UTC" });
        const narrow = new Intl.DateTimeFormat(localeFor(getLanguage()), { month: "narrow", timeZone: "UTC" });
        months.replaceChildren(...next.months.map((month, index) => {
          const span = root.ownerDocument.createElement("span");
          const width = (next.months[index + 1]?.column ?? next.columns) - month.column;
          span.style.setProperty("grid-column", `${month.column + 1} / span ${Math.max(1, width)}`);
          span.title = formatter.format(calendarDate(month.date));
          for (const [format, className] of [[formatter, "activity-label-short"], [narrow, "activity-label-narrow"]]) {
            const label = root.ownerDocument.createElement("span");
            label.className = className;
            label.textContent = format.format(calendarDate(month.date));
            span.append(label);
          }
          return span;
        }));
      }
      if (yearPicker) {
        const years = [...new Set([next.year, ...next.availableYears])].sort((a, b) => b - a);
        yearChoices = years; annualNavigation = next.annual;
        yearPicker.setOptions(years.map((year) => ({ value: String(year), label: number(year).replace(/[,\s]/g, "") })));
        yearPicker.setValue(String(next.year));
        yearPicker.setLabel(text("activityYear"));
      }
      if (legend) legend.setAttribute("aria-label", text("activityLegendLabel"));
      range.textContent = `${dateLabel(value.start_date)} – ${dateLabel(value.end_date)} · ${value.timezone}`;
      range.hidden = next.annual;
      calendar.hidden = false;
      grid.setAttribute("aria-label", `${range.textContent}${next.annual ? "" : " · " + text("activityPartialYear")}`);
      showDetail(focused && labels.has(focused) ? labels.get(focused) : text("activitySelectDay"));
      showStatus(!next.annual ? "activityPartialYear" : next.totals.active ? null : "activityEmpty");
      retry.hidden = true;
      busy(false);
      if (focused && focusDate === focused) grid.querySelector(`[data-activity-date="${focused}"]`)?.focus({ preventScroll: true });
    },
  };
}

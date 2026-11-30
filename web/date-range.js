import { AnchoredPopup } from "./popup.js";
import { calendarDate, calendarDays, localDate, selectDate } from "./export-model.js";

let nextCalendarId = 0;

/** Calendar edits remain pending until explicitly confirmed; public dates are committed. */
export class DateRange {
  constructor(host, {t, getLocale, onChange, onOpenChange = () => {}}) {
    Object.assign(this, {host, t, getLocale, onChange, onOpenChange});
    this.from = this.through = "";
    this.month = localDate();
    this.endpoint = "start";
    this.expanded = false;
    this.pendingRange = null;
    host.innerHTML = `<button type="button" class="picker-trigger date-trigger" aria-expanded="false" aria-haspopup="dialog"><span></span></button>
      <div class="range-calendar" role="dialog" hidden>
        <div class="range-endpoints"><button type="button" data-endpoint="start"></button><span aria-hidden="true">→</span><button type="button" data-endpoint="end"></button></div>
        <div class="calendar-heading"><button type="button" class="calendar-prev">‹</button><strong aria-live="polite"></strong><button type="button" class="calendar-next">›</button></div>
        <div class="calendar-weekdays" aria-hidden="true"></div><div class="calendar-days" role="group"></div>
        <div class="calendar-footer"><span class="calendar-legend" hidden></span><button type="button" class="calendar-clear"></button><button type="button" class="calendar-confirm"></button></div>
      </div>`;
    this.trigger = host.querySelector(".date-trigger");
    this.triggerLabel = this.trigger.querySelector("span");
    this.panel = host.querySelector(".range-calendar");
    this.panel.id = `${(host.id || "date-range").replace(/[^a-zA-Z0-9_-]/g, "-")}-calendar-${++nextCalendarId}`;
    this.trigger.setAttribute("aria-controls", this.panel.id);
    this.popup = new AnchoredPopup(this.trigger, this.panel, { kind: "calendar", onDismiss: () => this.close() });
    this.days = host.querySelector(".calendar-days");
    this.confirmButton = host.querySelector(".calendar-confirm");
    this.trigger.addEventListener("click", () => this.expanded ? this.close() : this.open());
    host.querySelectorAll("[data-endpoint]").forEach(button => button.addEventListener("click", () => {
      this.endpoint = button.dataset.endpoint;
      const { from, through } = this.pendingRange ?? this;
      this.month = (this.endpoint === "start" ? from : through) || from || through || localDate();
      this.render();
    }));
    host.querySelector(".calendar-prev").addEventListener("click", () => this.changeMonth(-1));
    host.querySelector(".calendar-next").addEventListener("click", () => this.changeMonth(1));
    host.querySelector(".calendar-clear").addEventListener("click", () => {
      if (!this.expanded) return;
      this.pendingRange = { from: "", through: "" };
      this.endpoint = "start"; this.month = localDate(); this.render();
    });
    this.confirmButton.addEventListener("click", () => this.confirm());
    host.addEventListener("keydown", event => {
      if (event.key === "Escape" && this.expanded) {
        event.preventDefault(); event.stopPropagation(); this.close(true);
      }
    });
    document.addEventListener("click", event => {
      // Selecting a day rebuilds the buttons before this bubbling listener runs.
      // The composed path still records the original host of that detached day.
      const path = typeof event.composedPath === "function" ? event.composedPath() : null;
      if (this.expanded && !(path ? path.includes(host) : host.contains(event.target))) this.close();
    });
    this.days.addEventListener("keydown", event => {
      const value = event.target.dataset.date;
      if (!value) return;
      const date = calendarDate(value);
      const steps = {ArrowLeft:-1, ArrowRight:1, ArrowUp:-7, ArrowDown:7};
      if (event.key in steps) date.setDate(date.getDate() + steps[event.key]);
      else if (event.key === "Home") date.setDate(date.getDate() - (date.getDay() + 6) % 7);
      else if (event.key === "End") date.setDate(date.getDate() + 6 - (date.getDay() + 6) % 7);
      else return;
      const today = localDate(), requested = localDate(date);
      const destination = requested > today ? today : requested;
      event.preventDefault(); this.month = destination; this.render(destination);
    });
    this.render();
  }

  dayLabel(value, options = {month:"short", day:"numeric", year:"numeric"}) {
    return new Intl.DateTimeFormat(this.getLocale(), options).format(calendarDate(value));
  }

  summary() {
    if (!this.from && !this.through) return this.t("exportAllTime");
    if (!this.from) return `${this.t("exportBeginning")} – ${this.dayLabel(this.through)}`;
    return `${this.dayLabel(this.from)} – ${this.through ? this.dayLabel(this.through) : this.t("exportThrough")}`;
  }

  setRange({ from = "", through = "" } = {}) {
    const today = localDate();
    from = from > today ? today : from;
    through = through > today ? today : through;
    this.from = from; this.through = through;
    this.pendingRange = this.expanded ? { from, through } : null;
    this.endpoint = from && !through ? "end" : "start";
    this.month = from || through || localDate();
    this.render();
  }

  reset() { this.setRange(); }

  async open() {
    if (this.expanded) return;
    this.setRange({ from: this.from, through: this.through });
    this.expanded = true;
    this.pendingRange = { from: this.from, through: this.through };
    this.month = this.from || this.through || localDate();
    this.endpoint = this.from && !this.through ? "end" : "start";
    this.trigger.setAttribute("aria-expanded", "true");
    this.render();
    this.onOpenChange(true);
    if (!(await this.popup.show()) || !this.expanded) return;
    if (!this.popup.floating) this.scrollCalendarIntoView();
  }

  scrollCalendarIntoView() {
    const dialog = this.host.closest("dialog");
    if (!dialog?.open) return;
    const bounds = dialog.getBoundingClientRect();
    const top = bounds.top + dialog.clientTop + 16;
    const bottom = bounds.top + dialog.clientTop + dialog.clientHeight - 16;
    const panel = this.panel.getBoundingClientRect();
    if (panel.top >= top && panel.bottom <= bottom) return;
    const range = (this.host.closest(".date-range-field, .export-date-range") || this.host).getBoundingClientRect();
    // Keep the range label and trigger visible when they fit; scroll only the dialog.
    const target = range.height <= bottom - top ? range.top : panel.top;
    dialog.scrollBy({
      top: target - top,
      behavior: matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth",
    });
  }

  close(focus = false) {
    const wasExpanded = this.expanded;
    this.expanded = false;
    this.pendingRange = null;
    this.endpoint = this.from && !this.through ? "end" : "start";
    this.month = this.from || this.through || localDate();
    this.trigger.setAttribute("aria-expanded", "false");
    this.render();
    if (wasExpanded) this.onOpenChange(false);
    void this.popup.hide();
    if (focus) this.trigger.focus({ preventScroll: true });
  }

  confirm() {
    const range = this.pendingRange;
    const today = localDate();
    if (!this.expanded || !range || Boolean(range.from) !== Boolean(range.through) ||
        range.from > today || range.through > today ||
        (range.from && range.through && range.from > range.through)) return;
    const changed = this.from !== range.from || this.through !== range.through;
    this.from = range.from; this.through = range.through;
    this.close(true);
    if (changed) this.onChange();
  }

  changeMonth(amount) {
    const date = calendarDate(this.month.slice(0, 7) + "-01");
    date.setMonth(date.getMonth() + amount);
    if (localDate(date).slice(0, 7) > localDate().slice(0, 7)) return;
    this.month = localDate(date); this.render();
  }

  render(focusDate) {
    const today = localDate();
    if (this.month > today) this.month = today;
    if (focusDate > today) focusDate = today;
    const { from, through } = this.pendingRange ?? this;
    this.triggerLabel.textContent = this.summary();
    this.trigger.dataset.selected = String(Boolean(this.from || this.through));
    this.trigger.setAttribute("aria-label", `${this.t("exportRangeLabel")}: ${this.summary()}`);
    this.panel.setAttribute("aria-label", this.t("exportRangeLabel"));
    for (const [endpoint, key, value] of [["start", "exportFrom", from], ["end", "exportThrough", through]]) {
      const button = this.host.querySelector(`[data-endpoint="${endpoint}"]`);
      button.textContent = `${this.t(key)}${value ? ` · ${this.dayLabel(value, {month:"short",day:"numeric"})}` : ""}`;
      button.setAttribute("aria-pressed", String(this.endpoint === endpoint));
    }
    this.host.querySelector(".calendar-heading strong").textContent = this.dayLabel(this.month, {month:"long",year:"numeric"});
    this.host.querySelector(".calendar-prev").setAttribute("aria-label", this.t("exportPreviousMonth"));
    this.host.querySelector(".calendar-next").setAttribute("aria-label", this.t("exportNextMonth"));
    this.host.querySelector(".calendar-next").disabled = this.month.slice(0, 7) >= today.slice(0, 7);
    this.host.querySelector(".calendar-clear").textContent = this.t("exportAllTime");
    this.confirmButton.textContent = this.t("calendarConfirm");
    this.confirmButton.disabled = !this.expanded || Boolean(from) !== Boolean(through) || from > today || through > today || Boolean(from && through && from > through);
    this.days.setAttribute("aria-label", this.t(this.endpoint === "start" ? "exportFrom" : "exportThrough"));
    const weekdays = this.host.querySelector(".calendar-weekdays");
    weekdays.replaceChildren(...calendarDays("2026-06-01").slice(0, 7).map(value => {
      const span = document.createElement("span");
      span.textContent = this.dayLabel(value, {weekday:"narrow"}); return span;
    }));
    const requestedFocus = focusDate || through || from || today;
    const focus = requestedFocus > today ? today : requestedFocus;
    const values = calendarDays(this.month);
    const tabStop = values.includes(focus) ? focus : this.month.slice(0, 7) + "-01";
    this.days.replaceChildren(...values.map(value => {
      const button = document.createElement("button");
      button.type = "button"; button.dataset.date = value;
      button.textContent = String(calendarDate(value).getDate());
      button.disabled = value > today;
      button.tabIndex = !button.disabled && value === tabStop ? 0 : -1;
      button.setAttribute("aria-label", this.dayLabel(value, {dateStyle:"full"}));
      button.setAttribute("aria-pressed", String(value === from || value === through));
      if (value === today) button.setAttribute("aria-current", "date");
      button.classList.toggle("outside-month", value.slice(0,7) !== this.month.slice(0,7));
      button.classList.toggle("in-range", Boolean(from && through && value > from && value < through));
      button.classList.toggle("last-export-day", value === this.marker);
      if (value === this.marker) button.title = this.t("exportLastThrough", {day:this.dayLabel(value)});
      button.addEventListener("click", () => {
        if (!this.expanded || !this.pendingRange || value > localDate()) return;
        this.pendingRange = !from && through && this.endpoint === "start"
          ? selectDate(through, value, "end") : selectDate(from, value, this.endpoint);
        this.endpoint = this.pendingRange.through ? "start" : "end";
        this.month = value; this.render(value);
      });
      return button;
    }));
    const legend = this.host.querySelector(".calendar-legend");
    legend.hidden = !this.marker;
    legend.textContent = this.t("exportLastMarker");
    this.popup.position();
    if (focusDate) this.popup.focus(this.days.querySelector(`[data-date="${focusDate}"]`));
  }
}

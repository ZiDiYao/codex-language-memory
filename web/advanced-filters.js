import { Picker } from "./picker.js";
import { DateRange } from "./date-range.js";
import { openDialog, closeDialog } from "./motion.js";
import { filterDraft, draftFilters, filterDraftMatches, filterSelectionStates, saveCountScope, saveCountScopeMatches, SaveCountLoader } from "./advanced-filter-model.js";

/** New selections apply together; Reset clears the active scope immediately. */
export class AdvancedFilters {
  constructor(root, { t, api, getFilters, getContext, getLocale, apply, clearFilters, onApplied = () => {}, onResetFailed = () => {}, getSource = () => 0 }) {
    Object.assign(this, { root, t, getFilters, getContext, apply, clearFilters, onApplied, onResetFailed, getSource });
    this.generation = 0;
    this.pick = (name) => root.querySelector(`#filter-${name}`);
    this.pickers = {};
    for (const name of ["viewed", "countMode"]) {
      this.pickers[name] = new Picker(this.pick(name), {
        label: name, showSelectedCount: name === "countMode", onChange: (value) => {
          this.resetError = false;
          this.draft[name] = value; this.renderSelection(); this.feedback();
          if (name !== "countMode") this.refreshCounts();
        },
      });
    }
    this.countLoader = new SaveCountLoader({
      fetchCounts: (scope) => api("points/save-counts", scope),
      canCommit: (scope) => root.open && !root.dataset.closing &&
        saveCountScopeMatches(scope, this.getContext(), this.draft),
      onChange: ({ state, counts }) => { this.countState = state; this.counts = counts; this.renderCount(); },
    });
    this.dates = new DateRange(this.pick("range"), {
      t, getLocale, onChange: () => {
        this.resetError = false;
        this.draft.from = this.dates.from;
        this.draft.through = this.dates.through;
        this.renderSelection(); this.feedback(); this.refreshCounts();
      },
      onOpenChange: (expanded) => {
        this.updateApplyState();
        this.feedback(expanded ? "calendarConfirmFirst" : undefined);
      },
    });
    this.pick("form").addEventListener("submit", (event) => { event.preventDefault(); void this.submit(); });
    this.pick("reset").addEventListener("click", () => { void this.reset(); });
    this.pick("counts-retry").addEventListener("click", () => this.refreshCounts());
    root.addEventListener("close", () => { ++this.generation; this.dates.close(); this.countLoader.invalidate(); });
  }

  open() {
    if (this.busy && !this.resetting) return;
    ++this.generation;
    this.draft = filterDraft(this.getFilters());
    this.dates.close();
    this.countLoader.invalidate();
    this.render();
    this.feedback(this.resetting ? "filterApplying" : this.resetError ? "filterResetFailed" : undefined, !!this.resetError);
    openDialog(this.root);
    this.refreshCounts();
  }

  render() {
    const options = (name, label, choices) => {
      this.pickers[name].setLabel(this.t(label));
      this.pickers[name].setOptions(choices.map(([value, key]) => ({ value, label: this.t(key) })));
      this.pickers[name].setValue(this.draft[name]);
    };
    options("viewed", "filterViews", [["", "filterAnyViews"], ["yes", "filterViewed"], ["no", "filterNotViewed"]]);
    if (this.dates.from !== this.draft.from || this.dates.through !== this.draft.through)
      this.dates.setRange({ from: this.draft.from, through: this.draft.through });
    else this.dates.render();
    this.draft.from = this.dates.from;
    this.draft.through = this.dates.through;
    this.renderCount();
    this.renderSelection();
  }

  relabel() { if (this.draft) this.render(); }

  updateApplyState() {
    this.pick("apply").disabled = !!this.busy || !!this.dates?.expanded;
  }

  setBusy(busy) {
    this.busy = busy;
    this.pick("fields").disabled = busy;
    Object.values(this.pickers).forEach((picker) => { picker.button.disabled = busy; });
    this.pick("reset").disabled = busy;
    this.updateApplyState();
    if (busy) this.pick("form").setAttribute("aria-busy", "true");
    else this.pick("form").removeAttribute("aria-busy");
  }

  async reset() {
    if (this.busy) return;
    const source = this.getSource();
    // Closing the dialog cannot undo an explicit Reset; account changes still can.
    const isCurrent = () => source === this.getSource();
    this.resetting = true;
    this.resetError = false;
    this.draft = filterDraft();
    this.dates.close();
    this.countLoader.invalidate();
    this.render();
    this.setBusy(true);
    this.feedback("filterApplying");
    let cleared = false;
    try { cleared = await this.clearFilters(isCurrent); }
    catch { /* Keep the cleared selection available for an explicit retry. */ }
    finally {
      this.resetting = false;
      this.setBusy(false);
      this.renderCount();
      this.renderSelection();
      if (isCurrent()) {
        this.resetError = !cleared;
        this.feedback(cleared ? undefined : "filterResetFailed", !cleared);
        if (!cleared && (!this.root.open || this.root.dataset.closing)) this.onResetFailed();
        this.refreshCounts();
      }
    }
  }

  renderSelection() {
    if (!this.draft) return;
    const states = filterSelectionStates(this.draft);
    for (const [name, selected] of Object.entries(states)) {
      const control = name === "dates" ? this.dates.trigger : this.pickers[name].button;
      control.dataset.selected = String(selected);
    }
  }

  renderCount() {
    if (!this.draft) return;
    const picker = this.pickers.countMode;
    picker.setLabel(this.t("filterSaveCount"));
    picker.setOptions([["", "filterAnyCount", "total"], ["once", "filterOnce", "once"], ["repeated", "filterRepeated", "repeated"]]
      .map(([value, label, key]) => ({ value, label: this.t(label),
        ...(this.counts ? { count: this.counts[key] } : this.countState === "loading" ? { count: "…" } : {}) })));
    picker.setValue(this.draft.countMode);
    picker.host.setAttribute("aria-busy", String(this.countState === "loading"));
    const status = this.pick("counts-state");
    const key = ({ loading: "filterCountsLoading", error: "filterCountsFailed", invalid: "filterDateInvalid" })[this.countState];
    status.textContent = key ? this.t(key) : "";
    status.classList.toggle("error", this.countState === "error" || this.countState === "invalid");
    status.parentElement.classList.toggle("sr-only", this.countState !== "error" && this.countState !== "invalid");
    this.pick("counts-retry").hidden = this.countState !== "error";
  }

  refreshCounts() {
    if (!this.root.open || this.root.dataset.closing) return;
    let scope;
    try { scope = saveCountScope(this.getContext(), this.draft); }
    catch { this.countLoader.invalidate("invalid"); return; }
    void this.countLoader.load(scope);
  }

  feedback(key, error = false) {
    if (!key && !this.busy && this.draft && !filterDraftMatches(this.draft, this.getFilters())) key = "filterPending";
    const node = this.pick("feedback");
    node.textContent = key ? this.t(key) : "";
    node.classList.toggle("error", error);
    node.classList.toggle("sr-only", !error);
  }

  async submit() {
    if (this.busy) return;
    this.resetError = false;
    if (this.dates.expanded) {
      this.feedback("calendarConfirmFirst");
      this.dates.host.querySelector(".calendar-confirm").focus({ preventScroll: true });
      return;
    }
    let filters;
    try { filters = draftFilters(this.draft); }
    catch (error) { this.feedback(error.message, true); return; }
    const generation = this.generation;
    const source = this.getSource();
    const isCurrent = () => generation === this.generation && this.root.open && !this.root.dataset.closing;
    this.setBusy(true);
    this.feedback("filterApplying");
    try {
      if (await this.apply(filters, isCurrent) && isCurrent()) {
        await closeDialog(this.root);
        if (source === this.getSource() && !this.root.open) this.onApplied(filters);
      }
      else if (isCurrent()) this.feedback("filterApplyFailed", true);
    } catch { if (isCurrent()) this.feedback("filterApplyFailed", true); }
    finally {
      this.setBusy(false);
      this.renderCount();
      this.renderSelection();
    }
  }
}

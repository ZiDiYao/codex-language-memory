import assert from "node:assert/strict";
import test from "node:test";
import { filterDraft, filterSelectionStates } from "../web/advanced-filter-model.js";

globalThis.matchMedia ??= () => ({ matches: true, addEventListener() {}, removeEventListener() {} });
globalThis.getComputedStyle ??= () => ({ opacity: "1", transform: "none" });
const { AdvancedFilters } = await import("../web/advanced-filters.js");

function fixture() {
  let source = 1, filters = { viewed: true, min_encounters: 2 }, finishReset, currentReset;
  const nodes = new Map(), feedback = [], applied = [], resetErrors = [];
  const root = { open: true, dataset: {}, showModal() { this.open = true; }, close() { this.open = false; } };
  const controller = Object.assign(Object.create(AdvancedFilters.prototype), {
    root, generation: 0, draft: filterDraft(filters),
    getSource: () => source, getFilters: () => filters,
    dates: { expanded: false, close() { this.expanded = false; } },
    countLoader: { invalidate() {} }, pickers: { viewed: { button: {} }, countMode: { button: {} } },
    pick(name) {
      if (!nodes.has(name)) nodes.set(name, { setAttribute() {}, removeAttribute() {} });
      return nodes.get(name);
    },
    render() {}, renderCount() {}, renderSelection() {}, refreshCounts() {},
    feedback: (...value) => feedback.push(value),
    clearFilters(isCurrent) {
      filters = {};
      currentReset = isCurrent;
      return new Promise((resolve) => { finishReset = resolve; });
    },
    apply: async (next) => { filters = next; applied.push(next); return true; }, onApplied() {}, onResetFailed: () => resetErrors.push(true),
  });
  return { controller, root, feedback, applied, nodes, resetErrors, filters: () => filters,
    finishReset: (result = true) => finishReset(result), currentReset: () => currentReset(),
    switchSource: () => { source++; } };
}

test("Reset survives dismissal and reopening without Apply; only a new selection activates filters", async () => {
  const f = fixture();
  const clearing = f.controller.reset();
  assert.deepEqual(f.filters(), {});
  assert.deepEqual(filterSelectionStates(f.controller.draft), { dates: false, viewed: false, countMode: false });
  assert.equal(f.applied.length, 0, "Reset has its own immediate commit path");
  f.root.open = false; ++f.controller.generation;
  assert.equal(f.currentReset(), true, "closing does not cancel Reset");
  f.controller.open();
  assert.equal(f.root.open, true, "the cleared dialog can reopen during a slow refresh");
  assert.deepEqual(f.controller.draft, filterDraft());
  f.finishReset(); await clearing;
  assert.equal(f.root.open, true, "Reset leaves the dialog available for new choices");
  assert.equal(f.nodes.get("apply").disabled, false);
  f.root.open = false; f.controller.open();
  assert.deepEqual(f.controller.draft, filterDraft());
  f.controller.draft.viewed = "no";
  await f.controller.submit();
  assert.deepEqual(f.applied, [{ viewed: false }]);
  assert.equal(f.root.open, false);
});

test("a failed refresh keeps Reset empty and an old account cannot finish the next account's Reset", async () => {
  const f = fixture();
  const failed = f.controller.reset();
  f.finishReset(false); await failed;
  assert.deepEqual(f.filters(), {});
  assert.deepEqual(f.controller.draft, filterDraft());
  assert.deepEqual(f.feedback.at(-1), ["filterResetFailed", true]);
  f.root.open = false; f.controller.open();
  assert.deepEqual(f.feedback.at(-1), ["filterResetFailed", true], "a failed Reset remains visible after reopening");
  const stale = f.controller.reset();
  f.switchSource(); assert.equal(f.currentReset(), false);
  const shown = f.feedback.length;
  f.finishReset(false); await stale;
  assert.equal(f.feedback.length, shown, "old-account completion cannot show an error for the new account");
});

test("Reset persistence failures remain visible even when the dialog was dismissed", async () => {
  const f = fixture();
  const pending = f.controller.reset();
  f.root.open = false;
  f.finishReset(false); await pending;
  assert.equal(f.resetErrors.length, 1);
  f.controller.open();
  assert.deepEqual(f.controller.draft, filterDraft());
  assert.deepEqual(f.feedback.at(-1), ["filterResetFailed", true]);
  const retry = f.controller.reset(); f.finishReset(); await retry;
  assert.equal(f.controller.resetError, false);
});

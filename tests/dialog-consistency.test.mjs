import assert from "node:assert/strict";
import test from "node:test";
import { readFile } from "node:fs/promises";
import { cloudProfileMarkup } from "../scripts/profile_markup.mjs";

const source = await readFile(new URL("../web/index.html", import.meta.url), "utf8");
const attributes = (markup) => Object.fromEntries([...markup.matchAll(/([\w-]+)="([^"]*)"/g)].map(([, key, value]) => [key, value]));
const dialogs = (markup) => [...markup.matchAll(/<dialog\b([^>]*)>([\s\S]*?)<\/dialog>/g)]
  .map(([, opening, body]) => ({ ...attributes(opening), body }));
const nativeDialogs = dialogs(source);
const cloudDialogs = dialogs(cloudProfileMarkup(source));

test("every native and derived cloud dialog has a named heading and the same close-button-free structure", () => {
  assert.deepEqual(nativeDialogs.map((dialog) => dialog.id).sort(),
    ["delete-dialog", "export-dialog", "filters-dialog", "local-profile-dialog", "quiz-dialog", "settings-dialog"]);
  assert.deepEqual(cloudDialogs.map((dialog) => dialog.id), ["cloud-profile"]);
  for (const dialog of [...nativeDialogs, ...cloudDialogs]) {
    const label = dialog["aria-labelledby"];
    assert.ok(label, `${dialog.id} needs an accessible name`);
    const heading = dialog.body.match(/<div\b[^>]*class="[^"]*\bdialog-heading\b[^"]*"[^>]*>([\s\S]*?)<\/div>/)?.[1];
    assert.ok(heading, `${dialog.id} needs the shared heading`);
    assert.match(heading, new RegExp(`<h[1-6]\\b[^>]*\\bid="${label}"`));
    assert.doesNotMatch(heading, /<button\b/, `${dialog.id} must not reintroduce a header X button`);
    assert.match(dialog.body, /<(?:div|form)\b[^>]*class="[^"]*\bdialog-body\b/,
      `${dialog.id} needs a scrollable shared content region`);
  }
});

test("Filters places dates last before Reset and Apply, and Export uses the shared action region", () => {
  const filters = nativeDialogs.find((dialog) => dialog.id === "filters-dialog").body;
  assert.deepEqual([...filters.matchAll(/<h3\b[^>]*data-i18n="([^"]+)"/g)].map(([, key]) => key),
    ["filterViews", "filterSaveCount", "filterDates"], "the visual and keyboard order puts Date range last");
  const actions = filters.match(/<div\b[^>]*class="[^"]*\bdialog-actions\b[^"]*"[^>]*>([\s\S]*?)<\/div>/);
  assert.ok(actions);
  assert.match(actions[1], /<button\b[^>]*id="filter-reset"[^>]*type="button"/);
  assert.match(actions[1], /<button\b[^>]*id="filter-apply"[^>]*type="submit"/);
  assert.ok(filters.indexOf('id="filter-feedback"') > actions.index + actions[0].length,
    "feedback follows the actions so an empty status cannot create a gap above them");
  const exported = nativeDialogs.find((dialog) => dialog.id === "export-dialog").body;
  assert.match(exported, /<div\b[^>]*class="[^"]*\bdialog-actions\b[^"]*"[^>]*>\s*<button\b[^>]*id="export-next"/);
});

const preference = { matches: false, addEventListener() {}, removeEventListener() {} };
globalThis.matchMedia = () => preference;
globalThis.getComputedStyle = () => ({ opacity: "1", transform: "matrix(1, 0, 0, 1, 0, 10)" });
globalThis.requestAnimationFrame = () => 0;
globalThis.cancelAnimationFrame = () => {};
const { openDialog, closeDialog } = await import("../web/motion.js");

function dialogNode(id) {
  const calls = [];
  const node = {
    id, open: false, dataset: {}, calls, closed: 0,
    showModal() { this.open = true; },
    close() { this.open = false; this.closed++; },
    animate(frames) {
      calls.push(frames);
      return { finished: Promise.resolve(), cancel() {}, finish() {} };
    },
  };
  return node;
}

test("all dialog identities open and close using opacity only, without translating or scaling content", async () => {
  for (const { id } of [...nativeDialogs, ...cloudDialogs]) {
    const node = dialogNode(id);
    openDialog(node);
    assert.equal(node.open, true);
    await Promise.resolve();
    await closeDialog(node);
    assert.equal(node.open, false);
    assert.equal(node.closed, 1);
    assert.equal(node.dataset.closing, undefined);
    assert.equal(node.calls.length, 2);
    for (const frames of node.calls)
      for (const frame of frames) assert.deepEqual(Object.keys(frame), ["opacity"], `${id} must stay stationary`);
    assert.equal(node.calls[0][0].opacity, 0);
    assert.equal(node.calls[0].at(-1).opacity, 1);
    assert.equal(node.calls[1].at(-1).opacity, 0);
  }
});

test("an open dialog keeps its measured frame and restores its original height on dismissal", async () => {
  for (const initialHeight of ["", "420px"]) {
    const node = dialogNode("filters-dialog");
    let measuredHeight = 480, measurements = 0;
    const closeListeners = [];
    node.style = { height: initialHeight };
    node.getBoundingClientRect = () => { measurements++; return { height: measuredHeight }; };
    node.addEventListener = (type, listener, options) => {
      assert.equal(type, "close");
      assert.equal(options.once, true);
      closeListeners.push(listener);
    };
    node.close = () => {
      node.open = false;
      node.closed++;
      closeListeners.splice(0).forEach((listener) => listener());
    };
    openDialog(node);
    await Promise.resolve();
    assert.equal(node.style.height, "480px");
    measuredHeight = 600; // An async message or another form step needs more room.
    const motions = node.calls.length;
    openDialog(node);
    assert.equal(node.style.height, "480px", "opening an already open frame must not resize it");
    assert.equal(measurements, 1);
    assert.equal(node.calls.length, motions, "the open frame must not replay its entrance");
    await closeDialog(node);
    assert.equal(node.style.height, initialHeight);
    openDialog(node);
    await Promise.resolve();
    assert.equal(node.style.height, "600px", "a fresh opening can measure a new natural size");
    node.close(); // Native dismissal paths must restore height too.
    assert.equal(node.style.height, initialHeight);
  }
});

test("reduced-motion dismissal remains immediate for every dialog", async () => {
  preference.matches = true;
  try {
    for (const { id } of [...nativeDialogs, ...cloudDialogs]) {
      const node = dialogNode(id);
      openDialog(node);
      await closeDialog(node);
      assert.equal(node.open, false);
      assert.equal(node.closed, 1);
      assert.deepEqual(node.calls, []);
    }
  } finally { preference.matches = false; }
});

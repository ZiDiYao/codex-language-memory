import assert from "node:assert/strict";
import test from "node:test";
import { EntryEditor } from "../web/entry-editor.js";

const original = { id: 7, revision: "r1", status: "new", favorite: false, note: "Saved note", scenes: ["Home"] };
const saved = (extra = {}) => ({ record: { ...original, revision: "r2", ...extra } });
function deferred() {
  let resolve, reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}
const tick = async () => { for (let index = 0; index < 12; index++) await Promise.resolve(); };

function fixture(api, isCurrent = () => true) {
  const calls = [], removed = [], busy = [], emitted = [];
  const editor = Object.assign(Object.create(EntryEditor.prototype), {
    record: { ...original }, pending: {}, running: null, writers: new Set(), inflightPatch: null,
    error: null, favoriteIntent: null, statusIntent: null, statusRolledBack: false,
    favoriteRolledBack: false, statusUncertain: false, generation: 0, disposed: false,
    deleting: false, deleted: false, deletion: null, deleteError: null, deleteRefreshError: null,
    noteInput: { value: original.note, readOnly: false }, sceneInput: { value: "Home", readOnly: false },
    retry: { disabled: false }, reload: { disabled: false },
    api(action, args) { calls.push({ action, args }); return api(action, args); }, isCurrent,
    onChange: (record) => emitted.push(record), reflect() {},
    onDeleting: (value) => busy.push(value), onDeleted: async (record) => removed.push(record.id),
  });
  return { editor, calls, removed, busy, emitted };
}

test("confirmed deletion ignores invalid drafts, blocks duplicate actions and cannot be revived by its debounce", async (context) => {
  context.mock.timers.enable({ apis: ["setTimeout"] });
  const response = deferred();
  const f = fixture(() => response.promise);
  f.editor.queue({ note: "An unfinished draft" });
  f.editor.invalidSceneDraft = f.editor.composing = true;
  f.editor.error = "invalidScenes";
  const deleting = f.editor.delete();
  assert.equal(f.editor.delete(), deleting, "duplicate confirmations share one operation");
  assert.equal(f.editor.dirty, true, "background refresh must not dispose a deleting card");
  assert.equal(f.editor.noteInput.readOnly, true);
  assert.equal(f.editor.sceneInput.readOnly, true);
  assert.equal(f.editor.retry.disabled, true);
  f.editor.queue({ note: "Ignored during deletion" });
  assert.equal(await f.editor.setFavorite(true), false);
  assert.equal(await f.editor.setStatus("mastered"), false);
  assert.equal(await f.editor.reloadSaved(), false);
  assert.equal(await f.editor.flush(), false);
  await tick();
  assert.deepEqual(f.calls, [{ action: "points/delete", args: { record_id: 7 } }]);
  assert.equal(f.editor.pending.note, "An unfinished draft", "the draft survives until deletion is confirmed");
  response.resolve({ status: "deleted", id: 7 });
  assert.equal(await deleting, true);
  assert.deepEqual(f.removed, [7]);
  assert.deepEqual(f.busy, [true, false]);
  assert.equal(f.editor.disposed, true);
  assert.equal(f.editor.dirty, false);
  assert.deepEqual(f.editor.pending, {});
  context.mock.timers.tick(5000); await tick();
  assert.equal(f.calls.length, 1);
  assert.equal(await f.editor.delete(), true, "an already confirmed deletion is idempotent");
  assert.equal(await f.editor.setFavorite(true), false);
  assert.deepEqual(f.removed, [7]);
});

test("a sent save settles before DELETE, queued saves stop, and failed deletion keeps the latest draft for retry", async () => {
  const update = deferred(), deletion = deferred();
  let deletes = 0;
  const f = fixture((action) => action === "points/update" ? update.promise : ++deletes === 1
    ? deletion.promise : Promise.resolve({ status: "deleted", id: 7 }));
  f.editor.pending = { note: "First draft" };
  const writing = f.editor.flush(); await tick();
  f.editor.queue({ note: "Latest draft", scenes: ["Work"] });
  const favorite = f.editor.setFavorite(true);
  const deleting = f.editor.delete(); await tick();
  assert.deepEqual(f.calls.map((call) => call.action), ["points/update"]);
  update.resolve(saved({ note: "First draft" })); await tick();
  assert.equal(await writing, false, "the remaining draft is intentionally not sent");
  assert.equal(await favorite, false);
  assert.deepEqual(f.calls.map((call) => call.action), ["points/update", "points/delete"]);
  assert.deepEqual(f.editor.pending, { note: "Latest draft", scenes: ["Work"], favorite: true });
  deletion.reject(new Error("disconnected"));
  assert.equal(await deleting, false);
  assert.equal(f.editor.deleteError, "deleteFailed");
  assert.equal(f.editor.active(), true);
  assert.equal(f.editor.noteInput.readOnly, false);
  assert.equal(f.editor.sceneInput.readOnly, false);
  assert.equal(f.editor.retry.disabled, false);
  assert.deepEqual(f.removed, []);
  assert.deepEqual(f.busy, [true, false]);
  assert.equal(await f.editor.delete(), true);
  assert.deepEqual(f.calls.map((call) => call.action), ["points/update", "points/delete", "points/delete"]);
  assert.deepEqual(f.removed, [7]);
});

test("already absent records are confirmed deleted without reporting a false failure", async () => {
  for (const result of [() => Promise.resolve({ status: "not_found", id: 7 }), () => Promise.reject(new Error("notFound"))]) {
    const f = fixture(result);
    assert.equal(await f.editor.delete(), true);
    assert.deepEqual(f.removed, [7]);
    assert.equal(f.editor.deleteError, null);
    assert.equal(f.editor.disposed, true);
  }
});

test("an unconfirmed delete response keeps the card and its original editable states", async () => {
  for (const result of [undefined, { status: "deleted", id: 8 }, { status: "failed", id: 7 }]) {
    const f = fixture(async () => result);
    f.editor.pending = { note: "Keep this draft" };
    f.editor.sceneInput.readOnly = true;
    f.editor.reload.disabled = true;
    assert.equal(await f.editor.delete(), false);
    assert.equal(f.editor.deleteError, "deleteFailed");
    assert.equal(f.editor.pending.note, "Keep this draft");
    assert.equal(f.editor.noteInput.readOnly, false);
    assert.equal(f.editor.sceneInput.readOnly, true);
    assert.equal(f.editor.reload.disabled, true);
    assert.equal(f.editor.active(), true);
    assert.deepEqual(f.removed, []);
    assert.deepEqual(f.busy, [true, false]);
  }
});

test("a failed list refresh cannot relabel confirmed backend deletion as a failed delete", async () => {
  const f = fixture(async () => ({ status: "deleted", id: 7 }));
  const failure = new Error("refresh unavailable");
  let notifications = 0;
  f.editor.onDeleted = async () => { notifications++; throw failure; };
  assert.equal(await f.editor.delete(), true);
  assert.equal(f.editor.deleteError, null);
  assert.equal(f.editor.deleteRefreshError, failure);
  assert.equal(f.editor.active(), false);
  assert.equal(await f.editor.delete(), true);
  assert.equal(f.calls.length, 1);
  assert.equal(notifications, 1);
});

test("an immediate account invalidation prevents the delete transport from starting", async () => {
  const f = fixture(async () => ({ status: "deleted", id: 7 }));
  const deleting = f.editor.delete();
  f.editor.dispose();
  assert.equal(await deleting, false);
  assert.deepEqual(f.calls, []);
  assert.deepEqual(f.removed, []);
  assert.equal(f.editor.deleteError, null);
});

test("account changes while waiting for a save or delete suppress stale deletion effects", async () => {
  for (const stage of ["save", "delete"]) {
    const response = deferred(); let current = true;
    const f = fixture(() => response.promise, () => current);
    let writing;
    if (stage === "save") {
      f.editor.pending = { note: "Account A draft" };
      writing = f.editor.flush(); await tick();
    }
    const deleting = f.editor.delete(); await tick();
    current = false;
    response.resolve(stage === "save" ? saved() : { status: "deleted", id: 7 });
    assert.equal(await deleting, false);
    if (writing) assert.equal(await writing, false);
    assert.deepEqual(f.calls.map((call) => call.action), [stage === "save" ? "points/update" : "points/delete"]);
    assert.deepEqual(f.removed, []);
    assert.deepEqual(f.busy, [true], "an old operation cannot unlock a new account's controls");
    assert.equal(f.editor.deleteError, null);
    f.editor.dispose();
  }
});

test("deletion waits for a superseded writer even when Reload saved no longer owns that promise", async () => {
  const update = deferred(), read = deferred();
  const f = fixture((action) => action === "points/update" ? update.promise : action === "points/read"
    ? read.promise : Promise.resolve({ status: "deleted", id: 7 }));
  const writing = f.editor.setFavorite(true); await tick();
  const reloading = f.editor.reloadSaved(); await tick();
  const deleting = f.editor.delete(); await tick();
  read.resolve(saved({ note: "A fresh server note" }));
  assert.equal(await reloading, false, "a late Reload cannot replace a deleting editor");
  assert.deepEqual(f.calls.map((call) => call.action), ["points/update", "points/read"]);
  update.resolve(saved({ favorite: true }));
  assert.equal(await writing, false);
  assert.equal(await deleting, true);
  assert.deepEqual(f.calls.map((call) => call.action), ["points/update", "points/read", "points/delete"]);
});

test("a conflict rebase cannot issue another save after confirmed deletion starts", async () => {
  const read = deferred();
  const f = fixture((action) => {
    if (action === "points/update") return Promise.reject(new Error("editConflict"));
    if (action === "points/read") return read.promise;
    return Promise.reject(new Error("disconnected"));
  });
  const favorite = f.editor.setFavorite(true); await tick();
  const deleting = f.editor.delete(); await tick();
  read.resolve(saved());
  assert.equal(await favorite, false);
  assert.equal(await deleting, false);
  assert.deepEqual(f.calls.map((call) => call.action), ["points/update", "points/read", "points/delete"]);
  assert.deepEqual(f.editor.pending, { favorite: true }, "a failed delete keeps the original save intent available");
  assert.equal(f.editor.visibleRecord.favorite, true);
  f.editor.dispose();
});

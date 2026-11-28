import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";

const source = await readFile(new URL("../web/history-model.js", import.meta.url), "utf8");
const { languageSelection, statusFilters, statusSelection, matchesStatus } = await import("data:text/javascript;base64," + Buffer.from(source).toString("base64"));

test("Saved selects favorites independently of mastery and restores from its query filter", () => {
  assert.deepEqual(statusFilters("saved"), { favorite: true });
  assert.deepEqual(statusFilters("new"), { status: "new" });
  assert.deepEqual(statusFilters("mastered"), { status: "mastered" });
  assert.deepEqual(statusFilters(""), {});
  assert.equal(statusSelection({ favorite: true }), "saved");
  assert.equal(statusSelection({ status: "mastered" }), "mastered");
  for (const status of ["new", "mastered"]) {
    assert.equal(matchesStatus({ status, favorite: true }, "saved"), true);
    assert.equal(matchesStatus({ status, favorite: false }, "saved"), false);
  }
  assert.equal(matchesStatus({ status: "new", favorite: true }, "new"), true);
  assert.equal(matchesStatus({ status: "mastered", favorite: true }, "new"), false);
});

test("only observed languages appear, and the history always selects one language", () => {
  assert.deepEqual(languageSelection({}), { languages: [], value: "" });
  assert.deepEqual(languageSelection({ en: 2, fr: 0 }), { languages: ["en"], value: "en" });
  assert.equal(languageSelection({ en: 2, zh: 1 }).value, "en");
  assert.equal(languageSelection({ en: 2, zh: 1 }, "zh").value, "zh");
  assert.equal(languageSelection({ fr: 1 }, "en").value, "fr");
  assert.equal(languageSelection({ ja: 1, ko: 2 }, "fr").value, "ja");
});

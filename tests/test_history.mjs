import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";

const source = await readFile(new URL("../web/history-model.js", import.meta.url), "utf8");
const { languageSelection, savedFilters, savedSelection, matchesSaved } = await import("data:text/javascript;base64," + Buffer.from(source).toString("base64"));

test("Saved and Not saved use only the bookmark and restore explicit false correctly", () => {
  assert.deepEqual(savedFilters("saved"), { favorite: true });
  assert.deepEqual(savedFilters("not-saved"), { favorite: false });
  assert.deepEqual(savedFilters(""), {});
  assert.equal(savedSelection({ favorite: true }), "saved");
  assert.equal(savedSelection({ favorite: false }), "not-saved");
  for (const status of ["new", "mastered"]) {
    assert.equal(matchesSaved({ status, favorite: true }, "saved"), true);
    assert.equal(matchesSaved({ status, favorite: false }, "saved"), false);
    assert.equal(matchesSaved({ status, favorite: true }, "not-saved"), false);
    assert.equal(matchesSaved({ status, favorite: false }, "not-saved"), true);
  }
  assert.equal(matchesSaved({ status: "new" }, "not-saved"), true, "legacy records without a bookmark are not saved");
});

test("retired mastery selections cannot restore an invisible learning-status filter", () => {
  for (const status of ["new", "mastered"]) {
    assert.deepEqual(savedFilters(status), {});
    assert.equal(savedSelection({ status }), "");
    assert.equal(matchesSaved({ status: "new", favorite: false }, status), true);
    assert.equal(savedSelection({ status, favorite: true }), "saved");
    assert.equal(savedSelection({ status, favorite: false }), "not-saved");
  }
});

test("only observed languages appear, and the history always selects one language", () => {
  assert.deepEqual(languageSelection({}), { languages: [], value: "" });
  assert.deepEqual(languageSelection({ en: 2, fr: 0 }), { languages: ["en"], value: "en" });
  assert.equal(languageSelection({ en: 2, zh: 1 }).value, "en");
  assert.equal(languageSelection({ en: 2, zh: 1 }, "zh").value, "zh");
  assert.equal(languageSelection({ fr: 1 }, "en").value, "fr");
  assert.equal(languageSelection({ ja: 1, ko: 2 }, "fr").value, "ja");
});

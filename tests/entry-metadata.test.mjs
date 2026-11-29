import assert from "node:assert/strict";
import test from "node:test";
import { savedCount } from "../web/entry-metadata.js";
import { messages } from "../web/i18n.js";

test("recorded counts use the persisted encounter count and never invent missing counts", () => {
  const t = (key, { count }) => messages.en[key].replace("{count}", String(count));
  assert.equal(savedCount({ encounter_count: 1, favorite: false }, t), "Recorded 1 time");
  assert.equal(savedCount({ encounter_count: 2, favorite: true }, t), "Recorded 2 times");
  for (const encounter_count of [undefined, null, 0, -1, 1.5, "2", NaN])
    assert.equal(savedCount({ encounter_count }, t), "");
});

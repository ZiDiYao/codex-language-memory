import assert from "node:assert/strict";
import test from "node:test";
import { ACTIVITY_BASELINE_DAYS, relativeActivityDays } from "../web/activity-scale.js";

const day = (date, learning_count, fields = {}) => ({ date, learning_count, interaction_count: 0, score: 0, level: 0, ...fields });
const daily = (start, count, learning) => Array.from({ length: count }, (_, offset) =>
  day(new Date(Date.parse(`${start}T00:00:00Z`) + offset * 86_400_000).toISOString().slice(0, 10), learning));

test("seven encounters is bright for a five-per-active-day learner; five is light for a thirty-per-day learner", () => {
  for (const [usual, current, level, ratio] of [[5, 7, 4, 1.4], [30, 5, 1, 1 / 6], [5, 5, 3, 1]]) {
    const history = daily("2026-10-29", 30, usual);
    const result = relativeActivityDays([day("2026-11-28", current)], "2026-11-28", { history })[0];
    assert.equal(result.level, level);
    assert.ok(Math.abs(result.baseline - usual) < 1e-10);
    assert.ok(Math.abs(result.relative - ratio) < 1e-10);
  }
});

test("a normal day stays normal for every supported history length", () => {
  for (let length = 1; length <= ACTIVITY_BASELINE_DAYS; length++) {
    for (const usual of [1, 5, 30]) {
      const history = daily("2026-10-29", length, usual);
      const result = relativeActivityDays([day("2026-11-28", usual)], "2026-11-28", { history })[0];
      assert.equal(result.baseline, usual);
      assert.equal(result.relative, 1);
      assert.equal(result.level, 3);
    }
  }
});

test("a day uses only preceding learning and cannot lower its own relative intensity", () => {
  const input = [day("2026-11-25", 5), day("2026-11-26", 5), day("2026-11-27", 1000), day("2026-11-28", 5)];
  const result = relativeActivityDays(input, "2026-11-28");
  assert.equal(result[2].baseline, 5);
  assert.equal(result[2].level, 4);
  assert.equal(result[2].relative, 200);
  assert.ok(Math.abs(result[3].baseline - 1010 / 3) < 1e-10, "completed bursts remain part of the actual recent average");
  assert.equal(result[3].level, 1);
});

test("idle and interaction-only days stay empty without diluting a personal learning baseline", () => {
  const input = daily("2026-10-29", 30, 0);
  input[0].learning_count = 5;
  input[15].learning_count = 5;
  input[20].interaction_count = 200;
  input[20].score = 30;
  const result = relativeActivityDays([...input, day("2026-11-28", 7)], "2026-11-28");
  assert.equal(result[20].level, 0);
  assert.equal(result[20].interaction_count, 200);
  assert.equal(result.at(-1).baseline, 5);
  assert.equal(result.at(-1).level, 4);
});

test("empty histories have no invented target and the first learning day is neutral", () => {
  assert.deepEqual(relativeActivityDays([], "2026-11-28"), []);
  for (const count of [1, 7, 500]) {
    const result = relativeActivityDays([day("2026-11-28", count)], "2026-11-28")[0];
    assert.equal(result.level, 2);
    assert.equal(result.baseline, null);
    assert.equal(result.relative, null);
  }
  assert.equal(relativeActivityDays([day("2026-11-28", 0)], "2026-11-28")[0].level, 0);
});

test("today and future context are not completed comparison days", () => {
  const input = [day("2026-11-27", 7), day("2026-11-28", 7), day("2026-11-29", 0)];
  const result = relativeActivityDays(input, "2026-11-28", { history: [day("2026-11-26", 5), day("2026-11-28", 1000), day("2026-11-30", 1000)] });
  assert.equal(result[0].baseline, 5);
  assert.equal(result[0].level, 4);
  assert.equal(result[1].baseline, 6);
  assert.equal(result[1].level, 3);
  assert.deepEqual({ future: result[2].future, level: result[2].level, baseline: result[2].baseline, relative: result[2].relative },
    { future: true, level: 0, baseline: null, relative: null });
});

test("the lookback crosses New Year and leap days and expires evidence after thirty calendar days", () => {
  assert.equal(ACTIVITY_BASELINE_DAYS, 30);
  const result = relativeActivityDays([day("2027-01-01", 7)], "2027-01-01", {
    history: [day("2026-12-01", 500), day("2026-12-02", 5), day("2026-12-31", 5)],
  })[0];
  assert.equal(result.baseline, 5);
  assert.equal(result.level, 4);
  const leap = relativeActivityDays([day("2024-03-01", 7)], "2024-03-01", { history: [day("2024-02-29", 5)] })[0];
  assert.equal(leap.baseline, 5);
  const expired = relativeActivityDays([day("2026-11-28", 7)], "2026-11-28", { history: [day("2026-10-28", 30)] })[0];
  assert.equal(expired.baseline, null);
  assert.equal(expired.level, 2);
});

test("displayed data wins lookback overlaps once and results preserve input order, counts and score", () => {
  const input = Object.freeze([Object.freeze(day("2026-11-28", 7, { score: 100, level: 4, extra: "kept" })),
    Object.freeze(day("2026-11-27", 5))]);
  const history = Object.freeze([Object.freeze(day("2026-11-27", 30))]);
  const result = relativeActivityDays(input, "2026-11-28", { history });
  assert.deepEqual(result.map((item) => item.date), input.map((item) => item.date));
  assert.equal(result[0].baseline, 5);
  assert.equal(result[0].score, 100);
  assert.equal(result[0].learning_count, 7);
  assert.equal(result[0].extra, "kept");
  assert.notEqual(result[0], input[0]);
  assert.equal(history[0].learning_count, 30);
});

test("levels separate lighter, normal and above-normal days using ratios rather than absolute counts", () => {
  const history = [day("2026-11-27", 20)];
  for (const [count, level] of [[0, 0], [9, 1], [10, 2], [19, 2], [20, 3], [24, 3], [25, 4], [100, 4]])
    assert.equal(relativeActivityDays([day("2026-11-28", count)], "2026-11-28", { history })[0].level, level);
});

test("invalid dates, duplicate evidence and invalid counts do not turn into activity", () => {
  for (const run of [
    () => relativeActivityDays([day("2026-02-30", 1)], "2026-11-28"),
    () => relativeActivityDays([day("2026-11-28", -1)], "2026-11-28"),
    () => relativeActivityDays([day("2026-11-28", NaN)], "2026-11-28"),
    () => relativeActivityDays([day("2026-11-28", 1.5)], "2026-11-28"),
    () => relativeActivityDays([day("2026-11-28", 1), day("2026-11-28", 2)], "2026-11-28"),
    () => relativeActivityDays([], "2026-11-28", { history: [day("2026-11-27", 1), day("2026-11-27", 2)] }),
    () => relativeActivityDays([], "invalid"),
  ]) assert.throws(run, TypeError);
});

test("quiz answers contribute to the activity baseline without becoming new encounters", () => {
  const input = Object.freeze([Object.freeze(day("2026-11-28", 0, { quiz_count: 7 }))]);
  const history = Object.freeze([Object.freeze(day("2026-11-27", 2, { quiz_count: 3 }))]);
  const result = relativeActivityDays(input, "2026-11-28", { history })[0];
  assert.equal(result.baseline, 5);
  assert.equal(result.relative, 1.4);
  assert.equal(result.level, 4);
  assert.equal(result.learning_count, 0);
  assert.equal(result.quiz_count, 7);
  assert.equal(history[0].learning_count, 2);
  assert.equal(history[0].quiz_count, 3);
  for (const quiz_count of [null, -1, NaN, 1.5, "2"])
    assert.throws(() => relativeActivityDays([day("2026-11-28", 0, { quiz_count })], "2026-11-28"), TypeError);
});

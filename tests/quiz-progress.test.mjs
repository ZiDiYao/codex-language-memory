import assert from "node:assert/strict";
import test from "node:test";
import { QuizProgress } from "../web/quiz-progress.js";

function node() {
  return { style: {}, effects: [], animate(frames, options) {
    let finish, reject;
    const effect = { frames, options, canceled: false,
      finished: new Promise((yes, no) => { finish = yes; reject = no; }),
      finish() { finish(); }, cancel() { this.canceled = true; reject(new Error("canceled")); } };
    this.effects.push(effect);
    return effect;
  } };
}
function fixture() {
  const fill = node(), head = node(), streak = node(), listeners = new Set();
  const preference = { matches: false, addEventListener(_, handler) { listeners.add(handler); }, removeEventListener(_, handler) { listeners.delete(handler); } };
  let computed;
  const view = new QuizProgress({ fill, head, streak, preference, readStyle: () => ({ transform: computed ?? fill.style.transform }) });
  return { view, fill, head, streak, listeners, computed: (value) => { computed = value; },
    reduce(value = true) { preference.matches = value; for (const listener of listeners) listener(); } };
}
const session = (answered = 0, total = 10, id = "round") => ({ id, answered, total });

test("only a confirmed answer advance rushes then settles once without exceeding server progress", () => {
  const f = fixture();
  f.view.update(session(), 1);
  assert.equal(f.fill.effects.length, 0, "starting a round never surges");
  f.view.update(session(1), 1);
  assert.equal(f.fill.style.transform, "scaleX(0.1)");
  const effect = f.fill.effects[0];
  assert.equal(effect.options.duration, 600);
  assert.equal(effect.options.fill, "none");
  assert.equal(effect.options.iterations, undefined, "there is no repeating shimmer");
  assert.equal(effect.frames[0].transform, "scaleX(0)");
  assert.equal(effect.frames.at(-1).transform, "scaleX(0.1)");
  assert.equal(Number(effect.frames[1].transform.match(/\(([^)]+)\)/)[1]), .09000000000000001);
  assert.equal(effect.frames[1].offset, .48, "most distance is covered in the early rush");
  assert.equal(f.head.effects.length, 1);
  assert.equal(f.streak.effects.length, 1);
  assert.equal(f.head.effects[0].frames.at(-1).opacity, 0);
  assert.equal(f.streak.effects[0].frames.at(-1).opacity, 0);
  f.view.update(session(1), 1);
  f.view.update(session(1), 1);
  assert.equal(f.fill.effects.length, 1, "duplicate feedback, locale, and practice rerenders never replay the effect");
  assert.equal(effect.canceled, false, "the second render must let the accepted advance finish");
});

test("retargeting samples the current visual scale before cancel and stale completion cannot erase newer motion", async () => {
  const f = fixture();
  f.view.update(session(), 1);
  f.view.update(session(1), 1);
  const first = f.fill.effects[0];
  f.computed("matrix(0.065, 0, 0, 1, 0, 0)");
  f.view.update(session(2), 1);
  assert.equal(first.canceled, true);
  assert.equal(f.fill.effects[1].frames[0].transform, "scaleX(0.065)");
  assert.equal(f.fill.effects[1].frames.at(-1).transform, "scaleX(0.2)");
  assert.equal(f.head.effects[1].frames[0].left, "6.5%");
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(f.view.animations.length, 3, "a canceled prior completion cannot clear the current effect handles");
  assert.equal(f.fill.style.transform, "scaleX(0.2)");
});

test("new sessions, accounts, denominator changes, regressions and resets snap silently", () => {
  const f = fixture();
  f.view.update(session(1), 1);
  assert.equal(f.fill.effects.length, 0, "a first snapshot at a nonzero count is not a new response");
  f.view.update(session(2), 1);
  const active = f.fill.effects[0];
  f.view.update(session(2, 8), 1);
  assert.equal(active.canceled, true);
  assert.equal(f.fill.style.transform, "scaleX(0.25)");
  f.view.update(session(3, 7), 1);
  f.view.update(session(1, 7), 1);
  f.view.update(session(2, 7, "new-round"), 1);
  f.view.update(session(3, 7, "new-round"), 2);
  assert.equal(f.fill.effects.length, 1, "skip/removal, regression, new identity and account changes never celebrate");
  f.view.reset();
  assert.equal(f.fill.style.transform, "scaleX(0)");
  assert.equal(f.head.style.opacity, "0");
  assert.equal(f.streak.style.opacity, "0");
  f.view.update(session(4, 7, "new-round"), 2);
  assert.equal(f.fill.effects.length, 1, "reopening cannot replay a prior round's progress");
});

test("reduced motion snaps to current truth and cancels every running decorative effect", () => {
  const f = fixture();
  f.view.update(session(), 1);
  f.view.update(session(1), 1);
  f.reduce();
  assert.equal(f.fill.effects[0].canceled, true);
  assert.equal(f.head.effects[0].canceled, true);
  assert.equal(f.streak.effects[0].canceled, true);
  assert.equal(f.fill.style.transform, "scaleX(0.1)");
  assert.equal(f.head.style.opacity, "0");
  f.view.update(session(2), 1);
  assert.equal(f.fill.style.transform, "scaleX(0.2)");
  assert.equal(f.fill.effects.length, 1);
  f.reduce(false);
  f.view.update(session(2), 1);
  assert.equal(f.fill.effects.length, 1, "turning motion back on cannot replay a consumed response");
  f.view.dispose();
  assert.equal(f.listeners.size, 0);
  f.view.update(session(), 1);
  assert.equal(f.listeners.size, 1, "a retained page can listen again when the user starts another round");
});

test("unavailable or partially failed animation support still settles truthful progress without stale glow", async () => {
  for (const partial of [false, true]) {
    const f = fixture();
    f.view.update(session(), 1);
    if (partial) f.head.animate = () => { throw new Error("unsupported animation"); };
    else f.fill.animate = undefined;
    f.view.update(session(1), 1);
    assert.equal(f.fill.style.transform, "scaleX(0.1)");
    assert.equal(f.head.style.left, "10%");
    assert.equal(f.head.style.opacity, "0");
    assert.equal(f.streak.style.opacity, "0");
    assert.equal(f.view.animations.length, 0);
    await Promise.resolve();
  }
});

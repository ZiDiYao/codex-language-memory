import assert from "node:assert/strict";
import test from "node:test";
import { QuizSuccessSound } from "../web/quiz-sound.js";

function deferred() {
  let resolve, reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

function contextFixture({ state = "running", resume } = {}) {
  const events = [], oscillators = [], gains = [];
  const parameter = () => ({
    settings: [], ramps: [],
    setValueAtTime(value, at) { this.settings.push({ value, at }); },
    exponentialRampToValueAtTime(value, at) { this.ramps.push({ value, at }); },
  });
  const context = {
    state, currentTime: 12, destination: {}, closes: 0,
    resume() {
      events.push("resume");
      return resume ? resume(context) : Promise.resolve().then(() => { context.state = "running"; });
    },
    close() { this.closes++; this.state = "closed"; return Promise.resolve(); },
    createOscillator() {
      const oscillator = {
        frequency: parameter(), starts: [], stops: [], connections: [], disconnects: 0,
        connect(target) { this.connections.push(target); },
        disconnect() { this.disconnects++; },
        start(at) { this.starts.push(at); },
        stop(at) { this.stops.push(at); },
        finish() { this.onended?.(); },
      };
      oscillators.push(oscillator);
      return oscillator;
    },
    createGain() {
      const gain = {
        gain: parameter(), connections: [], disconnects: 0,
        connect(target) { this.connections.push(target); },
        disconnect() { this.disconnects++; },
      };
      gains.push(gain);
      return gain;
    },
  };
  return { context, events, oscillators, gains };
}

test("arming resumes Web Audio synchronously and stays silent until a confirmed result can play", async () => {
  const activation = deferred();
  const f = contextFixture({ state: "suspended", resume: () => activation.promise });
  const sound = new QuizSuccessSound({ createContext: () => { f.events.push("create"); return f.context; } });
  const token = sound.arm();
  f.events.push("waiting for answer");
  assert.deepEqual(f.events, ["create", "resume", "waiting for answer"]);
  assert.equal(f.oscillators.length, 0);
  f.context.state = "running";
  activation.resolve();
  assert.equal(await sound.playOnce("accepted-answer", token), true);
  assert.equal(f.oscillators.length, 2);
  sound.reset();
});

test("one accepted key produces two short low-gain ascending tones and concurrent duplicates stay silent", async () => {
  const f = contextFixture();
  const sound = new QuizSuccessSound({ createContext: () => f.context });
  const token = sound.arm();
  const first = sound.playOnce("question-1", token);
  assert.equal(await sound.playOnce("question-1", token), false);
  assert.equal(await first, true);
  assert.equal(await sound.playOnce("question-1", token), false);
  assert.equal(f.oscillators.length, 2);
  assert.equal(f.gains.length, 2);
  const pitches = f.oscillators.map((oscillator) => oscillator.frequency.settings[0].value);
  assert.ok(pitches[0] > 200 && pitches[0] < pitches[1] && pitches[1] < 4000);
  assert.ok(f.oscillators[0].starts[0] < f.oscillators[1].starts[0]);
  for (const [index, oscillator] of f.oscillators.entries()) {
    const gain = f.gains[index];
    assert.equal(oscillator.type, "sine");
    assert.deepEqual(oscillator.connections, [gain]);
    assert.deepEqual(gain.connections, [f.context.destination]);
    const duration = oscillator.stops[0] - oscillator.starts[0];
    assert.ok(duration > 0 && duration < .4, "each tone ends promptly");
    assert.ok(oscillator.stops[0] - f.context.currentTime < .4, "the whole confirmation remains brief");
    const envelope = [...gain.gain.settings, ...gain.gain.ramps];
    assert.ok(envelope.every(({ value }) => value > 0 && value <= .05), "the signal has a low-gain envelope");
    assert.ok(gain.gain.ramps.at(-1).value < Math.max(...envelope.map(({ value }) => value)), "the tone fades out");
    oscillator.finish();
    assert.equal(oscillator.disconnects, 1);
    assert.equal(gain.disconnects, 1);
  }
  sound.reset();
});

test("stop silences active voices and prevents an older activation from playing later", async () => {
  const f = contextFixture();
  const sound = new QuizSuccessSound({ createContext: () => f.context });
  assert.equal(await sound.playOnce("playing", sound.arm()), true);
  sound.stop();
  for (const [index, oscillator] of f.oscillators.entries()) {
    assert.equal(oscillator.stops.length, 2);
    assert.equal(oscillator.stops.at(-1), undefined, "stop requests immediate silence");
    assert.equal(oscillator.disconnects, 1);
    assert.equal(f.gains[index].disconnects, 1);
  }
  const activation = deferred();
  const delayed = contextFixture({ state: "suspended", resume: () => activation.promise });
  const pendingSound = new QuizSuccessSound({ createContext: () => delayed.context });
  const playing = pendingSound.playOnce("late", pendingSound.arm());
  pendingSound.stop();
  delayed.context.state = "running";
  activation.resolve();
  assert.equal(await playing, false);
  assert.equal(delayed.oscillators.length, 0);
  sound.reset(); pendingSound.reset();
});

test("reset closes the old context, cancels delayed playback and permits the same key in a new lifecycle", async () => {
  const activation = deferred();
  const old = contextFixture({ state: "suspended", resume: () => activation.promise }), next = contextFixture();
  let contexts = 0;
  const sound = new QuizSuccessSound({ createContext: () => (++contexts === 1 ? old : next).context });
  const playing = sound.playOnce("question", sound.arm());
  sound.reset();
  assert.equal(old.context.closes, 1);
  activation.resolve();
  assert.equal(await playing, false);
  assert.equal(old.oscillators.length, 0);
  assert.equal(await sound.playOnce("question", sound.arm()), true);
  assert.equal(contexts, 2);
  assert.equal(next.oscillators.length, 2);
  sound.reset();
});

test("a changed permission or a closed context suppresses playback after asynchronous activation", async () => {
  for (const change of ["permission", "closed"]) {
    const activation = deferred(), f = contextFixture({ state: "suspended", resume: () => activation.promise });
    let allowed = true;
    const sound = new QuizSuccessSound({ createContext: () => f.context, canPlay: () => allowed });
    const playing = sound.playOnce(change, sound.arm());
    f.context.state = "running";
    if (change === "permission") allowed = false;
    activation.resolve();
    if (change === "closed") f.context.state = "closed";
    assert.equal(await playing, false);
    assert.equal(f.oscillators.length, 0);
    sound.reset();
  }
});

test("a fresh arm invalidates a previous gesture token and an initial playback denial stays silent", async () => {
  const f = contextFixture();
  let allowed = true;
  const sound = new QuizSuccessSound({ createContext: () => f.context, canPlay: () => allowed });
  const oldToken = sound.arm(), currentToken = sound.arm();
  assert.equal(await sound.playOnce("old", oldToken), false);
  allowed = false;
  assert.equal(await sound.playOnce("denied", currentToken), false);
  assert.equal(f.oscillators.length, 0);
  allowed = true;
  assert.equal(await sound.playOnce("denied", currentToken), true);
  sound.reset();
});

test("rejected, hanging or unavailable audio activation fails quietly without scheduling a tone", async () => {
  for (const resume of [() => Promise.reject(new Error("Audio blocked")), () => new Promise(() => {})]) {
    const f = contextFixture({ state: "suspended", resume });
    const sound = new QuizSuccessSound({ createContext: () => f.context, activationTimeoutMs: 5 });
    assert.equal(await sound.playOnce("quiet failure", sound.arm()), false);
    assert.equal(f.oscillators.length, 0);
    sound.reset();
  }
  for (const createContext of [() => null, () => { throw new Error("Audio unavailable"); }]) {
    const sound = new QuizSuccessSound({ createContext });
    assert.equal(sound.arm(), null);
    assert.equal(await sound.playOnce("unavailable", null), false);
    sound.reset();
  }
});

test("audio node failures cannot escape playback and partially created voices are stopped", async () => {
  const f = contextFixture();
  const createOscillator = f.context.createOscillator;
  let calls = 0;
  f.context.createOscillator = () => {
    if (++calls === 2) throw new Error("Audio device disappeared");
    return createOscillator();
  };
  const sound = new QuizSuccessSound({ createContext: () => f.context });
  assert.equal(await sound.playOnce("interrupted", sound.arm()), false);
  assert.equal(f.oscillators.length, 1);
  assert.equal(f.oscillators[0].stops.at(-1), undefined);
  assert.equal(f.oscillators[0].disconnects, 1);
  assert.equal(f.gains[0].disconnects, 1);
  sound.reset();
});

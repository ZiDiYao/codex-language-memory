import assert from "node:assert/strict";
import test from "node:test";
import { speechSupportsLanguage, renderSpeechButton } from "../web/speech-capabilities.js";

const english = { cloud_speech: true, speech_languages: ["en"] };

test("configured language families accept English variants without permitting other languages", () => {
  for (const language of ["en", "en-US", "en-GB", "EN-ca"]) assert.equal(speechSupportsLanguage(english, language), true, language);
  for (const language of ["ko", "ko-KR", "zh", "fr", "english", "en_uk", "", undefined])
    assert.equal(speechSupportsLanguage(english, language), false, language);
  const regional = { cloud_speech: true, speech_languages: ["en-US"] };
  assert.equal(speechSupportsLanguage(regional, "en-US"), true);
  for (const language of ["en", "en-GB"]) assert.equal(speechSupportsLanguage(regional, language), false);
});

test("missing, disabled or malformed capability metadata fails closed; explicit null is unrestricted", () => {
  for (const capabilities of [undefined, {}, { cloud_speech: true }, { cloud_speech: false, speech_languages: null },
    { cloud_speech: true, speech_languages: [] }, { cloud_speech: true, speech_languages: "en" },
    { cloud_speech: true, speech_languages: ["en", null] }]) assert.equal(speechSupportsLanguage(capabilities, "en"), false);
  assert.equal(speechSupportsLanguage({ cloud_speech: true, speech_languages: null }, "ko-KR"), true);
  assert.equal(speechSupportsLanguage({ cloud_speech: true, speech_languages: null }, undefined), false);
});

test("mixed record buttons retain per-record availability across relabel, settings and account refreshes", () => {
  const buttons = ["en", "en-US", "ko", "ko-KR"].map((language) => {
    const button = { dataset: {}, title: "Listen" };
    renderSpeechButton(button, english, language);
    return button;
  });
  assert.deepEqual(buttons.map((button) => [button.hidden, button.disabled]), [[false, false], [false, false], [true, true], [true, true]]);
  // Relabeling and leaving an unrelated delete operation must not reveal a Korean control.
  for (const button of buttons) {
    button.title = "发音";
    renderSpeechButton(button, english, button.dataset.speechLanguage, { busy: true });
    assert.equal(button.disabled, true);
    renderSpeechButton(button, english, button.dataset.speechLanguage);
  }
  assert.deepEqual(buttons.map((button) => button.hidden), [false, false, true, true]);
  // A lost provider or account pause disables existing controls, then a new account restores only its languages.
  for (const button of buttons) renderSpeechButton(button, undefined, button.dataset.speechLanguage);
  assert.equal(buttons.every((button) => button.hidden && button.disabled), true);
  for (const button of buttons) renderSpeechButton(button, english, button.dataset.speechLanguage, { enabled: false });
  assert.equal(buttons.every((button) => button.hidden && button.disabled), true);
  for (const button of buttons) renderSpeechButton(button, english, button.dataset.speechLanguage);
  assert.deepEqual(buttons.map((button) => [button.hidden, button.disabled]), [[false, false], [false, false], [true, true], [true, true]]);
  renderSpeechButton(buttons[0], english, "ko-KR");
  assert.equal(buttons[0].hidden && buttons[0].disabled, true, "editing a record's language updates its existing control");
});

// The backend advertises the configured provider, not the vendor's full catalog.
function languageCode(value) {
  return typeof value === "string" && /^[a-z]{2,3}(?:-[a-z0-9]{2,8})*$/i.test(value) ? value.toLowerCase() : null;
}

export function speechSupportsLanguage(capabilities, language) {
  const code = languageCode(language);
  if (capabilities?.cloud_speech !== true || !code) return false;
  const supported = capabilities.speech_languages;
  if (supported === null) return true;
  if (!Array.isArray(supported) || supported.some((item) => !languageCode(item))) return false;
  return supported.some((item) => {
    const candidate = languageCode(item);
    return code === candidate || code.startsWith(`${candidate}-`);
  });
}

export function renderSpeechButton(button, capabilities, language, { enabled = true, busy = false } = {}) {
  button.dataset.speechLanguage = language || "";
  button.dataset.speechBusy = String(busy);
  const supported = enabled && speechSupportsLanguage(capabilities, language);
  button.hidden = !supported;
  button.disabled = busy || !supported;
  return supported;
}

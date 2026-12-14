import { Auth0Client } from "@auth0/auth0-spa-js";
import { PublicClientApplication } from "@azure/msal-browser";
import { createEntraClient, msalOptions } from "./entra-auth.js";
import { createEmailAuthClient } from "./email-auth.js";
import { createEmailLogin } from "./email-login.js";
import { messages } from "./i18n.js";
import { applyCloudMessages, detectCloudLocale } from "./cloud-i18n.js";
import { auth0Options, CloudAuthError, CloudSession, completeCloudCallback } from "./cloud-auth.js";
import { createCloudTransport, validateCloudConfig } from "./cloud-transport.js";
import { createCloudProfile, loginRedirectOptions } from "./cloud-profile.js";
import { openDialog, closeDialog } from "./motion.js";
import { createBrowserHistoryStorage } from "./history-position.js";

const $ = (selector) => document.querySelector(selector);
const locale = detectCloudLocale(navigator.languages || [navigator.language]);
document.documentElement.lang = locale;
applyCloudMessages("Sayrove");
function t(key) { return messages[document.documentElement.lang]?.[key] || messages.en[key]; }
function translateShell() {
  for (const node of document.querySelectorAll("[data-cloud-copy]")) node.textContent = t(node.dataset.cloudCopy);
  document.title = t("appTitle");
}
function status(key) {
  const node = $("#cloud-auth-status");
  node.dataset.cloudCopy = key;
  node.textContent = t(key);
}
function sessionMessage(key, login = true) {
  const banner = $("#cloud-session");
  const message = $("#cloud-session-message");
  message.dataset.i18n = key;
  message.textContent = t(key);
  $("#cloud-session-login").hidden = !login;
  banner.hidden = false;
}
translateShell();
status("cloudLoading");
// Browser back/forward caching must not restore a previous account's library.
window.addEventListener("pagehide", () => { emailLogin?.dispose(); runtime?.saveHistoryPosition?.(); runtime?.stopPronunciation?.(); runtime?.activity?.invalidate(); runtime?.invalidateLearningInstructions?.(); runtime?.invalidateSavedCounts?.(); runtime?.invalidateFeedbackContact?.(); $("main").hidden = true; });
window.addEventListener("pageshow", (event) => { if (event.persisted) window.location.reload(); });
let client;
let session;
let runtime;
let navigating = false;
let currentConfig;
let emailLogin;
function authIssuer(config) { return config.authProvider === "entra" ? config.entraIssuer : `https://${config.auth0Domain}/`; }
const profile = createCloudProfile({
  trigger: $("#cloud-profile-open"), panel: $("#cloud-profile"),
  primary: $("#cloud-profile-name"), secondary: $("#cloud-profile-email"),
  statusNode: $("#cloud-profile-status"), t, openDialog, closeDialog,
});

async function login(mode = "login") {
  if (!client || navigating) return;
  // A previously mounted library is discarded before changing account. SDK
  // memory and the app document are rebuilt together, preserving draft guards.
  if ((client.usesPopup || client.usesEmail) && runtime) { window.location.reload(); return; }
  if (client.usesEmail) { emailLogin?.focus(); return; }
  navigating = true;
  document.querySelectorAll("[data-cloud-login]").forEach((button) => { button.disabled = true; });
  status("cloudSigningIn");
  try {
    // A new document after the callback clears every previous account's UI state.
    // Existing beforeunload protection warns if an expired session has a draft.
    await client.loginWithRedirect(client.usesPopup ? undefined : loginRedirectOptions(mode));
    if (client.usesPopup) await mountLibrary(currentConfig);
  } catch {
    status("cloudAuthFailure");
    if (!$("main").hidden) sessionMessage("cloudAuthFailure");
  } finally {
    navigating = false;
    document.querySelectorAll("[data-cloud-login]").forEach((button) => { button.disabled = false; });
  }
}
document.querySelectorAll("[data-cloud-login]").forEach((button) => button.addEventListener("click", () => login(button.dataset.cloudLogin)));
$("#cloud-logout").addEventListener("click", async () => {
  if (!session || navigating) return;
  profile.close();
  navigating = true;
  $("#cloud-logout").disabled = true;
  try {
    if (!(await session.signOut(() => runtime.beforeAccountChange(), window.location.origin)))
      sessionMessage("cloudUnsavedDraft", false);
  } catch { sessionMessage("cloudAuthFailure"); }
  finally { navigating = false; $("#cloud-logout").disabled = false; }
});

async function initialize() {
  try {
    const response = await fetch("/config.json", { cache: "no-store", credentials: "same-origin", signal: AbortSignal.timeout(10000) });
    if (!response.ok) throw new Error();
    const config = validateCloudConfig(await response.json(), window.location.origin);
    currentConfig = config;
    applyCloudMessages(config.appName);
    translateShell();
    client = config.authProvider === "entra" && config.entraEmailOtp
      ? createEmailAuthClient(config, { onSignedOut: () => window.location.replace(window.location.origin) })
      : config.authProvider === "entra" ? createEntraClient(new PublicClientApplication(msalOptions(config, window.location.origin)), config, window.location.origin)
      : new Auth0Client(auth0Options(config, window.location.origin));
    await client.initialize?.();
    session = new CloudSession(client, {
      issuer: authIssuer(config),
      onRequired: (reason) => {
        runtime?.stopPronunciation?.();
        runtime?.activity?.invalidate();
        runtime?.invalidateLearningInstructions?.();
        runtime?.invalidateHistoryPosition?.();
        runtime?.invalidateSavedCounts?.();
        runtime?.invalidateFeedbackContact?.();
        profile.setStatus("accountSignedOut");
        sessionMessage(reason === "accountChanged" ? "cloudAccountChanged" : "cloudSessionExpired");
      },
    });
    if (client.usesEmail) {
      // Inline email login starts only after a user submits the Sayrove form.
      // No hosted login, callback processing, silent SSO or cookies are used.
      $("#cloud-hosted-login").hidden = true;
      $("#cloud-auth-status").hidden = true;
      emailLogin = createEmailLogin({ root: $("#cloud-email-login"), client, locale,
        onAuthenticated: () => {
          if (session.blocked) throw new CloudAuthError();
          return mountLibrary(config);
        } });
      $("#cloud-session-login").disabled = false;
      return;
    }
    if (!(await completeCloudCallback(client, window.location, window.history))) {
      // Memory caching intentionally avoids persisted bearer/refresh tokens.
      // A provider session may restore silently; otherwise the learner signs in.
      try { await client.checkSession(); } catch { /* Present the explicit sign-in action below. */ }
    }
    document.querySelectorAll("[data-cloud-login]").forEach((button) => { button.disabled = false; });
    await mountLibrary(config);
  } catch {
    // SDK and provider errors can contain callback details; never print them.
    status("cloudAuthFailure");
    if (client) document.querySelectorAll("[data-cloud-login]").forEach((button) => { button.disabled = false; });
  }
}
async function mountLibrary(config) {
  if (!(await client.isAuthenticated())) { status("cloudLoginHelp"); return; }
  await session.getToken();
  profile.setStatus("accountSignedIn");
  const user = await client.getUser();
  profile.setUser(user);
  runtime = {
    ...createCloudTransport({ apiBaseUrl: config.apiBaseUrl, session }),
    beforeAccountChange: async () => true,
    isPaused: () => session.blocked,
    historyStorage: createBrowserHistoryStorage({ apiBaseUrl: config.apiBaseUrl,
      issuer: authIssuer(config), subject: user?.sub }),
  };
  globalThis.languageMemoryRuntime = runtime;
  $("#cloud-auth").hidden = true;
  $("main").hidden = false;
  try { await import("./app.js"); }
  catch (error) {
    $("#cloud-auth").hidden = false; $("main").hidden = true;
    throw error;
  }
}
initialize();

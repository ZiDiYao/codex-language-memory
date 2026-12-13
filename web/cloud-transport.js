import { CloudAuthError } from "./cloud-auth.js";
import { validateEntraConfig } from "./entra-config.js";

function identifier(value) {
  if (!Number.isSafeInteger(value) || value < 1) throw new Error("invalid");
  return String(value);
}

function quizIdentifier(value) {
  if (typeof value !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value))
    throw new Error("invalid");
  return value;
}

function target(action, arguments_) {
  const get = (path) => ({ method: "GET", path });
  switch (action) {
    case "settings/read": return get("/v1/settings");
    case "feedback/contact":
      if (Object.keys(arguments_).length) throw new Error("invalid");
      return get("/v1/feedback/contact");
    case "settings/update": return { method: "PATCH", path: "/v1/settings", body: arguments_ };
    case "languages/list": return get("/v1/languages");
    case "changes/read": return get("/v1/changes");
    case "activity/read": {
      if (Object.keys(arguments_).some((key) => !["timezone", "year"].includes(key)) || typeof arguments_.timezone !== "string" ||
          !/^[A-Za-z][A-Za-z0-9_+./-]{0,79}$/.test(arguments_.timezone) ||
          (arguments_.year !== undefined && (!Number.isInteger(arguments_.year) || arguments_.year < 1970 || arguments_.year > 9999)))
        throw new Error("invalid");
      return { ...get("/v1/activity"), query: { timezone: arguments_.timezone,
        ...(arguments_.year === undefined ? {} : { year: arguments_.year }) } };
    }
    case "activity/events": {
      if (Object.keys(arguments_).some((key) => key !== "events") || !Array.isArray(arguments_.events) ||
          !arguments_.events.length || arguments_.events.length > 20) throw new Error("invalid");
      const events = arguments_.events.map((event) => {
        if (!event || typeof event !== "object" || Array.isArray(event) ||
            Object.keys(event).some((key) => !["event_id", "kind", "occurred_at"].includes(key)) ||
            typeof event.event_id !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(event.event_id) ||
            !["button", "pronunciation"].includes(event.kind) || typeof event.occurred_at !== "string" ||
            !Number.isFinite(Date.parse(event.occurred_at)) || new Date(event.occurred_at).toISOString() !== event.occurred_at)
          throw new Error("invalid");
        return { event_id: event.event_id, kind: event.kind, occurred_at: event.occurred_at };
      });
      return { method: "POST", path: "/v1/activity/events", body: { events } };
    }
    case "points/query": return { ...get("/v1/points"), query: arguments_ };
    case "points/save-counts": return { ...get("/v1/points/save-counts"), query: arguments_ };
    case "quiz/preview": return { method: "POST", path: "/v1/quiz/preview", body: arguments_ };
    case "quiz/start": return { method: "POST", path: "/v1/quiz/sessions", body: arguments_ };
    case "quiz/read": {
      if (Object.keys(arguments_).some((key) => key !== "session_id")) throw new Error("invalid");
      return get("/v1/quiz/sessions/" + quizIdentifier(arguments_.session_id));
    }
    case "quiz/image": {
      if (Object.keys(arguments_).some((key) => !["session_id", "question_id"].includes(key))) throw new Error("invalid");
      return get("/v1/quiz/sessions/" + quizIdentifier(arguments_.session_id) + "/questions/" + quizIdentifier(arguments_.question_id) + "/image");
    }
    case "quiz/abandon": {
      if (Object.keys(arguments_).some((key) => key !== "session_id")) throw new Error("invalid");
      return { method: "POST", path: "/v1/quiz/sessions/" + quizIdentifier(arguments_.session_id) + "/abandon", body: {} };
    }
    case "quiz/answer":
    case "quiz/next": {
      const { session_id, ...body } = arguments_;
      const allowed = action === "quiz/answer" ? ["question_id", "answer", "answer_kind", "request_id"] : ["question_id", "request_id"];
      if (Object.keys(body).some((key) => !allowed.includes(key))) throw new Error("invalid");
      if (action === "quiz/answer" && (body.answer_kind !== undefined && !["typed", "unknown"].includes(body.answer_kind)
          || body.answer_kind === "unknown" && Object.hasOwn(body, "answer"))) throw new Error("invalid");
      quizIdentifier(body.question_id);
      return { method: "POST", path: "/v1/quiz/sessions/" + quizIdentifier(session_id) +
        (action === "quiz/answer" ? "/answers" : "/next"), body };
    }
    case "scenes/list": return { ...get("/v1/scenes"), query: arguments_ };
    case "points/read": return get("/v1/points/" + identifier(arguments_.record_id));
    case "points/image":
      if (Object.keys(arguments_).some((key) => key !== "record_id")) throw new Error("invalid");
      return get("/v1/points/" + identifier(arguments_.record_id) + "/image");
    case "points/view":
      if (Object.keys(arguments_).some((key) => key !== "record_id")) throw new Error("invalid");
      return { method: "POST", path: "/v1/points/" + identifier(arguments_.record_id) + "/view" };
    case "points/delete": return { method: "DELETE", path: "/v1/points/" + identifier(arguments_.record_id) };
    case "points/update": return {
      method: "PATCH", path: "/v1/points/" + identifier(arguments_.record_id),
      body: { patch: arguments_.patch, ...(arguments_.expected_revision !== undefined ? { expected_revision: arguments_.expected_revision } : {}) },
    };
    default: throw new Error("unavailable");
  }
}

export function createCloudTransport({ apiBaseUrl, session, fetchImpl = globalThis.fetch }) {
  const base = new URL(apiBaseUrl);
  return {
    capabilities: Object.freeze({ export: false, speech: true }),
    async request(route, payload) {
      // Unsupported local-only operations never fall back to loopback or MCP.
      let operation;
      if (route === "audio") {
        if (!payload || Object.keys(payload).some((key) => !["record_id", "expected_epoch", "quiz_session_id", "quiz_question_id"].includes(key)))
          throw new Error("invalid");
        identifier(payload.record_id);
        if ((payload.quiz_session_id === undefined) !== (payload.quiz_question_id === undefined)) throw new Error("invalid");
        operation = { method: "GET", path: payload.quiz_session_id === undefined
          ? "/v1/points/" + identifier(payload.record_id) + "/audio"
          : "/v1/quiz/sessions/" + quizIdentifier(payload.quiz_session_id) + "/questions/" +
            quizIdentifier(payload.quiz_question_id) + "/audio" };
      } else {
        if (route !== "api" || !payload || typeof payload.action !== "string") throw new Error("unavailable");
        operation = target(payload.action, payload.arguments || {});
      }
      const url = new URL(operation.path, base);
      for (const [key, value] of Object.entries(operation.query || {})) {
        if (value === null || value === undefined) continue;
        if (!["string", "boolean", "number"].includes(typeof value)) throw new Error("invalid");
        url.searchParams.set(key, String(value));
      }
      const token = await session.getToken();
      session.assertActive();
      const epoch = session.epoch;
      const headers = { Authorization: "Bearer " + token };
      if (operation.body !== undefined) headers["Content-Type"] = "application/json";
      let response;
      try {
        response = await fetchImpl(url.href, {
          method: operation.method, headers, credentials: "omit", cache: "no-store", redirect: "error",
          signal: AbortSignal.timeout(15000),
          ...(operation.body !== undefined ? { body: JSON.stringify(operation.body) } : {}),
        });
      } catch {
        session.assertActive(epoch);
        throw new Error("disconnected");
      }
      session.assertActive(epoch);
      if (response.status === 401) {
        session.pause("authenticationRequired");
        throw new CloudAuthError();
      }
      return response;
    },
  };
}

export function validateCloudConfig(value, origin) {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("unavailable");
  const provider = value.authProvider ?? "auth0";
  if (!["auth0", "entra"].includes(provider)) throw new Error("unavailable");
  for (const key of ["appName", "apiBaseUrl", ...(provider === "auth0" ? ["auth0Domain", "auth0ClientId", "audience"] : [])])
    if (typeof value[key] !== "string" || !value[key].trim()) throw new Error("unavailable");
  if (value.appName.length > 80 || /[\x00-\x1f\x7f]/.test(value.appName) || (provider === "auth0" &&
      (!/^[a-zA-Z0-9.-]+(?::\d+)?$/.test(value.auth0Domain) || value.auth0Domain.includes(".."))))
    throw new Error("unavailable");
  const api = new URL(value.apiBaseUrl);
  const page = new URL(origin);
  const local = (hostname) => ["localhost", "127.0.0.1", "[::1]"].includes(hostname);
  if (api.username || api.password || api.search || api.hash || api.pathname !== "/" ||
      (api.protocol !== "https:" && !(api.protocol === "http:" && local(api.hostname) && local(page.hostname)))) throw new Error("unavailable");
  if (provider === "entra") return Object.freeze({ appName: value.appName, apiBaseUrl: api.origin, ...validateEntraConfig(value) });
  const audience = new URL(value.audience);
  if (audience.username || audience.password || audience.hash || audience.search ||
      (audience.protocol !== "https:" && !(audience.protocol === "http:" && local(audience.hostname) && local(page.hostname)))) throw new Error("unavailable");
  return Object.freeze({ ...value, apiBaseUrl: api.origin });
}

import { AuthenticationError, authenticate, createTokenVerifier } from "./auth.js";
import { handleMcpRequest } from "./mcp.js";
import { parse, ValidationError } from "./schemas.js";
import { MAX_DESKTOP_IMPORT_BODY } from "./desktop-import.js";
import { SpeechError, speechLanguages } from "./speech.js";
import { ACTIVITY_MAX_BODY } from "./activity.js";
import { EmailAuthError } from './email-auth.js';
import { isIP } from 'node:net';

export const MAX_BODY = 1024 * 1024;
const REST_METHODS = Object.freeze({
  '/v1/auth/email/start': ['POST'], '/v1/auth/email/verify': ['POST'], '/v1/auth/email/resend': ['POST'],
  '/v1/auth/email/refresh': ['POST'], '/v1/auth/email/logout': ['POST'],
  "/v1/settings": ["GET", "PATCH"], "/v1/points": ["GET"], "/v1/captures": ["POST"], "/v1/observations": ["POST"],
  "/v1/points/save-counts": ["GET"],
  "/v1/observations/context": ["POST"],
  "/v1/scenes": ["GET"], "/v1/review-queue": ["GET"], "/v1/reviews": ["POST"],
  "/v1/languages": ["GET"], "/v1/changes": ["GET"],
  "/v1/feedback/contact": ["GET"],
  "/v1/desktop-imports": ["POST"],
  "/v1/activity": ["GET"], "/v1/activity/events": ["POST"],
  "/v1/quiz/preview": ["POST"], "/v1/quiz/sessions": ["POST"],
});
const QUIZ_SESSION_PATH = /^\/v1\/quiz\/sessions\/([a-fA-F0-9-]{36})(?:\/(answers|next|abandon))?$/;
const QUIZ_AUDIO_PATH = /^\/v1\/quiz\/sessions\/([a-fA-F0-9-]{36})\/questions\/([a-fA-F0-9-]{36})\/audio$/;
const QUIZ_IMAGE_PATH = /^\/v1\/quiz\/sessions\/([a-fA-F0-9-]{36})\/questions\/([a-fA-F0-9-]{36})\/image$/;
const restMethods = (path) => REST_METHODS[path] ?? (/^\/v1\/points\/\d+$/.test(path) ? ["GET", "PATCH", "DELETE"]
  : /^\/v1\/points\/\d+\/(?:audio|image)$/.test(path) ? ["GET"] : /^\/v1\/points\/\d+\/view$/.test(path) ? ["POST"]
    : QUIZ_SESSION_PATH.test(path) ? [path.endsWith('/answers') || path.endsWith('/next') || path.endsWith('/abandon') ? 'POST' : 'GET']
      : QUIZ_AUDIO_PATH.test(path) || QUIZ_IMAGE_PATH.test(path) ? ['GET'] : null);

export class APIError extends Error {
  constructor(status, code) { super(code); this.status = status; this.code = code; }
}

function send(response, status, body, headers = {}) {
  if (response.headersSent || response.destroyed) return;
  const bytes = Buffer.from(JSON.stringify(body));
  response.writeHead(status, { "Content-Type": "application/json", "Content-Length": bytes.length,
    "Cache-Control": "no-store", ...headers });
  response.end(bytes);
}

function validateAuthority(request, config, path) {
  const publicUrl = new URL(config.publicUrl);
  const host = request.headers.host;
  if (typeof host !== "string" || !host || /[\s,/@\\]/.test(host)) throw new APIError(403, "invalid_host");
  let received;
  try { received = new URL(`${publicUrl.protocol}//${host}`); } catch { throw new APIError(403, "invalid_host"); }
  const health = ["/healthz", "/readyz"].includes(path);
  const loopbackHealth = health && (["127.0.0.1", "localhost", "[::1]"].includes(received.hostname));
  // Railway probes use this Host instead of the service's public domain. This
  // exception is limited to existing read-only health routes, never data/MCP.
  const railwayHealth = health && request.method === "GET" && received.hostname === "healthcheck.railway.app";
  if (received.host !== publicUrl.host && !loopbackHealth && !railwayHealth) throw new APIError(403, "invalid_host");
  const origin = request.headers.origin;
  if (origin !== undefined && origin !== publicUrl.origin
      && !(restMethods(path) && (config.webAllowedOrigins ?? []).includes(origin)))
    throw new APIError(403, "invalid_origin");
}

function preflight(request, response, path) {
  if (typeof request.headers.origin !== "string") throw new APIError(403, "invalid_origin");
  const methods = restMethods(path);
  if (!methods) throw new APIError(404, "not_found");
  const requestedMethod = request.headers["access-control-request-method"];
  if (typeof requestedMethod !== "string" || !methods.includes(requestedMethod))
    throw new APIError(405, "method_not_allowed");
  const rawHeaders = request.headers["access-control-request-headers"];
  const headers = rawHeaders === undefined ? [] : typeof rawHeaders === "string"
    ? rawHeaders.split(",").map((header) => header.trim().toLowerCase()) : [""];
  if (new Set(headers).size !== headers.length || headers.some((header) => !["authorization", "content-type"].includes(header)))
    throw new APIError(400, "invalid_preflight_headers");
  response.setHeader("Vary", "Origin, Access-Control-Request-Method, Access-Control-Request-Headers");
  response.writeHead(204, { "Content-Length": "0", "Cache-Control": "no-store",
    "Access-Control-Allow-Methods": methods.join(", "),
    "Access-Control-Allow-Headers": "Authorization, Content-Type" });
  response.end();
}

async function readJson(request, maxBody = MAX_BODY) {
  if ((request.headers["content-type"] ?? "").split(";", 1)[0].trim().toLowerCase() !== "application/json")
    throw new APIError(415, "json_required");
  const declared = request.headers["content-length"];
  if (declared && Number(declared) > maxBody) throw new APIError(413, "request_too_large");
  const chunks = [];
  let size = 0;
  try {
    for await (const chunk of request.iterator({ destroyOnReturn: false })) {
      size += chunk.length;
      if (size > maxBody) { request.resume(); throw new APIError(413, "request_too_large"); }
      chunks.push(chunk);
    }
  } catch (error) { if (error instanceof APIError) throw error; throw new APIError(400, "invalid_request"); }
  try {
    const body = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks)));
    if (!body || typeof body !== "object" || Array.isArray(body)) throw new Error();
    return body;
  } catch { throw new APIError(422, "invalid_request"); }
}

function queryArguments(search, model) {
  const values = Object.create(null);
  for (const [key, value] of search) {
    if (Object.hasOwn(values, key)) throw new APIError(422, "invalid_request");
    values[key] = value;
  }
  for (const key of ["limit", "offset", "year", "min_encounters", "max_encounters"]) if (Object.hasOwn(values, key)) {
    if (!/^[+-]?\d+$/.test(values[key]) || !Number.isSafeInteger(Number(values[key]))) throw new APIError(422, "invalid_request");
    values[key] = Number(values[key]);
  }
  for (const key of ["include_variants", "needs_enrichment", "include_upcoming", "favorite", "viewed"]) if (Object.hasOwn(values, key)) {
    if (!["true", "false", "1", "0"].includes(values[key])) throw new APIError(422, "invalid_request");
    values[key] = ["true", "1"].includes(values[key]);
  }
  return parse(model, values);
}

function resultStatus(result) {
  if (result?.status === "not_found") return 404;
  if (result?.status === "failed") return ["edit_conflict", "identity_conflict", "request_id_conflict", "import_source_conflict", "stale_question", "question_answered", "answer_required"].includes(result.error) ? 409 : 400;
  return 200;
}

/** Native Node HTTP handler; authentication is shared by every data operation. */
export function emailClientAddress(request, config) {
  // App Service overwrites client-ip on its front-end role. Never trust caller-
  // supplied forwarding headers on other hosts, or an arbitrary X-Forwarded-For.
  // https://github.com/Azure/app-service-linux-docs/blob/master/Things_You_Should_Know/headers.md
  const raw = config.emailAuthProxy === 'azure-app-service' ? request.headers['client-ip'] : undefined;
  if (typeof raw === 'string' && raw.length < 100) {
    if (isIP(raw)) return raw;
    const v4 = /^(\d{1,3}(?:\.\d{1,3}){3}):\d{1,5}$/.exec(raw);
    if (v4 && isIP(v4[1]) === 4) return v4[1];
    const v6 = /^\[([^\]]+)\]:\d{1,5}$/.exec(raw);
    if (v6 && isIP(v6[1]) === 6) return v6[1];
  }
  return request.socket.remoteAddress ?? 'unknown';
}

export function createApp({ config, repositoryFactory, verifyToken, readiness, speech, wordImages, emailAuth, logger = console }) {
  const verify = verifyToken ?? createTokenVerifier(config);
  const writeConfig = { ...config, requiredScopes: [config.writeScope ?? 'memory:write'] };
  const verifyWrite = verifyToken ?? createTokenVerifier(writeConfig);
  const metadata = { resource: config.resourceUrl, authorization_servers: [config.authIssuer],
    scopes_supported: [...config.requiredScopes], bearer_methods_supported: ["header"] };
  return async function handler(request, response) {
    try {
      if (typeof request.url !== "string" || !request.url.startsWith("/") || request.url.startsWith("//"))
        throw new APIError(400, "invalid_request");
      const url = new URL(request.url, config.publicUrl);
      const path = url.pathname;
      const emailAction = /^\/v1\/auth\/email\/(start|verify|resend|refresh|logout)$/.exec(path)?.[1];
      if (path.startsWith("/v1/")) response.setHeader("Vary", "Origin");
      validateAuthority(request, config, path);
      if (emailAction && (typeof request.headers.origin !== 'string' ||
          !(config.webAllowedOrigins ?? []).includes(request.headers.origin)))
        throw new APIError(403, 'invalid_origin');
      if (restMethods(path)) {
        // Set these before authentication and validation so trusted browser
        // callers can read safe errors too. Bearer requests need no cookies.
        if (request.headers.origin !== undefined) response.setHeader("Access-Control-Allow-Origin", request.headers.origin);
        if (request.method === "OPTIONS") return preflight(request, response, path);
      }
      else if (path.startsWith("/v1/") && request.method === "OPTIONS") return preflight(request, response, path);
      if (request.method === "GET" && path === "/healthz") return send(response, 200, { status: "ok" });
      if (request.method === "GET" && path === "/readyz") {
        let ready = false;
        try { ready = !!(readiness && await readiness()); } catch { /* No database details in health responses. */ }
        return send(response, ready ? 200 : 503, { status: ready ? "ok" : "unavailable",
          ...(config.buildRevision ? { revision: config.buildRevision } : {}) });
      }
      if (request.method === "GET" && path === "/.well-known/oauth-protected-resource/mcp") return send(response, 200, metadata);
      if (emailAction) {
        if (request.method !== 'POST') throw new APIError(405, 'method_not_allowed');
        if (url.search) throw new APIError(422, 'invalid_request');
        const origin = request.headers.origin;
        if (!config.emailAuth?.enabled || !emailAuth) throw new APIError(503, 'authentication_unavailable');
        const result = await emailAuth[emailAction](await readJson(request, 4096),
          { origin, ip: emailClientAddress(request, config) });
        return send(response, 200, result, { 'Pragma': 'no-cache', 'X-Content-Type-Options': 'nosniff' });
      }
      if (path !== "/mcp" && !path.startsWith("/v1/")) throw new APIError(404, "not_found");
      const principal = path === "/v1/desktop-imports" || /^\/v1\/points\/\d+\/view$/.test(path)
        || (path.startsWith('/v1/quiz/') && path !== '/v1/quiz/preview' && request.method === 'POST')
        ? await authenticate(request, writeConfig, verifyWrite) : await authenticate(request, config, verify);
      if (path === "/mcp") {
        // No shared MCP server, session map, global principal or user-controlled user_id.
        const body = request.method === "POST" ? await readJson(request) : undefined;
        return await handleMcpRequest(request, response, body, { config, repositoryFactory, principal, speech, wordImages, logger,
          onDeleted: (recordId) => speech?.forget?.({ principal, recordId }) });
      }
      async function call(method, ...arguments_) {
        try {
          const result = await repositoryFactory(principal)[method](...arguments_);
          if (method === 'delete' && ['deleted', 'not_found'].includes(result?.status))
            speech?.forget?.({ principal, recordId: arguments_[0] });
          return result;
        }
        catch (error) {
          if (error instanceof ValidationError || error?.code === "invalid_request") throw new APIError(422, "invalid_request");
          logger.error("cloud_repository_failed");
          throw new APIError(503, "unavailable");
        }
      }
      let result;
      if (path === "/v1/desktop-imports" && request.method === "POST") {
        if (url.search) throw new APIError(422, "invalid_request");
        result = await call("import_desktop", await readJson(request, MAX_DESKTOP_IMPORT_BODY));
      }
      else if (path === "/v1/settings" && request.method === "GET") result = { ...await call("settings"), _capabilities: { lightweight_capture: true, capture_context: true, custom_learning_instructions: true, word_images: Boolean(wordImages), cloud_speech: speech?.enabled === true, speech_source: speech?.source ?? 'disabled', speech_attribution: speech?.attribution ?? null, speech_languages: speechLanguages(speech), activity: true, quiz: true } };
      else if (path === "/v1/settings" && request.method === "PATCH") result = await call("settings", parse("settingsPatch", await readJson(request)));
      else if (path === '/v1/feedback/contact' && request.method === 'GET') {
        if (url.search || request.headers['transfer-encoding'] || (request.headers['content-length'] && request.headers['content-length'] !== '0'))
          throw new APIError(422, 'invalid_request');
        result = await call('feedback_contact');
      }
      else if (['/v1/quiz/preview', '/v1/quiz/sessions'].includes(path) && request.method === 'POST') {
        if (url.search) throw new APIError(422, 'invalid_request');
        const preview = path.endsWith('/preview');
        result = await call(preview ? 'quiz_preview' : 'quiz_start', parse(preview ? 'quizPreview' : 'quizStart', await readJson(request, 8192)),
          { audioAvailable: speech?.enabled === true, audioLanguages: speech?.supportedLanguages ?? null });
      }
      else if (QUIZ_IMAGE_PATH.test(path) || /^\/v1\/points\/\d+\/image$/.test(path)) {
        if (request.method !== 'GET') throw new APIError(405, 'method_not_allowed');
        if (url.search || request.headers['transfer-encoding'] || (request.headers['content-length'] && request.headers['content-length'] !== '0'))
          throw new APIError(422, 'invalid_request');
        const quiz = QUIZ_IMAGE_PATH.exec(path);
        const id = quiz ? parse('quizSessionId', quiz[1]) : Number(path.split('/').at(-2));
        const questionId = quiz ? parse('quizSessionId', quiz[2]) : null;
        if (!quiz && (!Number.isSafeInteger(id) || id < 1)) throw new APIError(422, 'invalid_request');
        const authorize = (...args) => quiz ? call('quiz_image_point', id, questionId, ...args) : call('get_point', id);
        const point = await authorize();
        if (point.status === 'not_found') return send(response, 404, { error: 'not_found' });
        if (point.status !== 'found') throw new APIError(409, 'stale_question');
        if (!wordImages) return send(response, 200, { status: 'ok', image: { status: 'disabled' } });
        if ((await call('settings')).word_images_enabled === false)
          return send(response, 200, { status: 'ok', image: { status: 'disabled' } });
        const controller = new AbortController();
        const disconnected = () => { if (!response.writableEnded) controller.abort(); };
        response.once('close', disconnected);
        try {
          let image = { status: 'unavailable' };
          try { if (wordImages) image = await wordImages.lookup(principal, point.record, { signal: controller.signal }); }
          catch { /* Images are optional; keep the word and quiz usable. */ }
          if (response.destroyed) return;
          const checked = await authorize();
          if (checked.status === 'not_found') return send(response, 404, { error: 'not_found' });
          const source = record => JSON.stringify(['kind', 'language', 'title', 'sense_key', 'meaning', 'explanation', 'note']
            .map(key => record?.[key] ?? null));
          if (checked.status !== 'found' || source(point.record) !== source(checked.record))
            throw new APIError(409, 'stale_question');
          if ((await call('settings')).word_images_enabled === false) image = { status: 'disabled' };
          if (quiz) {
            const marked = await authorize(image.status);
            if (marked.status !== 'found') throw new APIError(marked.status === 'not_found' ? 404 : 409,
              marked.status === 'not_found' ? 'not_found' : 'stale_question');
          }
          result = { status: 'ok', image };
        } finally { response.off('close', disconnected); }
      }
      else if (QUIZ_AUDIO_PATH.test(path)) {
        if (request.method !== 'GET') throw new APIError(405, 'method_not_allowed');
        const [, id, questionId] = QUIZ_AUDIO_PATH.exec(path);
        parse('quizSessionId', id); parse('quizSessionId', questionId);
        if (url.search || request.headers['transfer-encoding'] || (request.headers['content-length'] && request.headers['content-length'] !== '0'))
          throw new APIError(422, 'invalid_request');
        const authorized = await call('quiz_audio_point', id, questionId);
        if (authorized.status === 'not_found') return send(response, 404, { error: 'not_found' });
        if (authorized.status !== 'found') throw new APIError(409, 'stale_question');
        if (!speech?.enabled) throw new SpeechError();
        const controller = new AbortController();
        const disconnected = () => { if (!response.writableEnded) controller.abort(); };
        response.once('close', disconnected);
        try {
          const audio = await speech.audio({ principal, record: authorized.record, signal: controller.signal });
          if (response.destroyed) return;
          const checked = await call('quiz_audio_point', id, questionId);
          if (checked.status !== 'found') {
            speech.forget?.({ principal, recordId: authorized.record.id });
            return send(response, checked.status === 'not_found' ? 404 : 409, { error: checked.status === 'not_found' ? 'not_found' : 'stale_question' });
          }
          response.writeHead(200, { 'Content-Type': audio.mimeType, 'Content-Length': audio.bytes.length,
            'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff', 'X-Sayrove-Speech-Source': speech.source === 'dictionary' ? 'dictionary' : 'ai' });
          return response.end(audio.bytes);
        } finally { response.off('close', disconnected); }
      }
      else if (QUIZ_SESSION_PATH.test(path)) {
        const [, id, operation] = QUIZ_SESSION_PATH.exec(path);
        parse('quizSessionId', id);
        if (url.search) throw new APIError(422, 'invalid_request');
        if (!operation && request.method === 'GET') {
          if (request.headers['transfer-encoding'] || (request.headers['content-length'] && request.headers['content-length'] !== '0'))
            throw new APIError(422, 'invalid_request');
          result = await call('quiz_read', id);
        } else if (operation && request.method === 'POST') {
          const args = parse(operation === 'answers' ? 'quizAnswer' : operation === 'next' ? 'quizNext' : 'quizAbandon', await readJson(request, 8192));
          result = operation === 'abandon' ? await call('quiz_abandon', id) : await call(operation === 'answers' ? 'quiz_answer' : 'quiz_next', id, args);
        } else throw new APIError(405, 'method_not_allowed');
      }
      else if (["/v1/languages", "/v1/changes"].includes(path) && request.method === "GET") {
        if (url.search) throw new APIError(422, "invalid_request");
        result = await call(path === "/v1/languages" ? "languages" : "versions");
      }
      else if (path === "/v1/points" && request.method === "GET") result = await call("query", queryArguments(url.searchParams, "query"));
      else if (path === "/v1/points/save-counts" && request.method === "GET") {
        if (request.headers['transfer-encoding'] || (request.headers['content-length'] && request.headers['content-length'] !== '0'))
          throw new APIError(422, 'invalid_request');
        result = await call('save_counts', queryArguments(url.searchParams, 'saveCountScope'));
      }
      else if (path === "/v1/activity" && request.method === "GET") {
        if (request.headers['transfer-encoding'] || (request.headers['content-length'] && request.headers['content-length'] !== '0'))
          throw new APIError(422, "invalid_request");
        result = await call("activity", queryArguments(url.searchParams, "activityQuery"));
      }
      else if (path === "/v1/activity/events" && request.method === "POST") {
        if (url.search) throw new APIError(422, "invalid_request");
        const args = parse("activityEvents", await readJson(request, ACTIVITY_MAX_BODY));
        result = await call("activity_events", args.events);
      }
      else if (path === "/v1/observations" && request.method === "POST") {
        const args = parse("observations", await readJson(request));
        result = await call("observe", args.request_id, args.items, args.source);
      }
      else if (path === "/v1/observations/context" && request.method === "POST") {
        if (url.search) throw new APIError(422, "invalid_request");
        const args = parse("observations", await readJson(request));
        result = await call("observeWithContext", args.request_id, args.items, args.source);
      }
      else if (path === "/v1/captures" && request.method === "POST") {
        const args = parse("capture", await readJson(request));
        result = await call("save", args.request_id, args.items, args.source);
      } else if (/^\/v1\/points\/\d+\/audio$/.test(path) && request.method === "GET") {
        if (url.search || request.headers['transfer-encoding'] || (request.headers['content-length'] && request.headers['content-length'] !== '0'))
          throw new APIError(422, "invalid_request");
        const id = Number(path.split('/').at(-2));
        if (!Number.isSafeInteger(id) || id < 1) throw new APIError(422, "invalid_request");
        const point = await call('get_point', id);
        if (point.status !== 'found') return send(response, 404, { error: 'not_found' });
        if (!speech?.enabled) throw new SpeechError();
        const controller = new AbortController();
        const disconnected = () => { if (!response.writableEnded) controller.abort(); };
        response.once('close', disconnected);
        try {
          const audio = await speech.audio({ principal, record: point.record, signal: controller.signal });
          if (response.destroyed) return;
          // A deletion while synthesis was running must not expose or retain its audio.
          if ((await call('get_point', id)).status !== 'found') {
            speech.forget?.({ principal, recordId: id });
            return send(response, 404, { error: 'not_found' });
          }
          response.writeHead(200, { 'Content-Type': audio.mimeType, 'Content-Length': audio.bytes.length,
            'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff',
            'X-Sayrove-Speech-Source': speech.source === 'dictionary' ? 'dictionary' : 'ai' });
          return response.end(audio.bytes);
        } finally { response.off('close', disconnected); }
      } else if (/^\/v1\/points\/\d+\/view$/.test(path)) {
        if (request.method !== 'POST') throw new APIError(405, 'method_not_allowed');
        if (url.search || request.headers['transfer-encoding']
            || (request.headers['content-length'] && request.headers['content-length'] !== '0'))
          throw new APIError(422, 'invalid_request');
        const id = Number(path.split('/').at(-2));
        if (!Number.isSafeInteger(id) || id < 1) throw new APIError(422, 'invalid_request');
        result = await call('record_view', id);
      } else if (/^\/v1\/points\/\d+$/.test(path)) {
        const id = Number(path.split("/").at(-1));
        if (!Number.isSafeInteger(id) || id < 1) throw new APIError(422, "invalid_request");
        if (request.method === "GET") result = await call("get_point", id);
        else if (request.method === "DELETE") result = await call("delete", id);
        else if (request.method === "PATCH") {
          const args = parse("pointUpdate", await readJson(request));
          result = await call("update", id, args.patch, args.expected_revision);
        } else throw new APIError(405, "method_not_allowed");
      } else if (path === "/v1/scenes" && request.method === "GET") result = await call("scenes", queryArguments(url.searchParams, "sceneQuery"));
      else if (path === "/v1/review-queue" && request.method === "GET") result = await call("review", queryArguments(url.searchParams, "reviewQuery"));
      else if (path === "/v1/reviews" && request.method === "POST") {
        const args = parse("reviewAttempt", await readJson(request));
        result = await call("record_review", args.record_id, args.request_id, args.review);
      } else if (restMethods(path))
        throw new APIError(405, "method_not_allowed");
      else throw new APIError(404, "not_found");
      return send(response, resultStatus(result), result);
    } catch (error) {
      if (error instanceof AuthenticationError) return send(response, error.status, { error: error.code }, {
        "WWW-Authenticate": `Bearer error="${error.code}", resource_metadata="${config.publicUrl}/.well-known/oauth-protected-resource/mcp"`,
      });
      if (error instanceof APIError) return send(response, error.status, { error: error.code });
      if (error instanceof EmailAuthError) {
        const retryAfter = Number.isInteger(error.retryAfter) && error.retryAfter > 0 ? Math.min(error.retryAfter, 3600) : undefined;
        return send(response, error.status, { error: error.code, ...(retryAfter ? { retryAfter } : {}) },
          retryAfter ? { 'Retry-After': String(retryAfter) } : {});
      }
      if (error instanceof SpeechError) return send(response, error.status, { error: error.code }, error.status === 429 ? { 'Retry-After': '5' } : {});
      if (error instanceof ValidationError || error?.code === "invalid_request") return send(response, 422, { error: "invalid_request" });
      logger.error("cloud_request_failed");
      return send(response, 503, { error: "unavailable" });
    }
  };
}

import assert from "node:assert/strict";
import { createServer, request as httpRequest } from "node:http";
import { test } from "node:test";
import { randomUUID } from "node:crypto";
import { CompactSign, exportJWK, generateKeyPair, SignJWT } from "jose";
import { createApp } from "../src/app.js";
import { createTokenVerifier } from "../src/auth.js";
import { loadConfig } from "../src/config.js";
import { DESKTOP_TABLES, validateDesktopSnapshot } from "../src/desktop-import.js";

const keyPair = await generateKeyPair("RS256", { extractable: true });
const publicJwk = { ...await exportJWK(keyPair.publicKey), kid: "api-test-key", alg: "RS256", use: "sig" };
const point = { kind: "word", language: "en", title: "rinse", sense_key: "clean-with-water", meaning: "用水冲洗",
  explanation: "Rinse something with water to remove soap or dirt.",
  examples: [{ text: "Rinse the cup." }, { text: "Rinse your hands with clean water." }], scenes: ["Cleaning & hygiene"] };

async function listen(server) {
  await new Promise((resolve, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", resolve); });
  return `http://127.0.0.1:${server.address().port}`;
}
async function close(server) {
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
}

/** Transport fixture only. PostgreSQL repository semantics have a separate integration suite. */
function isolatedStorage() {
  const tenants = new Map();
  let nextId = 1;
  return (principal) => {
    const key = JSON.stringify([principal.issuer, principal.subject]);
    if (!tenants.has(key)) tenants.set(key, { records: new Map(), receipts: new Map(), reviews: new Map(), views: new Set(),
      settings: { enabled: true, ui_language: "en", first_language: null, explanation_language: null,
        enabled_types: ["word", "expression", "grammar", "correction"] } });
    const state = tenants.get(key);
    return {
      async settings(patch) { if (patch) Object.assign(state.settings, patch); return structuredClone(state.settings); },
      async save(request_id, items) {
        if (state.receipts.has(request_id)) return { ...state.receipts.get(request_id), replayed: true };
        const results = items.map((item) => {
          const id = nextId++;
          state.records.set(id, { ...structuredClone(item), id, revision: "a".repeat(64), encounter_count: 1,
            status: "new", note: item.title, note_title: item.title, favorite: false });
          return { status: "added", id };
        });
        const result = { results, replayed: false };
        state.receipts.set(request_id, result);
        return structuredClone(result);
      },
      async query(filters) {
        const records = [...state.records.values()].filter((record) => (!filters.kind || record.kind === filters.kind) &&
          (!filters.scene || record.scenes.includes(filters.scene)) && (!filters.language || record.language === filters.language)
          && (filters.favorite == null || record.favorite === filters.favorite)
          && (filters.viewed == null || state.views.has(record.id) === filters.viewed));
        return { records: structuredClone(records), has_more: false, next_cursor: null };
      },
      async get_point(id) { return state.records.has(id) ? { status: "found", record: structuredClone(state.records.get(id)) } : { status: "not_found" }; },
      async record_view(id) {
        if (!state.records.has(id)) return { status: 'not_found' };
        state.views.add(id); return { status: 'recorded', record_id: id, viewed: true };
      },
      async update(id, patch, revision) {
        const record = state.records.get(id);
        if (!record) return { status: "not_found" };
        if (revision && record.revision !== revision) return { status: "failed", error: "edit_conflict", record: structuredClone(record) };
        Object.assign(record, patch, { revision: "b".repeat(64) });
        return { status: "updated", record: structuredClone(record) };
      },
      async delete(id) { return { status: state.records.delete(id) ? "deleted" : "not_found" }; },
      async scenes(filters) {
        const counts = new Map();
        for (const record of state.records.values()) if (!filters.kind || record.kind === filters.kind)
          for (const name of record.scenes) counts.set(name, (counts.get(name) ?? 0) + 1);
        return { scenes: [...counts].map(([name, count]) => ({ name, count })), total: state.records.size };
      },
      async languages() { return { languages: [...new Set([...state.records.values()].map((record) => record.language))] }; },
      async versions() { return { content: state.records.size, preferences: state.settings.enabled ? 0 : 1,
        latest_point_id: Math.max(0, ...state.records.keys()) }; },
      async review(filters) { return this.query(filters); },
      async record_review(id, request_id) {
        if (!state.records.has(id)) return { status: "not_found" };
        const replayed = state.reviews.has(request_id);
        state.reviews.set(request_id, true);
        return { status: "reviewed", replayed };
      },
    };
  };
}

async function fixture(t, { repositoryFactory = isolatedStorage(), readiness = async () => true, webAllowedOrigins = "", speech, buildRevision,
  authRequiredScopes, authWriteScope } = {}) {
  let jwksRequests = 0;
  const jwks = createServer((request, response) => {
    jwksRequests++;
    response.writeHead(200, { "Content-Type": "application/json" });
    response.end(JSON.stringify({ keys: [publicJwk] }));
  });
  const issuer = await listen(jwks) + "/";
  t.after(() => close(jwks));
  let handler;
  const service = createServer((request, response) => handler(request, response));
  const base = await listen(service);
  t.after(() => close(service));
  const config = loadConfig({ DATABASE_URL: "postgresql://unused/transport-tests", PUBLIC_URL: base,
    AUTH_ISSUER: issuer, AUTH_AUDIENCE: base + "/mcp", AUTH_JWKS_URL: issuer + "jwks.json", CLOUD_ALLOW_INSECURE_LOCAL: "true",
    WEB_ALLOWED_ORIGINS: webAllowedOrigins, SAYROVE_BUILD_REVISION: buildRevision,
    AUTH_REQUIRED_SCOPES: authRequiredScopes, AUTH_WRITE_SCOPE: authWriteScope });
  const logs = [];
  handler = createApp({ config, repositoryFactory, readiness, speech, logger: { error: (code) => logs.push(code) } });
  async function token(subject = "alice", overrides = {}, { privateKey = keyPair.privateKey, header = {} } = {}) {
    return new SignJWT({ iss: issuer, sub: subject, aud: config.authAudience, exp: Math.floor(Date.now() / 1000) + 300,
      iat: Math.floor(Date.now() / 1000) - 1, scope: "memory:read memory:write", ...overrides })
      .setProtectedHeader({ alg: "RS256", kid: "api-test-key", ...header }).sign(privateKey);
  }
  async function call(path, { subject = "alice", authorization, method = "GET", body, headers = {} } = {}) {
    const response = await fetch(base + path, { method, headers: { Authorization: authorization ?? `Bearer ${await token(subject)}`,
      ...(body === undefined ? {} : { "Content-Type": "application/json" }), ...headers },
    body: body === undefined ? undefined : JSON.stringify(body) });
    const text = await response.text();
    return { status: response.status, headers: response.headers, body: text ? JSON.parse(text) : null };
  }
  async function rpc(name = "tools/list", params = {}, subject = "alice") {
    return call("/mcp", { subject, method: "POST", headers: { Accept: "application/json, text/event-stream", "MCP-Protocol-Version": "2025-03-26" },
      body: { jsonrpc: "2.0", id: 1, method: name, params } });
  }
  return { base, config, token, call, rpc, logs, get jwksRequests() { return jwksRequests; } };
}

test("cloud configuration rejects missing/HTTP/non-PostgreSQL settings without anonymous fallback", () => {
  assert.throws(() => loadConfig({}), /Missing required configuration/);
  const env = { DATABASE_URL: "postgresql://user:password@db/memory", PUBLIC_URL: "https://memory.example",
    AUTH_ISSUER: "https://issuer.example/", AUTH_AUDIENCE: "memory", AUTH_JWKS_URL: "https://issuer.example/jwks" };
  assert.equal(loadConfig(env).port, 8080);
  assert.throws(() => loadConfig({ ...env, PUBLIC_URL: "http://memory.example" }), /HTTPS/);
  assert.throws(() => loadConfig({ ...env, DATABASE_URL: "sqlite:///memory.db" }), /PostgreSQL/);
  assert.throws(() => loadConfig({ ...env, AUTH_REQUIRED_SCOPES: "" }), /scope/);
  assert.throws(() => loadConfig({ ...env, CLOUD_ALLOW_INSECURE_LOCAL: "true", AUTH_ISSUER: "http://untrusted.example" }), /HTTPS/);
});

test("Web origin configuration accepts only explicit origins and defaults to no external browser access", () => {
  const env = { DATABASE_URL: "postgresql://unused/db", PUBLIC_URL: "https://memory.example",
    AUTH_ISSUER: "https://issuer.example/", AUTH_AUDIENCE: "memory", AUTH_JWKS_URL: "https://issuer.example/jwks" };
  assert.deepEqual(loadConfig(env).webAllowedOrigins, []);
  assert.deepEqual(loadConfig({ ...env, WEB_ALLOWED_ORIGINS: " https://web.example,https://second.example:8443,https://web.example " }).webAllowedOrigins,
    ["https://web.example", "https://second.example:8443"]);
  for (const value of ["*", "null", "https://*.example", "https://web.example/", "https://web.example/path",
    "https://web.example?x=1", "https://web.example#x", "https://user:pass@web.example", "https://web.example,",
    "http://web.example", "http://127.0.0.1:3000", "http://localhost:3000", "file:///tmp/web", 42])
    assert.throws(() => loadConfig({ ...env, WEB_ALLOWED_ORIGINS: value }), /WEB_ALLOWED_ORIGINS/);
  assert.deepEqual(loadConfig({ ...env, CLOUD_ALLOW_INSECURE_LOCAL: "true", WEB_ALLOWED_ORIGINS: "http://127.0.0.1:3000,http://localhost:3000" }).webAllowedOrigins,
    ["http://127.0.0.1:3000", "http://localhost:3000"]);
  assert.throws(() => loadConfig({ ...env, CLOUD_ALLOW_INSECURE_LOCAL: "true", WEB_ALLOWED_ORIGINS: "http://web.example" }), /WEB_ALLOWED_ORIGINS/);
});

test("Web CORS preflight is unauthenticated, path/method/header bounded, and exclusive to REST", async (t) => {
  const origin = "https://web.example";
  const service = await fixture(t, { webAllowedOrigins: origin });
  const preflight = (path, method = "GET", requestedHeaders = "Authorization, Content-Type", extra = {}) => service.call(path, {
    method: "OPTIONS", authorization: "", headers: { Origin: origin, "Access-Control-Request-Method": method,
      "Access-Control-Request-Headers": requestedHeaders, ...extra },
  });
  for (const [path, method, methods] of [["/v1/settings", "PATCH", "GET, PATCH"], ["/v1/captures", "POST", "POST"],
    ["/v1/points/23", "DELETE", "GET, PATCH, DELETE"], ["/v1/languages", "GET", "GET"], ["/v1/changes", "GET", "GET"]]) {
    const result = await preflight(path, method);
    assert.equal(result.status, 204);
    assert.equal(result.body, null);
    assert.equal(result.headers.get("access-control-allow-origin"), origin);
    assert.equal(result.headers.get("access-control-allow-methods"), methods);
    assert.equal(result.headers.get("access-control-allow-headers"), "Authorization, Content-Type");
    assert.equal(result.headers.get("access-control-allow-credentials"), null);
    assert.match(result.headers.get("vary"), /Origin/);
    assert.equal(result.headers.get("www-authenticate"), null);
  }
  assert.equal(service.jwksRequests, 0, "preflight must not authenticate or read storage");
  assert.equal((await preflight("/v1/missing")).status, 403);
  assert.equal((await preflight("/v1/points/not-an-id")).status, 403);
  assert.equal((await preflight("/v1/points", "DELETE")).status, 405);
  assert.equal((await preflight("/v1/settings", "PUT")).status, 405);
  for (const headers of ["X-User-ID", "Authorization, X-User-ID", "Authorization,", "Authorization, authorization"])
    assert.equal((await preflight("/v1/points", "GET", headers)).status, 400);
  assert.equal((await service.call("/v1/settings", { method: "OPTIONS", authorization: "", headers: { Origin: origin } })).status, 405);
  assert.equal((await service.call("/v1/settings", { method: "OPTIONS", authorization: "" })).status, 403);
  for (const path of ["/mcp", "/healthz", "/readyz", "/.well-known/oauth-protected-resource/mcp"]) {
    const result = await preflight(path);
    assert.equal(result.status, 403);
    assert.equal(result.headers.get("access-control-allow-origin"), null);
  }
});

test("Trusted Web origins can read REST JWT/validation errors; origin and Host protections remain exact", async (t) => {
  const origin = "https://web.example";
  const service = await fixture(t, { webAllowedOrigins: origin });
  for (const [path, options, status] of [["/v1/settings", { authorization: "" }, 401],
    ["/v1/settings", { authorization: "Bearer invalid" }, 401], ["/v1/points?user_id=bob", {}, 422],
    ["/v1/points/999", {}, 404], ["/v1/settings", { method: "POST" }, 405]]) {
    const result = await service.call(path, { ...options, headers: { Origin: origin } });
    assert.equal(result.status, status);
    assert.equal(result.headers.get("access-control-allow-origin"), origin);
    assert.match(result.headers.get("vary"), /Origin/);
    assert.equal(result.headers.get("access-control-allow-credentials"), null);
  }
  const trusted = await service.call("/v1/settings", { headers: { Origin: origin } });
  assert.equal(trusted.status, 200);
  const insufficient = await service.call("/v1/points", { headers: { Origin: origin },
    authorization: `Bearer ${await service.token("alice", { scope: "memory:read" })}` });
  assert.equal(insufficient.status, 403);
  assert.equal(insufficient.headers.get("access-control-allow-origin"), origin);
  const saved = await service.call("/v1/captures", { method: "POST", body: { request_id: "cors-conflict", items: [point] } });
  const id = saved.body.results[0].id;
  await service.call(`/v1/points/${id}`, { method: "PATCH", body: { patch: { note: "New note" }, expected_revision: "a".repeat(64) } });
  const conflict = await service.call(`/v1/points/${id}`, { method: "PATCH", headers: { Origin: origin },
    body: { patch: { note: "Stale note" }, expected_revision: "a".repeat(64) } });
  assert.equal(conflict.status, 409);
  assert.equal(conflict.headers.get("access-control-allow-origin"), origin);
  for (const rejected of ["https://web.example.evil", "https://evil.web.example", "https://web.example:8443", "null", "https://other.example"]) {
    const result = await service.call("/v1/settings", { headers: { Origin: rejected } });
    assert.equal(result.status, 403);
    assert.equal(result.headers.get("access-control-allow-origin"), null);
  }
  const disabled = await fixture(t);
  assert.equal((await disabled.call("/v1/settings", { headers: { Origin: origin } })).status, 403);
  for (const path of ["/mcp", "/healthz", "/readyz", "/.well-known/oauth-protected-resource/mcp"])
    assert.equal((await service.call(path, { headers: { Origin: origin } })).status, 403);
  const broken = await fixture(t, { webAllowedOrigins: origin, repositoryFactory: () => ({ async settings() { throw new Error("private-db-data"); } }) });
  const unavailable = await broken.call("/v1/settings", { headers: { Origin: origin } });
  assert.equal(unavailable.status, 503);
  assert.deepEqual(unavailable.body, { error: "unavailable" });
  assert.equal(unavailable.headers.get("access-control-allow-origin"), origin);
  const badHost = await new Promise((resolve, reject) => {
    const request = httpRequest(service.base + "/v1/settings", { headers: { Host: "attacker.example", Origin: origin } }, (response) => {
      response.resume(); response.once("end", () => resolve({ status: response.statusCode, origin: response.headers["access-control-allow-origin"] }));
    });
    request.once("error", reject); request.end();
  });
  assert.deepEqual(badHost, { status: 403, origin: undefined });
});

test("Languages and changes routes use only the verified tenant and reject anonymous access", async (t) => {
  const { call } = await fixture(t);
  for (const path of ["/v1/languages", "/v1/changes"]) {
    assert.equal((await call(path, { authorization: "" })).status, 401);
    assert.equal((await call(path + "?user_id=bob")).status, 422);
    assert.equal((await call(path, { method: "POST" })).status, 405);
  }
  await call("/v1/captures", { method: "POST", body: { request_id: "catalog-alice", items: [point] } });
  assert.deepEqual((await call("/v1/languages")).body.languages, ["en"]);
  assert.deepEqual((await call("/v1/languages", { subject: "bob" })).body.languages, []);
  assert.equal((await call("/v1/changes")).body.content, 1);
  assert.equal((await call("/v1/changes", { subject: "bob" })).body.content, 0);
  assert.equal((await call("/v1/changes")).body.latest_point_id, 1);
  assert.equal((await call("/v1/changes", { subject: "bob" })).body.latest_point_id, 0);
  await call("/v1/settings", { method: "PATCH", body: { enabled: false } });
  assert.equal((await call("/v1/changes")).body.preferences, 1);
  assert.equal((await call("/v1/changes", { subject: "bob" })).body.preferences, 0);
});

test("desktop import requires verified memory:write, scopes the tenant, and bounds only this route at 8 MiB", async (t) => {
  const calls = [], receipts = new Map();
  const origin = "https://web.example";
  const service = await fixture(t, { webAllowedOrigins: origin, repositoryFactory: (principal) => ({
    async import_desktop(body) {
      const validated = validateDesktopSnapshot(body);
      calls.push({ subject: principal.subject, source: validated.sourceId });
      const key = principal.subject + ":" + validated.sourceId;
      const previous = receipts.get(key);
      if (previous && previous !== validated.payloadSha) return { status: "failed", error: "import_source_conflict", source_id: validated.sourceId };
      receipts.set(key, validated.payloadSha);
      return { status: previous ? "already_imported" : "imported", source_id: validated.sourceId, payload_sha: validated.payloadSha };
    },
  }) });
  const snapshot = { schema_version: 1, source_id: randomUUID(), tables: Object.fromEntries(DESKTOP_TABLES.map(name => [name, []])) };
  assert.equal((await service.call("/v1/desktop-imports", { method: "POST", authorization: "", body: snapshot })).status, 401);
  assert.equal((await service.call("/v1/desktop-imports", { method: "POST", body: snapshot,
    authorization: `Bearer ${await service.token("alice", { scope: "memory:read" })}` })).status, 403);
  assert.equal(calls.length, 0);
  const imported = await service.call("/v1/desktop-imports", { method: "POST", body: snapshot,
    authorization: `Bearer ${await service.token("alice", { scope: "memory:write" })}`, headers: { Origin: origin } });
  assert.equal(imported.status, 200);
  assert.equal(imported.body.status, "imported");
  assert.equal(imported.headers.get("access-control-allow-origin"), origin);
  assert.equal((await service.call("/v1/desktop-imports", { method: "POST", body: snapshot })).body.status, "already_imported");
  assert.equal((await service.call("/v1/desktop-imports", { method: "POST", body: snapshot, subject: "bob" })).body.status, "imported");
  assert.deepEqual(calls.map(call => call.subject), ["alice", "alice", "bob"]);
  const changed = structuredClone(snapshot); changed.tables.settings = [{ id: 1, recording: 0 }];
  const conflict = await service.call("/v1/desktop-imports", { method: "POST", body: changed });
  assert.equal(conflict.status, 409); assert.equal(conflict.body.error, "import_source_conflict");
  assert.equal((await service.call("/v1/desktop-imports", { method: "POST", body: { ...snapshot, user_id: "bob" } })).status, 422);
  assert.equal((await service.call("/v1/desktop-imports?user_id=bob", { method: "POST", body: snapshot })).status, 422);
  assert.equal((await service.call("/v1/desktop-imports")).status, 405);
  const large = structuredClone(snapshot); large.source_id = randomUUID();
  large.tables.export_receipts = Array.from({ length: 15 }, (_, index) => ({ scope: "archive-" + index,
    data: JSON.stringify({ archived_learning_metadata: "x".repeat(90000) }) }));
  assert.ok(Buffer.byteLength(JSON.stringify(large)) > 1024 * 1024);
  assert.equal((await service.call("/v1/desktop-imports", { method: "POST", body: large })).status, 200);
  assert.equal((await service.call("/v1/desktop-imports", { method: "POST", body: { padding: "x".repeat(8 * 1024 * 1024) } })).status, 413);
  const preflight = await service.call("/v1/desktop-imports", { method: "OPTIONS", authorization: "", headers: {
    Origin: origin, "Access-Control-Request-Method": "POST", "Access-Control-Request-Headers": "Authorization, Content-Type",
  } });
  assert.equal(preflight.status, 204);
  assert.equal(preflight.headers.get("access-control-allow-methods"), "POST");
  assert.equal(preflight.headers.get("access-control-allow-credentials"), null);
});

test("real JWKS/RSA authentication, metadata, health and scope enforcement", async (t) => {
  const service = await fixture(t);
  assert.equal((await service.call("/healthz", { authorization: "" })).status, 200);
  assert.equal((await service.call("/readyz", { authorization: "" })).status, 200);
  const metadata = await service.call("/.well-known/oauth-protected-resource/mcp", { authorization: "" });
  assert.equal(metadata.body.resource, service.config.resourceUrl);
  assert.deepEqual(metadata.body.authorization_servers, [service.config.authIssuer]);
  for (const path of ["/v1/settings", "/v1/points", "/v1/scenes", "/v1/review-queue", "/v1/points/1"])
    assert.equal((await service.call(path, { authorization: "" })).status, 401);
  const missing = await service.call("/mcp", { method: "POST", authorization: "", body: {} });
  assert.equal(missing.status, 401);
  assert.match(missing.headers.get("www-authenticate"), /resource_metadata=/);
  assert.equal((await service.call("/v1/settings")).status, 200);
  assert.ok(service.jwksRequests >= 1, "the real key endpoint was requested");
  const insufficient = await service.call("/v1/points", { authorization: `Bearer ${await service.token("alice", { scope: "memory:read" })}` });
  assert.equal(insufficient.status, 403);
});

test('readiness identifies the exact built revision and never authenticates or writes learner data', async t => {
  const revision = '0123456789abcdef0123456789abcdef01234567';
  let ready = true, writes = 0;
  const service = await fixture(t, { buildRevision: revision, readiness: async () => ready,
    repositoryFactory: () => { writes++; throw new Error('health must not create a repository'); } });
  const healthy = await service.call('/readyz', { authorization: '' });
  assert.equal(healthy.status, 200);
  assert.deepEqual(healthy.body, { status: 'ok', revision });
  ready = false;
  const unavailable = await service.call('/readyz', { authorization: '' });
  assert.equal(unavailable.status, 503);
  assert.deepEqual(unavailable.body, { status: 'unavailable', revision });
  assert.equal(service.jwksRequests, 0);
  assert.equal(writes, 0);
  for (const invalid of ['short', revision + '\n', '<script>', 'x'.repeat(40)])
    assert.throws(() => loadConfig({ DATABASE_URL: 'postgresql://unused/test', PUBLIC_URL: 'https://api.example',
      AUTH_ISSUER: 'https://auth.example/', AUTH_AUDIENCE: 'memory', AUTH_JWKS_URL: 'https://auth.example/jwks',
      SAYROVE_BUILD_REVISION: invalid }), /full Git commit SHA/);
});

test('Entra delegated scp permissions authorize configured read and write routes without accepting app-only tokens', async t => {
  const service = await fixture(t, { authRequiredScopes: 'Sayrove.Read Sayrove.Write', authWriteScope: 'Sayrove.Write',
    repositoryFactory: () => ({ settings: async () => ({ enabled: true }), record_view: async () => ({ status: 'not_found' }) }) });
  const delegated = async scopes => `Bearer ${await service.token('alice', { scope: undefined, scp: scopes })}`;
  assert.equal((await service.call('/v1/settings', { authorization: await delegated('Sayrove.Read Sayrove.Write') })).status, 200);
  assert.equal((await service.call('/v1/settings', { authorization: await delegated('Sayrove.Read') })).status, 403);
  assert.equal((await service.call('/v1/points/1/view', { method: 'POST', authorization: await delegated('Sayrove.Write') })).status, 404);
  assert.equal((await service.call('/v1/points/1/view', { method: 'POST', authorization: await delegated('Sayrove.Read') })).status, 403);
  const appOnly = `Bearer ${await service.token('service-principal', { scope: undefined, roles: ['Sayrove.Read', 'Sayrove.Write'] })}`;
  assert.equal((await service.call('/v1/settings', { authorization: appOnly })).status, 403);
  for (const invalid of ['', 'Sayrove.Read Sayrove.Write', 'Sayrove.Write\n'])
    assert.throws(() => loadConfig({ DATABASE_URL: 'postgresql://unused/test', PUBLIC_URL: 'https://api.example',
      AUTH_ISSUER: 'https://auth.example/', AUTH_AUDIENCE: 'memory', AUTH_JWKS_URL: 'https://auth.example/jwks',
      AUTH_WRITE_SCOPE: invalid }), /one delegated permission/);
});

test("signed JWTs with wrong signatures, issuer, audience, time, subject and malformed expiry are rejected", async (t) => {
  const service = await fixture(t);
  const wrongKeys = await generateKeyPair("RS256");
  const candidates = [await service.token("alice", {}, { privateKey: wrongKeys.privateKey })];
  for (const claims of [{ iss: "https://attacker.example" }, { aud: "another-api" }, { exp: 1 }, { sub: "" },
    { exp: "9999999999" }, { exp: true }, { exp: null }, { nbf: Math.floor(Date.now() / 1000) + 300 }])
    candidates.push(await service.token("alice", claims));
  const valid = { iss: service.config.authIssuer, sub: "alice", aud: service.config.authAudience,
    exp: Math.floor(Date.now() / 1000) + 300, scope: "memory:read memory:write" };
  for (const claim of ["iss", "sub", "aud", "exp"]) {
    const payload = { ...valid }; delete payload[claim];
    candidates.push(await new SignJWT(payload).setProtectedHeader({ alg: "RS256", kid: "api-test-key" }).sign(keyPair.privateKey));
  }
  const infinite = JSON.stringify({ ...valid, exp: "EXP_PLACEHOLDER" }).replace('"EXP_PLACEHOLDER"', "1e309");
  candidates.push(await new CompactSign(Buffer.from(infinite)).setProtectedHeader({ alg: "RS256", kid: "api-test-key" }).sign(keyPair.privateKey));
  for (const jwt of candidates) assert.equal((await service.call("/v1/points", { authorization: `Bearer ${jwt}` })).status, 401);
  const symmetric = await new SignJWT(valid).setProtectedHeader({ alg: "HS256", kid: "api-test-key" }).sign(new Uint8Array(32));
  assert.equal((await service.call("/v1/points", { authorization: `Bearer ${symmetric}` })).status, 401);
  const unsigned = Buffer.from('{"alg":"none","kid":"api-test-key"}').toString("base64url") + "." + Buffer.from(JSON.stringify(valid)).toString("base64url") + ".";
  assert.equal((await service.call("/v1/points", { authorization: `Bearer ${unsigned}` })).status, 401);
  const jku = await service.token("alice", {}, { header: { jku: "http://127.0.0.1:1/attacker-jwks" } });
  assert.equal((await service.call("/v1/points", { authorization: `Bearer ${jku}` })).status, 200);
  const verifier = createTokenVerifier(service.config, { jwks: async () => { throw new Error("provider detail must not leak"); } });
  await assert.rejects(() => verifier(jku), (error) => error.status === 401 && error.message === "invalid_token");
});

test("REST records, retries, edits, scenes and reviews remain isolated by verified principal", async (t) => {
  const { call } = await fixture(t);
  const body = { request_id: "capture-once", items: [point] };
  const saved = await call("/v1/captures", { method: "POST", body });
  assert.equal(saved.status, 200);
  const id = saved.body.results[0].id;
  assert.equal((await call("/v1/captures", { method: "POST", body })).body.replayed, true);
  assert.deepEqual((await call("/v1/points", { subject: "bob" })).body.records, []);
  for (const method of ["GET", "PATCH", "DELETE"])
    assert.equal((await call(`/v1/points/${id}`, { method, subject: "bob", ...(method === "PATCH" ? { body: { patch: { note: "stolen" } } } : {}) })).status, 404);
  const original = (await call(`/v1/points/${id}`)).body.record;
  const update = await call(`/v1/points/${id}`, { method: "PATCH", body: { patch: { note: "My rinse note" }, expected_revision: original.revision } });
  assert.equal(update.status, 200);
  assert.equal((await call(`/v1/points/${id}`, { method: "PATCH", body: { patch: { note: "stale" }, expected_revision: original.revision } })).status, 409);
  assert.equal((await call("/v1/scenes")).body.scenes[0].name, "Cleaning & hygiene");
  const filtered = await call("/v1/points?scene=Cleaning%20%26%20hygiene&kind=word");
  assert.deepEqual(filtered.body.records.map((record) => record.id), [id]);
  const review = { record_id: id, request_id: "review-once", review: { result: "correct", answer: "冲洗" } };
  assert.equal((await call("/v1/reviews", { method: "POST", subject: "bob", body: review })).status, 404);
  assert.equal((await call("/v1/reviews", { method: "POST", body: review })).status, 200);
  assert.equal((await call("/v1/reviews", { method: "POST", body: review })).body.replayed, true);
  await call("/v1/settings", { method: "PATCH", body: { enabled: false } });
  assert.equal((await call("/v1/settings", { subject: "bob" })).body.enabled, true);
  assert.equal((await call("/v1/points?user_id=bob")).status, 422);
  assert.equal((await call("/v1/settings", { method: "PATCH", body: { user_id: "bob" } })).status, 422);
});

test('REST favorite patch accepts booleans, preserves counts and rejects another tenant', async t => {
  const { call } = await fixture(t);
  const saved = await call('/v1/captures', { method: 'POST', body: { request_id: 'favorite-rest-fixture', items: [point] } });
  const id = saved.body.results[0].id;
  const original = (await call(`/v1/points/${id}`)).body.record;
  assert.equal(original.favorite, false);
  assert.equal((await call(`/v1/points/${id}`, { subject: 'bob', method: 'PATCH', body: { patch: { favorite: true } } })).status, 404);
  const updated = await call(`/v1/points/${id}`, { method: 'PATCH', body: { patch: { favorite: true }, expected_revision: original.revision } });
  assert.equal(updated.status, 200); assert.equal(updated.body.record.favorite, true);
  assert.equal(updated.body.record.encounter_count, original.encounter_count);
  assert.equal((await call('/v1/points')).body.records[0].favorite, true);
  for (const favorite of [null, 'true', 1])
    assert.equal((await call(`/v1/points/${id}`, { method: 'PATCH', body: { patch: { favorite } } })).status, 422);
  assert.equal((await call(`/v1/points/${id}`, { method: 'PATCH', body: { patch: { favorite: false }, expected_revision: original.revision } })).status, 409);
  const cleared = await call(`/v1/points/${id}`, { method: 'PATCH', body: { patch: { favorite: false }, expected_revision: updated.body.record.revision } });
  assert.equal(cleared.body.record.favorite, false);
});

test('REST and MCP query favorites independently from mastery with strict boolean filters', async t => {
  const { call, rpc } = await fixture(t);
  const first = await call('/v1/captures', { method: 'POST', body: { request_id: 'favorite-query-one', items: [point] } });
  const id = first.body.results[0].id;
  await call('/v1/captures', { method: 'POST', body: { request_id: 'favorite-query-two', items: [{ ...point, title: 'wipe' }] } });
  await call(`/v1/points/${id}`, { method: 'PATCH', body: { patch: { favorite: true } } });
  for (const favorite of ['true', '1']) {
    const found = await call(`/v1/points?favorite=${favorite}`);
    assert.equal(found.status, 200); assert.deepEqual(found.body.records.map(record => record.id), [id]);
  }
  for (const favorite of ['false', '0']) {
    const found = await call(`/v1/points?favorite=${favorite}`);
    assert.equal(found.status, 200); assert.equal(found.body.records.length, 1);
    assert.equal(found.body.records[0].favorite, false);
  }
  assert.deepEqual((await call('/v1/points?favorite=true', { subject: 'bob' })).body.records, []);
  for (const query of ['favorite=null', 'favorite=saved', 'favorite=', 'favorite=true&favorite=false', 'status=saved'])
    assert.equal((await call(`/v1/points?${query}`)).status, 422);
  for (const [favorite, count] of [[true, 1], [false, 1], [null, 2]]) {
    const found = await rpc('tools/call', { name: 'find_points', arguments: { favorite } });
    assert.equal(found.body.result.structuredContent.records.length, count);
  }
  const tools = await rpc();
  assert.ok(tools.body.result.tools.find(tool => tool.name === 'find_points').inputSchema.properties.favorite);
});

test('point expansion views require write scope and an empty body without changing record versions', async t => {
  const { call, token, rpc } = await fixture(t, { webAllowedOrigins: 'https://learn.example' });
  const saved = await call('/v1/captures', { method: 'POST', body: { request_id: 'view-rest-fixture', items: [point] } });
  const id = saved.body.results[0].id;
  const before = (await call(`/v1/points/${id}`)).body.record;
  const versions = (await call('/v1/changes')).body;
  assert.equal((await call('/v1/points?viewed=true')).body.records.length, 0);
  assert.equal((await call(`/v1/points/${id}/view`, { method: 'POST', authorization: '' })).status, 401);
  assert.equal((await call(`/v1/points/${id}/view`, { method: 'POST', authorization: `Bearer ${await token('alice', { scope: 'memory:read' })}` })).status, 403);
  const marked = await call(`/v1/points/${id}/view`, { method: 'POST', authorization: `Bearer ${await token('alice', { scope: 'memory:write' })}`,
    headers: { Origin: 'https://learn.example' } });
  assert.equal(marked.status, 200); assert.equal(marked.headers.get('access-control-allow-origin'), 'https://learn.example');
  assert.deepEqual(marked.body, { status: 'recorded', record_id: id, viewed: true });
  assert.deepEqual((await call(`/v1/points/${id}/view`, { method: 'POST' })).body, marked.body);
  assert.equal((await call(`/v1/points/${id}/view`, { method: 'POST', subject: 'bob' })).status, 404);
  assert.equal((await call(`/v1/points/${id}/view`, { method: 'POST', body: {} })).status, 422);
  assert.equal((await call(`/v1/points/${id}/view?viewed_at=2020-01-01`, { method: 'POST' })).status, 422);
  assert.equal((await call(`/v1/points/${id}/view`)).status, 405);
  assert.equal((await call('/v1/points/0/view', { method: 'POST' })).status, 422);
  assert.deepEqual((await call(`/v1/points/${id}`)).body.record, before);
  assert.deepEqual((await call('/v1/changes')).body, versions);
  assert.equal((await call('/v1/points?viewed=1')).body.records[0].id, id);
  assert.equal((await call('/v1/points?viewed=0')).body.records.length, 0);
  const found = await rpc('tools/call', { name: 'find_points', arguments: { viewed: true } });
  assert.equal(found.body.result.structuredContent.records[0].id, id);
  const tools = (await rpc()).body.result.tools;
  assert.equal(tools.length, 14);
  assert.equal(tools.some(tool => tool.name === 'record_view'), false, 'viewing has no foreground MCP mutation tool');
});

test('REST and MCP advanced query arguments normalize UTC dates and reject invalid bounds and types', async t => {
  const queries = [];
  const { call, rpc } = await fixture(t, { repositoryFactory: () => ({ async query(filters) {
    queries.push(filters); return { records: [], has_more: false, next_cursor: null };
  } }) });
  const params = new URLSearchParams({ date_field: 'created_at', start_at: '2026-11-01T00:00:00.000Z',
    end_at: '2026-11-03T00:00:00.123456+00:00', min_encounters: '2', max_encounters: '5', viewed: 'false' });
  assert.equal((await call(`/v1/points?${params}`)).status, 200);
  assert.equal(queries[0].date_field, 'created_at'); assert.equal(queries[0].viewed, false);
  assert.equal(queries[0].start_at, '2026-11-01T00:00:00.000000+00:00');
  assert.equal(queries[0].end_at, '2026-11-03T00:00:00.123456+00:00');
  assert.equal(queries[0].min_encounters, 2); assert.equal(queries[0].max_encounters, 5);
  for (const query of ['min_encounters=true', 'min_encounters=0', 'max_encounters=2.5', 'min_encounters=3&max_encounters=2',
    'viewed=null', 'viewed=1&viewed=0', 'date_field=viewed_at', 'start_at=2026-11-01',
    'start_at=2026-11-03T00%3A00%3A00Z&end_at=2026-11-01T00%3A00%3A00Z'])
    assert.equal((await call(`/v1/points?${query}`)).status, 422);
  const result = await rpc('tools/call', { name: 'find_points', arguments: { viewed: null, date_field: 'last_seen_at', min_encounters: 1 } });
  assert.equal(result.status, 200); assert.equal(queries.at(-1).viewed, null);
  const schema = (await rpc()).body.result.tools.find(tool => tool.name === 'find_points').inputSchema;
  for (const key of ['date_field', 'start_at', 'end_at', 'min_encounters', 'max_encounters', 'viewed']) assert.ok(schema.properties[key]);
});

test('save-count distribution is a strict tenant-scoped REST read without count or pagination bounds', async t => {
  const seen = [];
  const { call, rpc } = await fixture(t, { repositoryFactory: principal => ({ async save_counts(scope) {
    seen.push({ principal, scope }); return principal.subject === 'bob'
      ? { total: 0, once: 0, repeated: 0 } : { total: 17, once: 5, repeated: 12 };
  } }), webAllowedOrigins: 'https://learn.example' });
  const params = new URLSearchParams({ keyword: 'needle', language: 'en', kind: 'word', scene: 'Kitchen', status: 'new',
    favorite: 'true', date_field: 'created_at', start_at: '2026-11-01T00:00:00Z', end_at: '2026-11-04T00:00:00Z',
    viewed: 'false', include_variants: 'true', needs_enrichment: 'true' });
  const result = await call(`/v1/points/save-counts?${params}`, { headers: { Origin: 'https://learn.example' } });
  assert.equal(result.status, 200); assert.deepEqual(result.body, { total: 17, once: 5, repeated: 12 });
  assert.equal(result.headers.get('access-control-allow-origin'), 'https://learn.example');
  assert.equal(seen[0].principal.subject, 'alice');
  assert.equal(seen[0].scope.start_at, '2026-11-01T00:00:00.000000+00:00');
  assert.equal(seen[0].scope.viewed, false); assert.equal(seen[0].scope.needs_enrichment, true);
  assert.deepEqual((await call('/v1/points/save-counts', { subject: 'bob' })).body, { total: 0, once: 0, repeated: 0 });
  assert.equal((await call('/v1/points/save-counts', { authorization: '' })).status, 401);
  assert.equal((await call('/v1/points/save-counts', { method: 'POST' })).status, 405);
  for (const query of ['min_encounters=1', 'max_encounters=1', 'min_encounters=0', 'limit=50', 'offset=0', 'cursor=',
    'viewed=null', 'date_field=viewed_at', 'start_at=2026-11-04T00%3A00%3A00Z&end_at=2026-11-01T00%3A00%3A00Z'])
    assert.equal((await call(`/v1/points/save-counts?${query}`)).status, 422);
  const tools = (await rpc()).body.result.tools;
  assert.equal(tools.length, 14); assert.equal(tools.some(tool => tool.name === 'save_counts'), false);
});

test("fresh stateless MCP requests initialize/list/call and concurrent users never share tool responses", async (t) => {
  const { rpc, call } = await fixture(t);
  const init = await rpc("initialize", { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "api-tests", version: "1" } });
  assert.equal(init.status, 200);
  assert.ok(init.body.result.serverInfo);
  assert.equal(init.headers.get("mcp-session-id"), null);
  const tools = await rpc();
  assert.equal(tools.status, 200);
  assert.equal(tools.body.result.tools.length, 14);
  assert.ok(tools.body.result.tools.some((tool) => tool.name === "save_points"));
  assert.ok(!tools.body.result.tools.some((tool) => ["export_points", "start_study", "open_memory_page"].includes(tool.name)));
  const saved = await rpc("tools/call", { name: "save_points", arguments: { request_id: "mcp-capture-once", items: [point] } });
  assert.equal(saved.body.result.structuredContent.results[0].status, "added");
  assert.equal((await call("/v1/points")).body.records.length, 1);
  const found = await Promise.all(Array.from({ length: 20 }, (_, index) => rpc("tools/call", { name: "find_points", arguments: {} }, index % 2 ? "bob" : "alice")));
  found.forEach((response, index) => {
    assert.equal(response.status, 200);
    assert.equal(response.body.result.structuredContent.records.length, index % 2 ? 0 : 1);
    assert.equal(response.headers.get("mcp-session-id"), null);
  });
});

test("host/origin, bounded bodies, duplicate queries and failed DB operations return safe errors", async (t) => {
  const { base, call, token } = await fixture(t);
  assert.equal((await call("/v1/points", { headers: { Origin: "https://attacker.example" } })).status, 403);
  const badHost = await new Promise((resolve, reject) => {
    const request = httpRequest(base + "/v1/points", { headers: { Host: "attacker.example" } }, (response) => {
      response.resume(); response.once("end", () => resolve(response.statusCode));
    });
    request.once("error", reject); request.end();
  });
  assert.equal(badHost, 403);
  assert.equal((await call("/v1/points?language=en&language=fr")).status, 422);
  assert.equal((await call("/v1/captures", { method: "POST", body: { large: "x".repeat(1024 * 1024) } })).status, 413);
  const chunked = await new Promise((resolve, reject) => {
    token().then((jwt) => {
      const request = httpRequest(base + "/v1/captures", { method: "POST", headers: { Authorization: `Bearer ${jwt}`, "Content-Type": "application/json", "Transfer-Encoding": "chunked" } }, (response) => {
        response.resume(); response.once("end", () => resolve(response.statusCode));
      });
      request.once("error", reject);
      request.write('{"large":"'); request.write("x".repeat(1024 * 1024)); request.end('"}');
    }, reject);
  });
  assert.equal(chunked, 413);
  const broken = await fixture(t, { repositoryFactory: () => ({ async query() { throw new Error("secret-note-and-password"); } }), readiness: async () => false });
  assert.equal((await broken.call("/readyz", { authorization: "" })).status, 503);
  const failure = await broken.call("/v1/points");
  assert.equal(failure.status, 503);
  assert.deepEqual(failure.body, { error: "unavailable" });
  const mcpFailure = await broken.rpc("tools/call", { name: "find_points", arguments: {} });
  assert.deepEqual(mcpFailure.body.result.structuredContent, { status: "failed", error: "unavailable" });
  assert.deepEqual(broken.logs, ["cloud_repository_failed", "cloud_repository_failed"]);
});

test("Railway health probes accept only the exact platform Host on GET health routes", async (t) => {
  const { base, token } = await fixture(t);
  const authorization = `Bearer ${await token()}`;
  async function probe(path, { host = "healthcheck.railway.app", method = "GET", origin } = {}) {
    return new Promise((resolve, reject) => {
      const request = httpRequest(base + path, { method, headers: {
        Host: host, Authorization: authorization, ...(origin === undefined ? {} : { Origin: origin }),
      } }, (response) => {
        response.resume();
        response.once("end", () => resolve(response.statusCode));
      });
      request.once("error", reject);
      request.end();
    });
  }
  assert.equal(await probe("/healthz"), 200);
  assert.equal(await probe("/readyz"), 200);
  assert.equal(await probe("/v1/points"), 403);
  assert.equal(await probe("/mcp", { method: "POST" }), 403);
  assert.equal(await probe("/readyz", { method: "POST" }), 403);
  for (const host of ["evil.healthcheck.railway.app", "healthcheck.railway.app.evil.example", "healthcheck.railway.app."])
    assert.equal(await probe("/readyz", { host }), 403);
  assert.equal(await probe("/readyz", { origin: "https://attacker.example" }), 403);
  assert.equal(await probe("/healthz", { origin: "null" }), 403);
});

test("real PostgreSQL repository shares authenticated HTTP/MCP storage without crossing users", {
  skip: !process.env.TEST_DATABASE_URL,
}, async (t) => {
  const { createPool, checkSchema } = await import("../src/database.js");
  const { migrate } = await import("../src/migration.js");
  const { Repository } = await import("../src/repository.js");
  const admin = createPool(process.env.TEST_DATABASE_URL);
  const schema = "node_api_" + randomUUID().replaceAll("-", "");
  let pool;
  t.after(async () => {
    await pool?.end();
    await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await admin.end();
  });
  await admin.query(`CREATE SCHEMA ${schema}`);
  pool = createPool(process.env.TEST_DATABASE_URL, { options: `-c search_path=${schema}` });
  await migrate(pool);
  const service = await fixture(t, { repositoryFactory: (principal) => new Repository(pool, principal), readiness: () => checkSchema(pool) });
  assert.equal((await service.call("/readyz", { authorization: "" })).status, 200);
  const saved = await service.rpc("tools/call", { name: "save_points", arguments: { request_id: "real-pg-capture", items: [point] } });
  assert.equal(saved.body.result.structuredContent.results[0].status, "added");
  const id = saved.body.result.structuredContent.results[0].id;
  assert.equal((await service.call("/v1/points")).body.records.length, 1);
  assert.deepEqual((await service.call("/v1/languages")).body.languages, ["en"]);
  assert.deepEqual((await service.call("/v1/languages", { subject: "bob" })).body.languages, []);
  const aliceVersions = (await service.call("/v1/changes")).body;
  const bobVersions = (await service.call("/v1/changes", { subject: "bob" })).body;
  assert.equal(aliceVersions.content, 1);
  assert.equal(aliceVersions.latest_point_id, id);
  assert.deepEqual(bobVersions, { content: 0, preferences: 0, latest_point_id: 0 });
  await service.call("/v1/settings", { method: "PATCH", body: { ui_language: "zh" } });
  assert.equal((await service.call("/v1/changes")).body.preferences, 1);
  assert.equal((await service.call("/v1/changes", { subject: "bob" })).body.preferences, 0);
  assert.deepEqual((await service.call("/v1/points", { subject: "bob" })).body.records, []);
  assert.equal((await service.call(`/v1/points/${id}`, { subject: "bob", method: "DELETE" })).status, 404);
  const bob = await service.rpc("tools/call", { name: "find_points", arguments: {} }, "bob");
  assert.deepEqual(bob.body.result.structuredContent.records, []);
  const repeated = await service.call("/v1/captures", { method: "POST", body: { request_id: "real-pg-capture", items: [point] } });
  assert.equal(repeated.body.replayed, true);
  assert.equal((await service.call("/v1/points")).body.records[0].encounter_count, 1);

  const observation = { request_id: 'real-pg-context-capture', items: [{ kind: 'word', language: 'en', title: 'celery' }] };
  const first = await service.call('/v1/observations', { method: 'POST', body: observation });
  await service.call('/v1/settings', { method: 'PATCH', body: { first_language: 'fr' } });
  const contextual = await service.call('/v1/observations/context', { method: 'POST', body: observation });
  assert.equal(contextual.status, 200);
  assert.equal(contextual.body.replayed, true);
  assert.equal(contextual.body.results[0].id, first.body.results[0].id);
  assert.equal(contextual.body._context.first_language, 'fr');
  await service.call('/v1/settings', { subject: 'bob', method: 'PATCH', body: { first_language: 'ja', enabled: false } });
  const paused = await service.rpc('tools/call', { name: 'capture_and_context', arguments: observation }, 'bob');
  assert.equal(paused.body.result.structuredContent.status, 'paused');
  assert.equal(paused.body.result.structuredContent._context.first_language, 'ja');
  assert.deepEqual((await service.call('/v1/points', { subject: 'bob' })).body.records, []);
});

test('lightweight observations and capture_points share verified scope and advertise capability', async t => {
  const observed = [];
  const service = await fixture(t, { repositoryFactory: principal => ({
    settings: async () => ({ enabled: true }),
    observe: async (...args) => { observed.push({ principal, args }); return { status: 'processed', results: [{ status: 'added', id: 1, enrichment_state: 'pending' }] }; },
  }) });
  assert.equal((await service.call('/v1/settings')).body._capabilities.lightweight_capture, true);
  const body = { request_id: 'minimal-api-observation', items: [{ kind: 'word', language: 'en', title: 'celery' }] };
  assert.equal((await service.call('/v1/observations', { method: 'POST', body })).body.results[0].enrichment_state, 'pending');
  assert.equal((await service.call('/v1/observations', { method: 'POST', authorization: '', body })).status, 401);
  const rpc = await service.rpc('tools/call', { name: 'capture_points', arguments: body }, 'bob');
  assert.equal(rpc.body.result.structuredContent.results[0].status, 'added');
  assert.equal(observed.length, 2);
  assert.equal(observed[0].principal.subject, 'alice'); assert.equal(observed[1].principal.subject, 'bob');
  assert.deepEqual(observed[0].args, [body.request_id, body.items, 'automatic']);
});

test('single-call capture transport validates requests and scopes context to the verified principal', async t => {
  const observed = [];
  const service = await fixture(t, { repositoryFactory: principal => ({
    settings: async () => ({ enabled: true }),
    observeWithContext: async (...args) => {
      observed.push({ principal, args });
      return { status: 'processed', results: [{ status: 'added', id: 1, enrichment_state: 'pending' }],
        _context: { enabled: true, enabled_types: ['word'], first_language: principal.subject === 'alice' ? 'fr' : 'ja', explanation_language: null } };
    },
  }) });
  assert.equal((await service.call('/v1/settings')).body._capabilities.capture_context, true);
  assert.equal((await service.call('/v1/settings')).body._capabilities.custom_learning_instructions, true);
  const settingsRpc = await service.rpc('tools/call', { name: 'get_settings', arguments: {} });
  assert.equal(settingsRpc.body.result.structuredContent._capabilities.custom_learning_instructions, true);
  const tools = (await service.rpc()).body.result.tools;
  assert.equal(tools.some(tool => tool.name === 'capture_and_context'), true);
  const body = { request_id: 'context-api-observation', items: [{ kind: 'word', language: 'en', title: 'celery' }] };
  const rest = await service.call('/v1/observations/context', { method: 'POST', body });
  assert.equal(rest.status, 200);
  assert.equal(rest.body._context.first_language, 'fr');
  const rpc = await service.rpc('tools/call', { name: 'capture_and_context', arguments: body }, 'bob');
  assert.equal(rpc.body.result.structuredContent._context.first_language, 'ja');
  assert.deepEqual(observed.map(entry => entry.principal.subject), ['alice', 'bob']);
  assert.deepEqual(observed[0].args, [body.request_id, body.items, 'automatic']);
  assert.equal((await service.call('/v1/observations/context', { method: 'POST', authorization: '', body })).status, 401);
  assert.equal((await service.call('/v1/observations/context', { method: 'POST', body: { ...body, user_id: 'bob' } })).status, 422);
  assert.equal((await service.call('/v1/observations/context?user_id=bob', { method: 'POST', body })).status, 422);
  assert.equal((await service.call('/v1/observations/context')).status, 405);
  assert.equal(observed.length, 2);
});

test('REST and MCP settings support supplementary English instructions with partial updates, clearing and tenant isolation', async t => {
  const service = await fixture(t);
  const saved = await service.call('/v1/settings', { method: 'PATCH', body: { english_learning_instructions: '  Use cooking examples.  ' } });
  assert.equal(saved.status, 200);
  assert.equal(saved.body.english_learning_instructions, 'Use cooking examples.');
  await service.call('/v1/settings', { method: 'PATCH', body: { ui_language: 'zh' } });
  assert.equal((await service.call('/v1/settings')).body.english_learning_instructions, 'Use cooking examples.');
  const changed = await service.rpc('tools/call', { name: 'update_settings', arguments: { patch: { english_learning_instructions: 'Brief contrasts.' } } });
  assert.equal(changed.body.result.structuredContent.english_learning_instructions, 'Brief contrasts.');
  assert.equal(changed.body.result.structuredContent.ui_language, 'zh');
  assert.equal((await service.call('/v1/settings', { subject: 'bob' })).body.english_learning_instructions, undefined);
  const cleared = await service.call('/v1/settings', { method: 'PATCH', body: { english_learning_instructions: '\u3000\n' } });
  assert.equal(cleared.body.english_learning_instructions, '');
  assert.equal(cleared.body.ui_language, 'zh');
  for (const value of ['😀'.repeat(1501), '\u0000', '\ud800'])
    assert.equal((await service.call('/v1/settings', { method: 'PATCH', body: { english_learning_instructions: value } })).status, 422);
});


test("REST and MCP advertise the actual configured speech languages without granting missing capabilities", async t => {
  for (const [speech, expected] of [
    [undefined, []],
    [{ enabled: false, supportedLanguages: ["en"] }, []],
    [{ enabled: true, supportedLanguages: ["en"] }, ["en"]],
    [{ enabled: true, supportedLanguages: ["zh", "en", "ko"] }, ["zh", "en", "ko"]],
    [{ enabled: true, supportedLanguages: null }, null],
    [{ enabled: true }, []],
  ]) {
    const service = await fixture(t, { speech });
    const rest = await service.call("/v1/settings");
    assert.equal(rest.status, 200);
    assert.deepEqual(rest.body._capabilities.speech_languages, expected);
    const rpc = await service.rpc("tools/call", { name: "get_settings", arguments: {} });
    assert.equal(rpc.status, 200);
    assert.deepEqual(rpc.body.result.structuredContent._capabilities.speech_languages, expected);
  }
});

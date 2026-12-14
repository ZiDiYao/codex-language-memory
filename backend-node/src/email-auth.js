/** Fixed Entra Native Authentication V1 email-OTP client; no learner records. */
import { createHash, randomBytes } from 'node:crypto';
import { isIP } from 'node:net';
import { createTokenVerifier } from './auth.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;
const OPAQUE = /^[A-Za-z0-9_-]{43}$/u;
const hash = value => createHash('sha256').update(value).digest('hex');
const DEFAULTS = Object.freeze({ flowTtlMs: 600_000, sessionTtlMs: 28_800_000, maxAttempts: 5,
  maxFlows: 512, maxSessions: 1024, maxRates: 4096, ipWindowMs: 600_000, ipLimit: 30,
  emailWindowMs: 3_600_000, emailLimit: 5, globalWindowMs: 600_000, globalLimit: 200,
  minResendSeconds: 60, timeoutMs: 15_000, maxResponseBytes: 131_072 });

export class EmailAuthError extends Error {
  constructor(status = 503, code = 'authentication_unavailable', retryAfter) {
    super(code); this.status = status; this.code = code;
    if (Number.isInteger(retryAfter) && retryAfter > 0) this.retryAfter = retryAfter;
  }
}
const unavailable = () => new EmailAuthError();
const invalid = () => new EmailAuthError(400, 'authentication_unavailable');
const expired = () => new EmailAuthError(400, 'expired_transaction');

export function loadEmailAuthConfig(environment = process.env, base = {}) {
  const enabled = environment.SAYROVE_EMAIL_OTP_ENABLED ?? 'false';
  if (!['true', 'false'].includes(enabled)) throw new Error('SAYROVE_EMAIL_OTP_ENABLED must be true or false');
  if (enabled === 'false') return Object.freeze({ enabled: false });
  const clientId = environment.ENTRA_NATIVE_CLIENT_ID;
  if (!UUID.test(clientId ?? '')) throw new Error('ENTRA_NATIVE_CLIENT_ID must be a client ID');
  let authority, issuer;
  try { authority = new URL(environment.ENTRA_NATIVE_AUTHORITY); issuer = new URL(base.authIssuer); }
  catch { throw new Error('Native email authentication requires trusted Entra endpoints'); }
  const tenant = authority.pathname.replace(/^\//u, '').replace(/\/$/u, '');
  const tenantAlias = authority.hostname.split('.')[0];
  const issuerTenant = issuer.pathname.match(/^\/([0-9a-f-]{36})\/v2\.0\/?$/iu)?.[1];
  if (authority.protocol !== 'https:' || authority.port || authority.username || authority.password || authority.search || authority.hash ||
      !/^[a-z0-9][a-z0-9-]*\.ciamlogin\.com$/u.test(authority.hostname) || UUID.test(tenantAlias) ||
      !(UUID.test(tenant) || tenant === `${authority.hostname.split('.')[0]}.onmicrosoft.com`) ||
      issuer.protocol !== 'https:' || issuer.port || issuer.username || issuer.password || issuer.search || issuer.hash ||
      !UUID.test(issuerTenant ?? '') || (UUID.test(tenant) && tenant.toLowerCase() !== issuerTenant.toLowerCase()) ||
      ![authority.hostname, `${issuerTenant}.ciamlogin.com`].includes(issuer.hostname))
    throw new Error('Native email authentication requires matching Entra endpoints');
  if (!UUID.test(base.authAudience ?? '') || !Array.isArray(base.requiredScopes) || !base.requiredScopes.length ||
      base.requiredScopes.some(value => typeof value !== 'string' || !/^[A-Za-z][A-Za-z0-9._:-]{0,127}$/u.test(value)))
    throw new Error('Native email authentication requires the delegated API scopes');
  const allowedOrigins = base.webAllowedOrigins ?? (environment.WEB_ALLOWED_ORIGINS ?? '').split(',').map(value => value.trim()).filter(Boolean);
  if (!Array.isArray(allowedOrigins) || !allowedOrigins.length || allowedOrigins.some(value => {
    try { const origin = new URL(value); return origin.protocol !== 'https:' || origin.origin !== value || origin.username || origin.password; }
    catch { return true; }
  })) throw new Error('Native email authentication requires explicit HTTPS web origins');
  // V1's documented path uses the verified tenant's primary domain alias. The
  // UUID input remains checked against the token issuer, never rewritten there.
  return Object.freeze({ enabled: true, clientId, authority: authority.origin + '/' + tenantAlias + '.onmicrosoft.com',
    authIssuer: base.authIssuer, authAudience: base.authAudience, authJwksUrl: base.authJwksUrl,
    requiredScopes: Object.freeze([...base.requiredScopes]), allowedOrigins: Object.freeze([...new Set(allowedOrigins)]),
    scopes: Object.freeze(['openid', 'profile', 'offline_access', ...base.requiredScopes.map(scope => `api://${base.authAudience}/${scope}`)]) });
}

function inputObject(input, keys) {
  if (!input || typeof input !== 'object' || Array.isArray(input) ||
      Object.keys(input).some(key => !keys.includes(key)) || keys.some(key => typeof input[key] !== 'string')) throw invalid();
}
function credential(value) {
  if (typeof value !== 'string' || !value || value.length > 32768 || /[\u0000-\u0020\u007f]/u.test(value)) throw unavailable();
  return value;
}

/** All methods take (input, {origin, ip}); IDs and bearer tokens stay in browser memory. */
export function createEmailAuthService({ config, fetchImpl = globalThis.fetch, verifyToken, now = Date.now, limits = {} } = {}) {
  if (!config || typeof config.enabled !== 'boolean') throw new Error('Email authentication configuration is required');
  const settings = { ...DEFAULTS, ...limits };
  if (Object.values(settings).some(value => !Number.isSafeInteger(value) || value <= 0)) throw new Error('Invalid email authentication limits');
  const verify = verifyToken ?? (config.enabled ? createTokenVerifier(config) : undefined);
  const flows = new Map(), sessions = new Map(), rates = new Map(), controllers = new Set();
  let closed = false;

  function prune(map) { for (const [key, value] of map) if (value.expiresAt <= now()) map.delete(key); }
  function context(value) {
    if (!config.enabled || closed) throw new EmailAuthError(404, 'authentication_unavailable');
    if (!value || !config.allowedOrigins.includes(value.origin)) throw new EmailAuthError(403, 'authentication_unavailable');
    prune(flows); prune(sessions); prune(rates);
    return { origin: value.origin, ip: isIP(value.ip ?? '') ? value.ip : 'unknown' };
  }
  function reserveRates(entries) {
    let missing = 0;
    for (const [key, , maximum] of entries) {
      const previous = rates.get(key);
      if (previous && previous.count >= maximum)
        throw new EmailAuthError(429, 'rate_limited', Math.max(1, Math.ceil((previous.expiresAt - now()) / 1000)));
      if (!previous) missing++;
    }
    if (rates.size + missing > settings.maxRates) throw new EmailAuthError(429, 'rate_limited', 60);
    for (const [key, windowMs] of entries) {
      const previous = rates.get(key);
      if (previous) previous.count++;
      else rates.set(key, { count: 1, expiresAt: now() + windowMs });
    }
  }
  const rate = (key, windowMs, maximum) => reserveRates([[key, windowMs, maximum]]);
  function sendLimit(ctx, emailKey) {
    reserveRates([['global-send', settings.globalWindowMs, settings.globalLimit],
      ['send-ip:' + hash(ctx.ip), settings.ipWindowMs, settings.ipLimit],
      ['send-email:' + emailKey, settings.emailWindowMs, settings.emailLimit]]);
  }
  function owned(map, id, ctx, code = 'expired_transaction') {
    if (!OPAQUE.test(id ?? '')) throw new EmailAuthError(code === 'authentication_required' ? 401 : 400, code);
    const entry = map.get(hash(id));
    if (!entry || entry.origin !== ctx.origin || entry.expiresAt <= now())
      throw new EmailAuthError(code === 'authentication_required' ? 401 : 400, code);
    if (entry.busy) throw new EmailAuthError(429, 'rate_limited', 1);
    return entry;
  }
  async function operation(run) {
    const controller = new AbortController(); controllers.add(controller);
    let timer;
    const deadline = new Promise((_, reject) => { timer = setTimeout(() => {
      controller.abort(); reject(unavailable());
    }, settings.timeoutMs); timer.unref?.(); });
    try { return await Promise.race([run(controller.signal), deadline]); }
    catch (error) { if (error instanceof EmailAuthError) throw error; throw unavailable(); }
    finally { clearTimeout(timer); controllers.delete(controller); }
  }
  async function post(path, fields, signal) {
    if (signal.aborted) throw unavailable();
    const url = config.authority + path;
    const response = await fetchImpl(url, { method: 'POST', redirect: 'manual', signal,
      headers: { Accept: 'application/json', 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ ...fields, client_id: config.clientId }) });
    if (signal.aborted) { await response.body?.cancel().catch(() => {}); throw unavailable(); }
    if (response.redirected || (response.url && response.url !== url) || (response.status >= 300 && response.status < 400)) {
      await response.body?.cancel().catch(() => {}); throw unavailable();
    }
    if (response.status === 429) {
      const seconds = Number(response.headers.get('retry-after'));
      await response.body?.cancel().catch(() => {});
      throw new EmailAuthError(429, 'rate_limited', Number.isInteger(seconds) && seconds > 0 && seconds <= 3600 ? seconds : 60);
    }
    if ((response.headers.get('content-type') ?? '').split(';')[0].trim().toLowerCase() !== 'application/json') {
      await response.body?.cancel().catch(() => {}); throw unavailable();
    }
    const reader = response.body?.getReader();
    if (!reader) throw unavailable();
    let size = 0; const chunks = [];
    try {
      while (true) {
        const { done, value } = await reader.read(); if (done) break;
        size += value.byteLength;
        if (size > settings.maxResponseBytes) throw unavailable();
        chunks.push(Buffer.from(value));
      }
    } finally { await reader.cancel().catch(() => {}); }
    if (signal.aborted) throw unavailable();
    let data;
    try { data = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { throw unavailable(); }
    if (!data || typeof data !== 'object' || Array.isArray(data)) throw unavailable();
    if (data.challenge_type === 'redirect' || ['mfa_required', 'registration_required'].includes(data.suberror) || data.error === 'attributes_required')
      throw unavailable();
    return { ok: response.ok, status: response.status, data };
  }
  function challenge(data, flow) {
    if (data.challenge_type !== 'oob' || data.challenge_channel !== 'email' ||
        (data.binding_method !== undefined && data.binding_method.trim() !== 'prompt') ||
        !Number.isInteger(data.code_length) || data.code_length < 6 || data.code_length > 8) throw unavailable();
    flow.continuation = credential(data.continuation_token);
    flow.codeLength = data.code_length;
    flow.resendAt = now() + Math.max(settings.minResendSeconds,
      Number.isInteger(data.interval) && data.interval >= 0 && data.interval <= 3600 ? data.interval : 0) * 1000;
    flow.attempts = 0; flow.codeExpired = false;
  }
  function challengeResult(id, flow) {
    return { status: 'code_required', transactionId: id, expiresIn: Math.max(1, Math.ceil((flow.expiresAt - now()) / 1000)),
      resendAfter: Math.max(0, Math.ceil((flow.resendAt - now()) / 1000)), codeLength: flow.codeLength };
  }
  function protocolError(data) {
    if (data.error === 'expired_token') return expired();
    if (data.error === 'invalid_grant' && data.suberror === 'invalid_oob_value') return new EmailAuthError(400, 'invalid_code');
    if (data.error === 'invalid_grant' && ['expired_oob_value', 'oob_expired'].includes(data.suberror)) return new EmailAuthError(400, 'expired_code');
    return unavailable();
  }
  async function acceptTokens(data, expected) {
    if (String(data.token_type).toLowerCase() !== 'bearer' || typeof data.access_token !== 'string' || data.access_token.length > 16384 ||
        !Number.isInteger(data.expires_in) || data.expires_in < 1 || data.expires_in > 86400) throw unavailable();
    let principal;
    try { principal = await verify(data.access_token); } catch { throw unavailable(); }
    if (principal?.issuer !== config.authIssuer || typeof principal.subject !== 'string' || !principal.subject ||
        !Array.isArray(principal.scopes) || config.requiredScopes.some(scope => !principal.scopes.includes(scope)) ||
        (expected && (expected.issuer !== principal.issuer || expected.subject !== principal.subject))) throw unavailable();
    return { principal, accessToken: data.access_token, expiresIn: data.expires_in };
  }
  function loginResult(id, result, email) {
    return { accessToken: result.accessToken, expiresIn: result.expiresIn, sessionId: id,
      user: { sub: result.principal.subject, ...(email ? { email } : {}) } };
  }

  return Object.freeze({
    enabled: config.enabled,
    async start(input, value) {
      const ctx = context(value); inputObject(input, ['email']);
      const email = input.email.trim();
      if (!email || Buffer.byteLength(email) > 254 || /[\u0000-\u0020\u007f]/u.test(email) || !/^[^@]+@[^@]+\.[^@]+$/u.test(email)) throw invalid();
      const emailKey = hash(email.toLowerCase()); sendLimit(ctx, emailKey);
      if (flows.size >= settings.maxFlows) throw new EmailAuthError(429, 'rate_limited', 60);
      return operation(async signal => {
        let kind = 'signin';
        let result = await post('/oauth2/v2.0/initiate', { username: email, challenge_type: 'oob redirect' }, signal);
        if (result.status === 400 && result.data.error === 'user_not_found') {
          kind = 'signup';
          result = await post('/signup/v1.0/start', { username: email, challenge_type: 'oob redirect' }, signal);
        }
        if (!result.ok) throw unavailable();
        const continuation = credential(result.data.continuation_token);
        const path = kind === 'signup' ? '/signup/v1.0/challenge' : '/oauth2/v2.0/challenge';
        result = await post(path, { continuation_token: continuation, challenge_type: 'oob redirect' }, signal);
        if (!result.ok) throw protocolError(result.data);
        const flow = { origin: ctx.origin, email, emailKey, kind, expiresAt: now() + settings.flowTtlMs, busy: false };
        challenge(result.data, flow);
        if (closed || flows.size >= settings.maxFlows) throw unavailable();
        const id = randomBytes(32).toString('base64url'); flows.set(hash(id), flow);
        return challengeResult(id, flow);
      });
    },
    async verify(input, value) {
      const ctx = context(value); inputObject(input, ['transactionId', 'code']);
      const flow = owned(flows, input.transactionId, ctx);
      rate('verify-ip:' + hash(ctx.ip), settings.ipWindowMs, settings.ipLimit * settings.maxAttempts);
      if (!new RegExp(`^\\d{${flow.codeLength}}$`, 'u').test(input.code)) throw new EmailAuthError(400, 'invalid_code');
      if (flow.codeExpired) throw new EmailAuthError(400, 'expired_code');
      if (sessions.size >= settings.maxSessions) throw unavailable();
      if (++flow.attempts > settings.maxAttempts) { flows.delete(hash(input.transactionId)); throw expired(); }
      flow.busy = true;
      try {
        return await operation(async signal => {
          let result;
          if (flow.kind === 'signup') {
            result = await post('/signup/v1.0/continue', { continuation_token: flow.continuation, grant_type: 'oob', oob: input.code }, signal);
            if (!result.ok) throw protocolError(result.data);
            flow.continuation = credential(result.data.continuation_token);
          }
          result = await post('/oauth2/v2.0/token', { continuation_token: flow.continuation,
            grant_type: flow.kind === 'signup' ? 'continuation_token' : 'oob',
            ...(flow.kind === 'signup' ? { username: flow.email } : { oob: input.code }), scope: config.scopes.join(' ') }, signal);
          if (!result.ok) throw protocolError(result.data);
          const accepted = await acceptTokens(result.data);
          const refreshToken = credential(result.data.refresh_token);
          flows.delete(hash(input.transactionId));
          if (closed || signal.aborted || sessions.size >= settings.maxSessions || flow.expiresAt <= now()) throw unavailable();
          const id = randomBytes(32).toString('base64url');
          sessions.set(hash(id), { origin: ctx.origin, email: flow.email, refreshToken, principal: accepted.principal,
            expiresAt: now() + settings.sessionTtlMs, busy: false });
          return loginResult(id, accepted, flow.email);
        });
      } catch (error) {
        if (error instanceof EmailAuthError && error.code === 'expired_code') flow.codeExpired = true;
        else if (!(error instanceof EmailAuthError && error.code === 'invalid_code' && flow.attempts < settings.maxAttempts))
          flows.delete(hash(input.transactionId));
        throw error;
      } finally { flow.busy = false; }
    },
    async resend(input, value) {
      const ctx = context(value); inputObject(input, ['transactionId']);
      const flow = owned(flows, input.transactionId, ctx);
      if (now() < flow.resendAt) throw new EmailAuthError(429, 'rate_limited', Math.ceil((flow.resendAt - now()) / 1000));
      sendLimit(ctx, flow.emailKey);
      flow.busy = true;
      try {
        return await operation(async signal => {
          const result = await post(flow.kind === 'signup' ? '/signup/v1.0/challenge' : '/oauth2/v2.0/challenge',
            { continuation_token: flow.continuation, challenge_type: 'oob redirect' }, signal);
          if (!result.ok) throw protocolError(result.data);
          challenge(result.data, flow); flows.delete(hash(input.transactionId));
          if (closed || signal.aborted || flow.expiresAt <= now()) throw expired();
          const id = randomBytes(32).toString('base64url'); flows.set(hash(id), flow);
          return challengeResult(id, flow);
        });
      } catch (error) { flows.delete(hash(input.transactionId)); throw error; }
      finally { flow.busy = false; }
    },
    async refresh(input, value) {
      const ctx = context(value); inputObject(input, ['sessionId']);
      const session = owned(sessions, input.sessionId, ctx, 'authentication_required');
      rate('refresh-ip:' + hash(ctx.ip), settings.ipWindowMs, settings.ipLimit * 5);
      session.busy = true;
      try {
        return await operation(async signal => {
          const result = await post('/oauth2/v2.0/token', { grant_type: 'refresh_token', refresh_token: session.refreshToken,
            scope: config.scopes.join(' ') }, signal);
          if (!result.ok) throw new EmailAuthError(401, 'authentication_required');
          const accepted = await acceptTokens(result.data, session.principal);
          if (result.data.refresh_token !== undefined) session.refreshToken = credential(result.data.refresh_token);
          sessions.delete(hash(input.sessionId));
          if (closed || signal.aborted || session.revoked || session.expiresAt <= now())
            throw new EmailAuthError(401, 'authentication_required');
          const id = randomBytes(32).toString('base64url'); sessions.set(hash(id), session);
          return loginResult(id, accepted, session.email);
        });
      } catch (error) { sessions.delete(hash(input.sessionId)); throw error; }
      finally { session.busy = false; }
    },
    async logout(input, value) {
      const ctx = context(value); inputObject(input, ['sessionId']);
      const key = hash(input.sessionId), session = sessions.get(key);
      if (session?.origin === ctx.origin) { session.revoked = true; sessions.delete(key); }
      return { status: 'ok' };
    },
    close() {
      closed = true; for (const controller of controllers) controller.abort();
      flows.clear(); sessions.clear(); rates.clear();
    },
  });
}

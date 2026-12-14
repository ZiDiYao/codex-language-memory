import { createHash, createPrivateKey, randomBytes, timingSafeEqual } from 'node:crypto';
import { createLocalJWKSet, decodeProtectedHeader, jwtVerify, SignJWT } from 'jose';

const APPLE = 'https://appleid.apple.com';
const WECHAT = 'https://open.weixin.qq.com';
const APPLE_TOKEN = APPLE + '/auth/token';
const APPLE_KEYS = APPLE + '/auth/keys';
const WECHAT_TOKEN = 'https://api.weixin.qq.com/sns/oauth2/access_token';
const WECHAT_USER = 'https://api.weixin.qq.com/sns/userinfo';
const MAX_JSON = 32768;
const opaque = (value, maximum = 2048) => typeof value === 'string' && value.length > 0 && value.length <= maximum && !/[\s\u0000-\u001f\u007f]/u.test(value);
const identifier = value => typeof value === 'string' && /^[A-Za-z0-9_-]{1,128}$/u.test(value);
const bindingValid = value => typeof value === 'string' && /^[A-Za-z0-9_-]{43,128}$/u.test(value);
const digest = value => createHash('sha256').update(value).digest();
const equal = (a, b) => typeof a === 'string' && typeof b === 'string' && timingSafeEqual(digest(a), digest(b));

export class SocialAuthError extends Error {
  constructor(code = 'social_auth_failed') {
    super(code === 'social_auth_unavailable' ? 'Social sign-in is unavailable.' : 'Social sign-in could not be completed.');
    this.code = code;
  }
}

function redirectUri(value) {
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && !url.username && !url.password && !url.search && !url.hash &&
      url.pathname !== '/' && url.href === value && !url.hostname.includes('*') ? value : null;
  } catch { return null; }
}

function integer(value, fallback, minimum, maximum) {
  const result = value ?? fallback;
  if (!Number.isInteger(result) || result < minimum || result > maximum) throw new SocialAuthError('social_auth_unavailable');
  return result;
}

function configuredProviders(config) {
  const result = Object.create(null);
  if (config.enabled !== true) return result;
  const apple = config.apple;
  if (apple?.enabled === true && [apple.clientId, apple.teamId, apple.keyId, apple.privateKey, apple.redirectUri].every(Boolean)) {
    try {
      if (typeof apple.clientId !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9.-]{2,254}$/u.test(apple.clientId) ||
          typeof apple.teamId !== 'string' || !/^[A-Z0-9]{10}$/u.test(apple.teamId) ||
          typeof apple.keyId !== 'string' || !/^[A-Z0-9]{10}$/u.test(apple.keyId) ||
          typeof apple.privateKey !== 'string' || apple.privateKey.length > 8192 || !redirectUri(apple.redirectUri)) throw new Error();
      const key = createPrivateKey(apple.privateKey);
      if (key.asymmetricKeyType !== 'ec' || key.asymmetricKeyDetails?.namedCurve !== 'prime256v1') throw new Error();
      result.apple = { clientId: apple.clientId, teamId: apple.teamId, keyId: apple.keyId, redirectUri: apple.redirectUri, key };
    } catch { throw new SocialAuthError('social_auth_unavailable'); }
  }
  const wechat = config.wechat;
  if (wechat?.enabled === true && [wechat.appId, wechat.appSecret, wechat.redirectUri].every(Boolean)) {
    if (typeof wechat.appId !== 'string' || !/^wx[a-f0-9]{16}$/u.test(wechat.appId) ||
        typeof wechat.appSecret !== 'string' || !/^[A-Za-z0-9]{16,128}$/u.test(wechat.appSecret) ||
        !redirectUri(wechat.redirectUri) || (wechat.unionIdNamespace != null && !identifier(wechat.unionIdNamespace)))
      throw new SocialAuthError('social_auth_unavailable');
    result.wechat = { appId: wechat.appId, appSecret: wechat.appSecret, redirectUri: wechat.redirectUri,
      unionIdNamespace: wechat.unionIdNamespace ?? null };
  }
  return result;
}

function abortable(promise, signal) {
  if (signal.aborted) return Promise.reject(new SocialAuthError());
  return new Promise((resolve, reject) => {
    const aborted = () => reject(new SocialAuthError());
    signal.addEventListener('abort', aborted, { once: true });
    Promise.resolve(promise).then(resolve, reject).finally(() => signal.removeEventListener('abort', aborted));
  });
}

/** Inactive provider building blocks. This module registers no route, account, or API session. */
export function createSocialAuthAdapters(config = {}, { fetchImpl = globalThis.fetch, now = Date.now } = {}) {
  if (!config || typeof config !== 'object' || Array.isArray(config) || typeof fetchImpl !== 'function' || typeof now !== 'function')
    throw new SocialAuthError('social_auth_unavailable');
  const providers = configuredProviders(config);
  const ttlMs = integer(config.transactionTtlMs, 300000, 1000, 600000);
  const maximum = integer(config.maxTransactions, 1000, 1, 10000);
  const deadlineMs = integer(config.deadlineMs, 8000, 10, 15000);
  const transactions = new Map();
  let keys;
  let keysExpireAt = 0;

  async function json(url, options, signal) {
    let reader;
    try {
      const response = await abortable(fetchImpl(url, { ...options, signal, redirect: 'error',
        credentials: 'omit', cache: 'no-store', headers: { Accept: 'application/json', ...options.headers } }), signal);
      if (!response.ok || response.redirected || (response.url && response.url !== url) ||
          !/^application\/json(?:\s*;|$)/iu.test(response.headers.get('content-type') ?? '')) throw new Error();
      const length = response.headers.get('content-length');
      if (length != null && (!/^\d+$/u.test(length) || Number(length) > MAX_JSON)) throw new Error();
      if (!response.body) throw new Error();
      reader = response.body.getReader();
      const chunks = []; let size = 0;
      while (true) {
        const { value, done } = await abortable(reader.read(), signal);
        if (done) break;
        size += value.byteLength;
        if (size > MAX_JSON) throw new Error();
        chunks.push(value);
      }
      const value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)));
      if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error();
      return value;
    } catch { throw new SocialAuthError(); }
    finally { if (reader) { void reader.cancel().catch(() => {}); reader.releaseLock(); } }
  }

  async function appleKeys(signal, force = false) {
    if (!force && keys && keysExpireAt > now()) return keys;
    const value = await json(APPLE_KEYS, { method: 'GET' }, signal);
    if (!Array.isArray(value.keys) || value.keys.length < 1 || value.keys.length > 20 || value.keys.some(key =>
      key.kty !== 'RSA' || key.alg !== 'RS256' || key.use !== 'sig' || !opaque(key.kid, 128) ||
      !/^[A-Za-z0-9_-]{256,1024}$/u.test(key.n ?? '') || !/^[A-Za-z0-9_-]{1,8}$/u.test(key.e ?? '') || key.d || key.jku || key.x5u))
      throw new SocialAuthError();
    keys = createLocalJWKSet(value); keysExpireAt = now() + 300000;
    return keys;
  }

  async function appleIdentity(provider, code, transaction, signal) {
    const issuedAt = Math.floor(now() / 1000);
    const clientSecret = await new SignJWT({}).setProtectedHeader({ alg: 'ES256', kid: provider.keyId })
      .setIssuer(provider.teamId).setSubject(provider.clientId).setAudience(APPLE)
      .setIssuedAt(issuedAt).setExpirationTime(issuedAt + 300).sign(provider.key);
    const tokens = await json(APPLE_TOKEN, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ grant_type: 'authorization_code', code, client_id: provider.clientId,
        client_secret: clientSecret, redirect_uri: provider.redirectUri }).toString() }, signal);
    if (tokens.error || !opaque(tokens.id_token, 16384) || typeof tokens.token_type !== 'string' ||
        tokens.token_type.toLowerCase() !== 'bearer' || !Number.isInteger(tokens.expires_in) || tokens.expires_in <= 0 || tokens.expires_in > 86400)
      throw new SocialAuthError();
    const header = decodeProtectedHeader(tokens.id_token);
    if (header.alg !== 'RS256' || !opaque(header.kid, 128) || header.jku || header.x5u || header.jwk || header.crit)
      throw new SocialAuthError();
    let verifier = await appleKeys(signal);
    let verified;
    const options = { algorithms: ['RS256'], issuer: APPLE, audience: provider.clientId,
      requiredClaims: ['iss', 'sub', 'aud', 'exp', 'iat', 'nonce'], maxTokenAge: 600,
      clockTolerance: 5, currentDate: new Date(now()) };
    try { verified = await jwtVerify(tokens.id_token, verifier, options); }
    catch (error) {
      if (error.code !== 'ERR_JWKS_NO_MATCHING_KEY') throw error;
      verifier = await appleKeys(signal, true);
      verified = await jwtVerify(tokens.id_token, verifier, options);
    }
    const payload = verified.payload;
    if (payload.aud !== provider.clientId || !opaque(payload.sub, 255) || !equal(payload.nonce, transaction.nonce) ||
        !Number.isInteger(payload.exp) || payload.exp <= issuedAt || !Number.isInteger(payload.iat) || payload.iat > issuedAt + 5)
      throw new SocialAuthError();
    for (const claim of ['email_verified', 'is_private_email'])
      if (payload[claim] != null && ![true, false, 'true', 'false'].includes(payload[claim])) throw new SocialAuthError();
    if (payload.email != null && (typeof payload.email !== 'string' || payload.email.length > 320 || !/^[^\s@]+@[^\s@]+$/u.test(payload.email)))
      throw new SocialAuthError();
    const verifiedEmail = payload.email_verified === true || payload.email_verified === 'true';
    return Object.freeze({ provider: 'apple', issuer: APPLE, subject: payload.sub,
      email: verifiedEmail ? payload.email ?? null : null, emailVerified: verifiedEmail && !!payload.email,
      privateEmail: payload.is_private_email === true || payload.is_private_email === 'true' });
  }

  async function wechatIdentity(provider, code, signal) {
    // WeChat mandates query credentials for these endpoints. Never log/instrument
    // their complete URL; redirects and caller-selected endpoints are forbidden.
    const tokenUrl = new URL(WECHAT_TOKEN);
    tokenUrl.search = new URLSearchParams({ appid: provider.appId, secret: provider.appSecret, code, grant_type: 'authorization_code' }).toString();
    const token = await json(tokenUrl.href, { method: 'GET' }, signal);
    if ((token.errcode != null && token.errcode !== 0) || !opaque(token.access_token, 4096) || !identifier(token.openid) ||
        token.scope !== 'snsapi_login' || !Number.isInteger(token.expires_in) || token.expires_in <= 0 || token.expires_in > 86400 ||
        (token.unionid != null && !identifier(token.unionid))) throw new SocialAuthError();
    const profileUrl = new URL(WECHAT_USER);
    profileUrl.search = new URLSearchParams({ access_token: token.access_token, openid: token.openid, lang: 'zh_CN' }).toString();
    const profile = await json(profileUrl.href, { method: 'GET' }, signal);
    if ((profile.errcode != null && profile.errcode !== 0) || profile.openid !== token.openid ||
        (profile.unionid != null && !identifier(profile.unionid)) ||
        (token.unionid && profile.unionid && token.unionid !== profile.unionid)) throw new SocialAuthError();
    const unionId = provider.unionIdNamespace ? profile.unionid ?? token.unionid ?? null : null;
    return Object.freeze({ provider: 'wechat', issuer: WECHAT, subject: `${provider.appId}:${token.openid}`,
      email: null, emailVerified: false, unionId, unionIdNamespace: unionId ? provider.unionIdNamespace : null });
  }

  function begin(name, { browserBinding } = {}) {
    const provider = typeof name === 'string' && Object.hasOwn(providers, name) ? providers[name] : null;
    if (!provider || !bindingValid(browserBinding)) throw new SocialAuthError('social_auth_unavailable');
    for (const [state, transaction] of transactions) if (transaction.expiresAt <= now()) transactions.delete(state);
    if (transactions.size >= maximum) throw new SocialAuthError('social_auth_unavailable');
    const state = randomBytes(32).toString('hex');
    const transaction = { provider: name, binding: digest(browserBinding), nonce: randomBytes(32).toString('base64url'), expiresAt: now() + ttlMs };
    const url = new URL(name === 'apple' ? APPLE + '/auth/authorize' : WECHAT + '/connect/qrconnect');
    url.search = new URLSearchParams(name === 'apple' ? { client_id: provider.clientId, redirect_uri: provider.redirectUri,
      response_type: 'code', response_mode: 'form_post', scope: 'name email', state, nonce: transaction.nonce }
      : { appid: provider.appId, redirect_uri: provider.redirectUri, response_type: 'code', scope: 'snsapi_login', state }).toString();
    if (name === 'wechat') url.hash = 'wechat_redirect';
    transactions.set(state, transaction);
    return Object.freeze({ authorizationUrl: url.href });
  }

  async function complete(name, { state, code, browserBinding } = {}) {
    try {
      if (typeof name !== 'string' || !Object.hasOwn(providers, name) || typeof state !== 'string' ||
          !/^[a-f0-9]{64}$/u.test(state) || !bindingValid(browserBinding) || !opaque(code)) throw new Error();
      const transaction = transactions.get(state);
      if (!transaction || transaction.provider !== name || transaction.expiresAt <= now() ||
          !timingSafeEqual(transaction.binding, digest(browserBinding))) throw new Error();
      // Consume synchronously before any asynchronous code exchange; retries and
      // concurrent callbacks cannot reuse a grant, even if the provider fails.
      transactions.delete(state);
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), deadlineMs);
      try {
        return await (name === 'apple' ? appleIdentity(providers[name], code, transaction, controller.signal)
          : wechatIdentity(providers[name], code, controller.signal));
      } finally { clearTimeout(timer); controller.abort(); }
    } catch { throw new SocialAuthError(); }
  }

  return Object.freeze({ enabledProviders: Object.freeze(Object.keys(providers)), begin, complete });
}

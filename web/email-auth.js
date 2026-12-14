import { CloudAuthError } from './cloud-auth.js';

const opaqueId = value => typeof value === 'string' && /^[A-Za-z0-9_-]{24,512}$/.test(value);
const errorCodes = new Set(['invalid_email', 'invalid_code', 'expired_code', 'expired_transaction', 'rate_limited',
  'authentication_unavailable', 'authentication_required', 'invalid_session', 'session_expired', 'challenge_expired']);
export class EmailAuthError extends Error {
  constructor(code = 'authentication_unavailable', retryAfter = 0) {
    super(code); this.code = code; this.retryAfter = retryAfter;
  }
}
function claims(token) {
  try {
    if (typeof token !== 'string' || token.length > 16384) throw new Error();
    const part = token.split('.')[1].replace(/-/g, '+').replace(/_/g, '/');
    return JSON.parse(new TextDecoder().decode(Uint8Array.from(atob(part), c => c.charCodeAt(0))));
  } catch { throw new CloudAuthError(); }
}
export function validEmail(value) {
  return typeof value === 'string' && value.length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value)
    && !/[\u0000-\u001f\u007f]/u.test(value);
}

/** All credentials and transaction IDs remain in this document's memory. */
export function createEmailAuthClient(config, { fetchImpl = globalThis.fetch, now = Date.now,
  onSignedOut = () => {} } = {}) {
  const base = new URL(config.apiBaseUrl);
  if (base.protocol !== 'https:' && !(['localhost', '127.0.0.1', '[::1]'].includes(base.hostname) && base.protocol === 'http:'))
    throw new Error('Invalid authentication origin');
  let transaction, token, sessionId, user, identity, expiresAt = 0, generation = 0, refreshPromise;
  async function request(operation, body) {
    let response;
    try {
      response = await fetchImpl(new URL('/v1/auth/email/' + operation, base), {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
        credentials: 'omit', cache: 'no-store', redirect: 'error', signal: AbortSignal.timeout(15000),
      });
    } catch { throw new EmailAuthError(); }
    let data;
    try { data = await response.json(); } catch { throw new EmailAuthError(); }
    if (!response.ok) {
      const code = errorCodes.has(data?.error) ? data.error : response.status === 429 ? 'rate_limited' : 'authentication_unavailable';
      const retryAfter = Number.isFinite(data?.retryAfter) ? Math.min(3600, Math.max(0, Math.ceil(data.retryAfter))) : 0;
      throw new EmailAuthError(code, retryAfter);
    }
    return data;
  }
  function acceptChallenge(data) {
    if (data?.status !== 'code_required' || !opaqueId(data.transactionId) ||
        !Number.isFinite(data.expiresIn) || data.expiresIn <= 0 || data.expiresIn > 86400 ||
        !Number.isFinite(data.resendAfter) || data.resendAfter < 0 || data.resendAfter > 3600 ||
        !Number.isInteger(data.codeLength) || data.codeLength < 4 || data.codeLength > 12)
      throw new EmailAuthError();
    transaction = data.transactionId;
    return Object.freeze({ status: 'code_required', expiresIn: data.expiresIn,
      resendAfter: data.resendAfter, codeLength: data.codeLength });
  }
  function acceptSession(data) {
    const payload = claims(data?.accessToken);
    if (!opaqueId(data?.sessionId) || !Number.isFinite(data.expiresIn) || data.expiresIn <= 0 || data.expiresIn > 86400 ||
        payload.iss !== config.entraIssuer || typeof payload.sub !== 'string' || !payload.sub ||
        payload.sub.length > 512 || !Number.isFinite(payload.exp) || payload.exp * 1000 <= now() ||
        typeof data.user !== 'object' || data.user === null || data.user.sub !== payload.sub)
      throw new CloudAuthError();
    const nextIdentity = JSON.stringify([payload.iss, payload.sub]);
    if (identity && identity !== nextIdentity) throw new CloudAuthError('accountChanged');
    identity = nextIdentity; token = data.accessToken; sessionId = data.sessionId;
    expiresAt = Math.min(payload.exp * 1000, now() + data.expiresIn * 1000);
    user = Object.freeze({ sub: payload.sub,
      ...(typeof data.user.email === 'string' && validEmail(data.user.email) ? { email: data.user.email } : {}),
      ...(typeof data.user.name === 'string' && data.user.name.length <= 200 ? { name: data.user.name } : {}) });
    transaction = undefined;
    return token;
  }
  function assertGeneration(epoch) {
    if (epoch !== generation) throw new CloudAuthError('accountChanged');
  }
  return {
    usesEmail: true,
    async initialize() {},
    async checkSession() {},
    async isAuthenticated() { return !!token && !!sessionId; },
    async startEmail(email) {
      const value = typeof email === 'string' ? email.trim() : email;
      if (!validEmail(value)) throw new EmailAuthError('invalid_email');
      if (sessionId) throw new CloudAuthError('accountChanged');
      transaction = undefined; const epoch = ++generation;
      const data = await request('start', { email: value }); assertGeneration(epoch);
      return acceptChallenge(data);
    },
    async verifyEmail(code) {
      if (!transaction) throw new EmailAuthError('expired_transaction');
      if (typeof code !== 'string' || !/^\d{4,12}$/.test(code)) throw new EmailAuthError('invalid_code');
      const epoch = generation;
      const data = await request('verify', { transactionId: transaction, code }); assertGeneration(epoch);
      return acceptSession(data);
    },
    async resendEmail() {
      if (!transaction) throw new EmailAuthError('expired_transaction');
      const epoch = generation;
      const data = await request('resend', { transactionId: transaction }); assertGeneration(epoch);
      return acceptChallenge(data);
    },
    cancelEmailFlow() { ++generation; transaction = undefined; },
    async getTokenSilently() {
      if (!sessionId || !token) throw new CloudAuthError();
      if (expiresAt > now() + 60000) return token;
      if (!refreshPromise) {
        const epoch = generation, currentSession = sessionId;
        refreshPromise = (async () => {
          try {
            const data = await request('refresh', { sessionId: currentSession }); assertGeneration(epoch);
            return acceptSession(data);
          } catch (error) {
            if (error instanceof CloudAuthError) throw error;
            if (['invalid_session', 'session_expired', 'authentication_required'].includes(error.code))
              throw new CloudAuthError();
            throw new Error('disconnected');
          }
        })().finally(() => { if (epoch === generation) refreshPromise = undefined; });
      }
      return refreshPromise;
    },
    async getUser() { return user; },
    async logout() {
      const previous = sessionId;
      ++generation; transaction = token = sessionId = user = identity = undefined; expiresAt = 0; refreshPromise = undefined;
      try { if (previous) await request('logout', { sessionId: previous }); }
      finally { onSignedOut(); }
    },
  };
}

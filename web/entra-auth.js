import { CloudAuthError } from './cloud-auth.js';

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
function accountKey(account) {
  if (!account || !uuid.test(account.tenantId ?? '') || !uuid.test(account.localAccountId ?? '') ||
      typeof account.homeAccountId !== 'string' || !account.homeAccountId) throw new CloudAuthError();
  return JSON.stringify([account.tenantId, account.localAccountId, account.homeAccountId]);
}
function tokenClaims(token) {
  try {
    if (typeof token !== 'string' || token.length > 16384) throw new Error();
    const encoded = token.split('.')[1].replace(/-/g, '+').replace(/_/g, '/');
    return JSON.parse(new TextDecoder().decode(Uint8Array.from(atob(encoded), value => value.charCodeAt(0))));
  } catch { throw new CloudAuthError(); }
}

export function msalOptions(config, origin) {
  return {
    auth: { clientId: config.entraClientId, authority: config.entraAuthority,
      knownAuthorities: [new URL(config.entraAuthority).hostname], redirectUri: origin + '/auth/callback',
      postLogoutRedirectUri: origin + '/auth/callback', navigateToLoginRequestUrl: false },
    // MSAL's supported popup flow keeps all tokens/accounts in memory. Only its
    // short-lived protocol/interaction state may use the SDK's session storage.
    cache: { cacheLocation: 'memoryStorage', cacheMigrationEnabled: false },
    system: { popupBridgeTimeout: 180000, loggerOptions: { piiLoggingEnabled: false, loggerCallback() {} } },
  };
}

/** Small adapter for the shared account boundary; API tokens are never persisted. */
export function createEntraClient(pca, config, origin) {
  let account, identity, user;
  function assertAccount(payload) {
    if (!account || accountKey(pca.getActiveAccount()) !== accountKey(account) ||
        payload.oid !== account.localAccountId || payload.tid !== account.tenantId || payload.iss !== config.entraIssuer)
      throw new CloudAuthError('accountChanged');
  }
  function accept(result) {
    if (!result?.account || !result.accessToken) throw new CloudAuthError();
    const nextKey = accountKey(result.account);
    if (account && (nextKey !== accountKey(account) || accountKey(pca.getActiveAccount()) !== accountKey(account)))
      throw new CloudAuthError('accountChanged');
    const payload = tokenClaims(result.accessToken);
    if (typeof payload.sub !== 'string' || !payload.sub || payload.oid !== result.account.localAccountId ||
        payload.tid !== result.account.tenantId || payload.iss !== config.entraIssuer) throw new CloudAuthError();
    const nextIdentity = JSON.stringify([payload.iss, payload.sub]);
    if (identity && identity !== nextIdentity) throw new CloudAuthError('accountChanged');
    account = result.account; identity = nextIdentity; pca.setActiveAccount(account);
    // Entra's SPA ID-token sub differs from the API access-token sub. Match
    // tenant/object IDs to the active SDK account, then key the UI by API sub.
    user = Object.freeze({ sub: payload.sub, name: account.name,
      ...(typeof result.idTokenClaims?.email === 'string' ? { email: result.idTokenClaims.email } :
        account.username ? { email: account.username } : {}) });
    return result.accessToken;
  }
  function normalize(error) {
    if (error instanceof CloudAuthError) return error;
    const code = error?.errorCode;
    if (['interaction_required', 'login_required', 'consent_required', 'no_account_error', 'no_tokens_found',
      'refresh_token_expired', 'invalid_grant'].includes(code)) return new CloudAuthError();
    return new Error('disconnected');
  }
  const request = () => ({ scopes: [...config.entraScopes], ...(account ? { account } : {}) });
  return {
    usesPopup: true,
    async initialize() { await pca.initialize(); },
    async handleRedirectCallback() { throw new CloudAuthError(); },
    async checkSession() {
      try { accept(await pca.ssoSilent(request())); } catch (error) { throw normalize(error); }
    },
    async isAuthenticated() { return !!account; },
    async loginWithRedirect() {
      // The method name is the legacy shared interface. MSAL memory-only
      // authentication intentionally uses its supported popup API.
      try { accept(await pca.loginPopup(request())); } catch (error) { throw normalize(error); }
    },
    async getTokenSilently() {
      try {
        if (!account || accountKey(pca.getActiveAccount()) !== accountKey(account)) throw new CloudAuthError('accountChanged');
        return accept(await pca.acquireTokenSilent(request()));
      } catch (error) { throw normalize(error); }
    },
    async getUser() { return user; },
    assertAccount,
    async logout({ logoutParams }) {
      if (new URL(logoutParams.returnTo).origin !== origin) throw new CloudAuthError();
      await pca.logoutPopup({ account, postLogoutRedirectUri: origin + '/auth/callback',
        mainWindowRedirectUri: origin });
      account = undefined; identity = undefined; user = undefined;
    },
  };
}

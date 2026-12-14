# Future Apple and WeChat sign-in

`backend-node/src/auth-social.js` contains isolated, inactive provider adapters.
It registers no HTTP routes, creates no accounts or API sessions, and is not wired
to the application's configuration or frontend. No registration, key, cloud
resource, DNS entry, or live provider setting has been created for this module.
Adding credentials alone does not integrate or enable public social sign-in.

The factory defaults to disabled. Its `enabledProviders` array stays empty unless
the caller explicitly sets the global and provider `enabled` flags and supplies a
complete valid registration. Missing registrations remain hidden. Configure each
environment independently through the eventual server-side secret store:

```js
const adapters = createSocialAuthAdapters({
  enabled: false,
  apple: {
    enabled: false,
    clientId: 'com.example.sayrove.web',
    teamId: 'TEAM123456',
    keyId: 'KEY1234567',
    privateKey: applePrivateKeyFromSecretStore,
    redirectUri: 'https://api.example.test/auth/apple/callback',
  },
  wechat: {
    enabled: false,
    appId: 'wx0123456789abcdef',
    appSecret: wechatSecretFromSecretStore,
    redirectUri: 'https://api.example.test/auth/wechat/callback',
    // Optional metadata namespace, only after verifying common ownership.
    // unionIdNamespace: 'verified-open-platform-owner',
  },
});
```

## Integration contract

The future broker must create an unpredictable browser binding with at least 256
bits of entropy, using 43–128 base64url characters. Store it in a secure HttpOnly
correlation cookie or equivalent server-verified browser session. Never accept a
caller-selected binding from request JSON/query parameters.

`begin(provider, { browserBinding })` returns only `{ authorizationUrl }`.
`complete(provider, { state, code, browserBinding })` consumes a valid transaction
before exchanging the code and returns a minimal verified provider identity.
State, provider, expiry, and browser binding must match. Failed exchanges also
consume state; start a fresh flow instead of replaying a callback. Pending state
has a five-minute TTL and a 1,000-entry cap by default; both are bounded.

This implementation's transaction store is process-local. Restarts reject pending
flows. Before multi-process or multi-instance public integration, replace that
store with an atomic shared, expiring store, or provide a reviewed routing design
that preserves one-use consumption and browser binding. Add broker-level rate
limits and a reviewed callback/cookie policy. Apple returns `form_post` across
sites, so a normal `SameSite=Lax` correlation cookie is insufficient; the broker
must explicitly review a secure correlation mechanism for that callback.

The final broker must map `(issuer, subject)` through an explicit account store,
then issue the application's own session under its existing security rules.
Provider tokens must not be accepted as Sayrove API sessions. Never automatically
merge identities by email, display name, or UnionID. Account linking requires a
separate explicit, authenticated flow. No identity/account migration is included.

## Apple registration

Register a Sign in with Apple primary App ID, web Services ID, and verified HTTPS
domain/return URL. Create the associated Sign in with Apple P-256 `.p8` private
key and retain its key ID and developer team ID only on the server. The Services
ID is `clientId`. Rotate keys through the secret store; no key belongs in frontend
assets, source control, logs, or browser storage.

The adapter uses the authorization-code flow with `state`, `nonce`, and
`response_mode=form_post`. Each server exchange creates a five-minute ES256
client-secret JWT and sends it in a POST body. It verifies the returned ID token
cryptographically with Apple's fixed JWKS endpoint, RS256 only, exact issuer and
audience, time claims, subject, and the transaction nonce. Verified relay email is
optional metadata, never the account key. Unverified email is not returned.

Apple's current discovery and documented token API do not advertise PKCE or a
`code_verifier` parameter. The adapter intentionally sends no undocumented PKCE
parameters and makes no PKCE guarantee. Reassess official support before changing
this protocol.

## WeChat website registration

Register and obtain approval for a **website application** on WeChat Open Platform,
enable website WeChat Login, and register the exact callback domain/HTTPS URL.
Use that application's AppID and AppSecret. This adapter implements website QR
login with `snsapi_login`, not Mini Program login or Official Account in-app H5
authorization.

WeChat does not issue an OIDC ID token here. Identity comes from the server's
exchange with fixed HTTPS WeChat endpoints and a matching userinfo OpenID. The
issuer namespace is fixed to `https://open.weixin.qq.com`; the subject is
`<appid>:<openid>`, so different applications cannot collide. UnionID is omitted
unless the operator supplies a namespace after verifying the same Open Platform
owner. Even then it is metadata and never causes automatic account linking.

WeChat requires AppSecret and access-token query parameters on its token/userinfo
APIs. The adapter makes these requests server-side, forbids redirects, and never
returns or logs those URLs or credentials. The integrating HTTP client/APM must
exclude or redact those entire query strings and must not enable raw request
logging. Both adapters bound response sizes and enforce one overall exchange
deadline; all failures expose generic messages without response bodies or causes.

## References checked 2026-12-14

- [Apple discovery metadata](https://appleid.apple.com/.well-known/openid-configuration)
- [Apple REST API](https://developer.apple.com/documentation/signinwithapplerestapi)
- [Apple token validation](https://developer.apple.com/documentation/signinwithapplerestapi/generate-and-validate-tokens)
- [Apple configuration](https://developer.apple.com/documentation/signinwithapple/configuring-your-environment-for-sign-in-with-apple)
- [WeChat website login](https://developers.weixin.qq.com/doc/oplatform/Website_App/WeChat_Login/Wechat_Login.html)
- [WeChat UnionID API](https://developers.weixin.qq.com/doc/oplatform/Website_App/WeChat_Login/Authorized_Interface_Calling_UnionID.html)

Apple metadata was available directly. WeChat's documentation URLs could not be
retrieved from this environment; reconfirm registration requirements and vendor
responses against the live approved application before public activation. Local
tests use generated signing keys and mocked transports, never real accounts.

# Sayrove email login

Azure web deployments use a Sayrove-hosted email and verification-code screen.
There is no automatic redirect or popup to a Microsoft-hosted sign-in page on
this path. Existing Auth0 and explicitly configured hosted Entra integrations
remain available to other deployment configurations.

Email verification uses the generally available Entra Native Authentication V1
API, through a narrow server integration. It does not use the preview Native V2
or Bring Your Own UX contracts. The existing tenant, SPA client ID, API audience,
issuer and delegated scopes are retained so existing email identities keep their
learning data. A social identity with the same email is not automatically linked.

## Configuration

For each environment's existing SPA app registration, enable public-client flows
and native authentication (`isFallbackPublicClient=true` and
`nativeAuthenticationApisEnabled=all`). Keep it associated with the email-OTP
sign-up/sign-in user flow and its existing API permissions. Required user-flow
attributes must be supported by the inline implementation; unsupported challenges
fail closed instead of opening an external page or weakening policy.

API settings:

```text
SAYROVE_EMAIL_OTP_ENABLED=true
ENTRA_NATIVE_CLIENT_ID=<this environment's existing SPA client ID>
ENTRA_NATIVE_AUTHORITY=https://<tenant-subdomain>.ciamlogin.com/<tenant-id>
SAYROVE_EMAIL_AUTH_PROXY=azure-app-service
```

The proxy setting is appropriate only when the Node server is reachable through
Azure App Service's front-end role, which overwrites the `client-ip` header. On
other hosts use the default `none`; the socket address is then used for throttling.
Arbitrary forwarding headers are never trusted. Explicitly map the four settings
into the API main container, preserving its existing allowlisted settings.

The static frontend build uses `ENTRA_EMAIL_OTP_ENABLED=true`. Its public config
contains only the flag and existing public identity/API configuration, never
email addresses, codes, app secrets or authentication state.

## HTTP boundary

Only JSON POST requests to these exact routes are supported:

- `/v1/auth/email/start`: request a code for the supplied email; sign up a new
  local email account only after successful verification.
- `/v1/auth/email/verify`: verify a code using the opaque transaction identifier.
- `/v1/auth/email/resend`: resend subject to server cooldown and rate limits.
- `/v1/auth/email/refresh`: exchange an opaque session identifier for a renewed
  access token and rotated session identifier.
- `/v1/auth/email/logout`: discard that session and its refresh token.

Requests require the exact configured frontend Origin, JSON content type and a
small bounded body, without credentials in URL parameters. The integration uses
fixed Entra destinations, scopes and operation paths; it is not a general proxy.
Successful responses and errors are not cached. Origin checks protect browser
flows; they do not substitute for rate limits or proof of the emailed code.

Continuation and refresh tokens stay in the API's bounded, expiring memory.
The browser holds only opaque transaction/session identifiers and the API access
token in memory, with no localStorage or sessionStorage persistence. API tokens
are cryptographically verified using the existing trusted issuer/audience/JWKS
before returning a session. Learning ownership continues to use the API token's
verified issuer and subject, not an email or the SPA ID-token subject.

The current low-cost API uses one instance. A process restart expires in-flight
codes and sessions; the user can request a new code. Before scaling to multiple
instances, replace the in-memory state/rate-limit store with a shared protected
store and preserve one-use/rotation semantics. No shared-store cost is introduced
by this implementation.

## Future social login

Apple and WeChat protocol adapters are prepared separately in `auth-social.js`.
No social button, public callback, session issuance or account linking is enabled
by email login. See `auth-social-setup.md` for registrations and the remaining
broker/account integration. Provider secrets must stay on the server.

## References

- [Entra Native Authentication V1 reference](https://learn.microsoft.com/en-us/entra/identity-platform/reference-native-authentication-api-v1)
- [Configure native authentication](https://learn.microsoft.com/en-us/entra/identity-platform/how-to-native-authentication-configure-app)
- [App Service trusted client IP header](https://github.com/Azure/app-service-linux-docs/blob/master/Things_You_Should_Know/headers.md)

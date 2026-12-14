import { OXFORD_SANDBOX, validateOxford } from './oxford-speech.js';
import { AZURE_DEFAULT_VOICE, validateAzure } from './azure-speech.js';
import { PROVIDER_FACTORIES } from './providers/index.js';
import { loadDatabaseConfig } from './database-config.js';
import { loadEmailAuthConfig } from './email-auth.js';

/** Fail-closed configuration shared by the Node HTTP and MCP transports. */
function absoluteUrl(value, name, allowLocal) {
  if (typeof value !== "string" || !value.trim()) throw new Error(`${name} is required`);
  const raw = value.trim();
  let url;
  try { url = new URL(raw); } catch { throw new Error(`${name} must be an absolute URL`); }
  if (url.username || url.password || url.search || url.hash) throw new Error(`${name} cannot contain credentials, query or fragment`);
  const hostname = url.hostname.toLowerCase();
  const loopback = hostname === "localhost" || hostname === "[::1]" || /^127(?:\.\d{1,3}){3}$/.test(hostname);
  if (url.protocol !== "https:" && !(allowLocal && loopback && url.protocol === "http:"))
    throw new Error(`${name} requires HTTPS; HTTP is available only for explicit loopback development`);
  return raw;
}

function webOrigins(value, allowLocal) {
  if (typeof value !== "string") throw new Error("WEB_ALLOWED_ORIGINS must be a comma-separated list of origins");
  if (!value.trim()) return Object.freeze([]);
  const origins = value.split(",").map((part) => part.trim());
  for (const origin of origins) {
    let url;
    try { url = new URL(absoluteUrl(origin, "WEB_ALLOWED_ORIGINS", allowLocal)); }
    catch { throw new Error("WEB_ALLOWED_ORIGINS requires explicit HTTPS origins; loopback HTTP requires explicit development mode"); }
    // Store only serialized origins. Paths (including a trailing slash), wildcard
    // hosts, credentials and opaque origins must never broaden this allowlist.
    if (url.origin !== origin || url.pathname !== "/" || url.hostname.includes("*"))
      throw new Error("WEB_ALLOWED_ORIGINS entries must be exact origins without paths or wildcards");
  }
  return Object.freeze([...new Set(origins)]);
}

/** Global image retrieval stays paused until explicitly enabled after review. */
export function loadWordImagesEnabled(environment = process.env) {
  const value = environment.SAYROVE_WORD_IMAGES_ENABLED;
  if (value === undefined) return false;
  if (value !== 'true' && value !== 'false') throw new Error('SAYROVE_WORD_IMAGES_ENABLED must be true or false');
  return value === 'true';
}

export function loadConfig(environment = process.env) {
  if (environment.DATABASE_AUTH_MODE === 'azure-cli')
    throw new Error('Azure CLI database authentication is available only to migration commands');
  const required = ["PUBLIC_URL", "AUTH_ISSUER", "AUTH_AUDIENCE", "AUTH_JWKS_URL"];
  if (environment.DATABASE_AUTH_MODE !== 'azure-managed-identity') required.unshift('DATABASE_URL');
  const missing = required.filter((key) => !environment[key]);
  if (missing.length) throw new Error(`Missing required configuration: ${missing.join(", ")}`);
  const insecure = (environment.CLOUD_ALLOW_INSECURE_LOCAL ?? "false").toLowerCase();
  if (!["true", "false"].includes(insecure)) throw new Error("CLOUD_ALLOW_INSECURE_LOCAL must be true or false");
  const allowInsecureLocal = insecure === "true";
  const wordImagesEnabled = loadWordImagesEnabled(environment);
  const webAllowedOrigins = webOrigins(environment.WEB_ALLOWED_ORIGINS ?? "", allowInsecureLocal);
  const database = loadDatabaseConfig(environment);
  const databaseUrl = database.connectionString ?? null;
  const buildRevision = environment.SAYROVE_BUILD_REVISION || null;
  if (buildRevision !== null && (typeof buildRevision !== 'string' || !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u.test(buildRevision)))
    throw new Error('SAYROVE_BUILD_REVISION must be a full Git commit SHA');
  let publicUrl = absoluteUrl(environment.PUBLIC_URL, "PUBLIC_URL", allowInsecureLocal);
  if (new URL(publicUrl).pathname !== "/") throw new Error("PUBLIC_URL must be the service root URL");
  publicUrl = publicUrl.replace(/\/+$/, "");
  const authIssuer = absoluteUrl(environment.AUTH_ISSUER, "AUTH_ISSUER", allowInsecureLocal);
  const authJwksUrl = absoluteUrl(environment.AUTH_JWKS_URL, "AUTH_JWKS_URL", allowInsecureLocal);
  const authAudience = environment.AUTH_AUDIENCE;
  if (typeof authAudience !== "string" || !authAudience.trim()) throw new Error("AUTH_AUDIENCE is required");
  const requiredScopes = [...new Set((environment.AUTH_REQUIRED_SCOPES ?? "memory:read memory:write").split(/\s+/).filter(Boolean))];
  if (!requiredScopes.length) throw new Error("AUTH_REQUIRED_SCOPES must contain at least one scope");
  const writeScope = environment.AUTH_WRITE_SCOPE ?? 'memory:write';
  if (typeof writeScope !== 'string' || !writeScope || /\s|[\u0000-\u001f\u007f]/u.test(writeScope))
    throw new Error('AUTH_WRITE_SCOPE must name one delegated permission');
  const emailAuth = loadEmailAuthConfig(environment, { authIssuer, authAudience, authJwksUrl, requiredScopes, webAllowedOrigins });
  const emailAuthProxy = environment.SAYROVE_EMAIL_AUTH_PROXY ?? 'none';
  if (!['none', 'azure-app-service'].includes(emailAuthProxy))
    throw new Error('SAYROVE_EMAIL_AUTH_PROXY must name an explicitly trusted proxy');
  const rawPort = environment.PORT ?? "8080";
  if (!/^\d+$/.test(rawPort) || Number(rawPort) < 1 || Number(rawPort) > 65535) throw new Error("PORT must be between 1 and 65535");
  const enrichmentProvider = environment.SAYROVE_ENRICHMENT_PROVIDER ?? 'deepseek';
  if (typeof enrichmentProvider !== 'string' || !Object.hasOwn(PROVIDER_FACTORIES, enrichmentProvider))
    throw new Error('SAYROVE_ENRICHMENT_PROVIDER must name a registered provider');
  const keyName = enrichmentProvider === 'deepseek' ? 'DEEPSEEK_API_KEY'
    : enrichmentProvider === 'openai' ? 'OPENAI_API_KEY' : 'SAYROVE_ENRICHMENT_API_KEY';
  const rawApiKey = environment[keyName];
  if (rawApiKey != null && typeof rawApiKey !== 'string')
    throw new Error(`${keyName} must be a nonempty API key`);
  const enrichmentApiKey = rawApiKey?.trim() || null;
  const rawModel = environment.SAYROVE_ENRICHMENT_MODEL;
  if (rawModel != null && typeof rawModel !== 'string')
    throw new Error('SAYROVE_ENRICHMENT_MODEL must name a model');
  const enrichmentModel = rawModel?.trim() || (enrichmentProvider === 'deepseek' ? 'deepseek-flash' : null);
  const rawBaseUrl = environment.SAYROVE_ENRICHMENT_BASE_URL;
  if (rawBaseUrl != null && typeof rawBaseUrl !== 'string')
    throw new Error('SAYROVE_ENRICHMENT_BASE_URL must be an HTTPS API root');
  let enrichmentBaseUrl = rawBaseUrl?.trim() || null;
  if (enrichmentBaseUrl != null)
    enrichmentBaseUrl = absoluteUrl(enrichmentBaseUrl, 'SAYROVE_ENRICHMENT_BASE_URL', false).replace(/\/+$/, '');
  if (enrichmentProvider === 'openai-compatible' && !enrichmentBaseUrl)
    throw new Error('SAYROVE_ENRICHMENT_BASE_URL is required for openai-compatible');
  const speechProvider = environment.SAYROVE_SPEECH_PROVIDER ?? 'disabled';
  if (!['disabled', 'deepseek', 'openai-compatible', 'oxford', 'azure'].includes(speechProvider))
    throw new Error('SAYROVE_SPEECH_PROVIDER must name a registered provider');
  const speechKeyName = speechProvider === 'azure' ? 'AZURE_SPEECH_KEY' : speechProvider === 'oxford' ? 'OXFORD_APP_KEY' : speechProvider === 'deepseek' ? 'DEEPSEEK_API_KEY' : 'SAYROVE_SPEECH_API_KEY';
  const speechRawKey = speechProvider === 'disabled' ? null : environment[speechKeyName];
  if (speechRawKey != null && typeof speechRawKey !== 'string') throw new Error(`${speechKeyName} must be an API key`);
  if (speechProvider === 'azure' && speechRawKey != null && /[\r\n]/.test(speechRawKey)) throw new Error('AZURE_SPEECH_KEY must be an API key');
  const speechApiKey = speechRawKey?.trim() || null;
  const speechRawModel = environment.SAYROVE_SPEECH_MODEL;
  if (speechRawModel != null && (typeof speechRawModel !== 'string' || speechRawModel.length > 120 || /[\r\n]/.test(speechRawModel)))
    throw new Error('SAYROVE_SPEECH_MODEL must name a model');
  const speechModel = ['deepseek', 'oxford', 'azure'].includes(speechProvider) ? null : speechRawModel?.trim() || null;
  const speechRawVoice = environment.SAYROVE_SPEECH_VOICE;
  if (speechRawVoice != null && typeof speechRawVoice !== 'string') throw new Error('SAYROVE_SPEECH_VOICE must name a supported voice');
  const speechVoice = speechRawVoice?.trim() || (speechProvider === 'azure' ? AZURE_DEFAULT_VOICE : speechProvider === 'oxford' ? 'en-gb' : speechProvider === 'deepseek' ? 'stella' : 'alloy');
  if (typeof speechVoice !== 'string' || !/^[A-Za-z0-9_-]{1,80}$/.test(speechVoice)
      || (speechProvider === 'deepseek' && !['stella', 'tide'].includes(speechVoice)))
    throw new Error('SAYROVE_SPEECH_VOICE must name a supported voice');
  const speechRawBaseUrl = environment.SAYROVE_SPEECH_BASE_URL;
  if (speechRawBaseUrl != null && typeof speechRawBaseUrl !== 'string') throw new Error('SAYROVE_SPEECH_BASE_URL requires HTTPS');
  let speechBaseUrl = speechRawBaseUrl?.trim() || (speechProvider === 'oxford' ? OXFORD_SANDBOX : speechProvider === 'deepseek' ? 'https://api.deepseek.com' : null);
  if (speechBaseUrl) speechBaseUrl = absoluteUrl(speechBaseUrl, 'SAYROVE_SPEECH_BASE_URL', false).replace(/\/+$/, '');
  if (speechProvider === 'openai-compatible' && !speechBaseUrl)
    throw new Error('SAYROVE_SPEECH_BASE_URL is required for openai-compatible');
  const speechAppId = speechProvider === 'oxford' ? environment.OXFORD_APP_ID ?? null : null;
  if (speechProvider === 'oxford') validateOxford({ baseUrl: speechBaseUrl, voice: speechVoice, appId: speechAppId, apiKey: speechApiKey });
  const speechRawRegion = speechProvider === 'azure' ? environment.AZURE_SPEECH_REGION : null;
  if (speechRawRegion != null && typeof speechRawRegion !== 'string') throw new Error('AZURE_SPEECH_REGION must name a region');
  const speechRegion = speechRawRegion?.trim() || null;
  if (speechProvider === 'azure') validateAzure({ apiKey: speechApiKey, region: speechRegion, voice: speechVoice, baseUrl: speechBaseUrl });
  return Object.freeze({ enrichmentProvider, enrichmentApiKey, enrichmentModel, enrichmentBaseUrl, wordImagesEnabled,
    speechProvider, speechApiKey, speechModel, speechVoice, speechBaseUrl, speechAppId, speechRegion,
    databaseUrl, database, buildRevision, publicUrl, authIssuer, authAudience, authJwksUrl,
    requiredScopes: Object.freeze(requiredScopes), writeScope, allowInsecureLocal, webAllowedOrigins, emailAuth, emailAuthProxy,
    host: environment.HOST ?? "0.0.0.0", port: Number(rawPort), resourceUrl: publicUrl + "/mcp" });
}

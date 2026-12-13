import { writeFile } from 'node:fs/promises';
import { loadWebConfig, webResponseHeaders } from './server.mjs';

// These files are public. Keep this allowlist separate from service credentials.
export function createAzureWebFiles(env = process.env) {
  if (env.WEB_ALLOW_INSECURE_LOCAL === 'true')
    throw new Error('Azure static builds require HTTPS configuration');
  const config = loadWebConfig(env);
  const methods = ['GET', 'HEAD'];
  const staticWebAppConfig = {
    routes: [
      // The SPA uses its configured identity SDK, not the platform login endpoints.
      { route: '/.auth/*', statusCode: 404 },
      { route: '/*', methods: ['POST', 'PUT', 'DELETE', 'CONNECT', 'OPTIONS', 'TRACE', 'PATCH'],
        statusCode: 405, headers: { Allow: 'GET, HEAD' } },
      { route: '/', methods, rewrite: '/index.html' },
      { route: '/auth/callback', methods, rewrite: config.publicConfig.authProvider === 'entra' ? '/auth/callback.html' : '/index.html',
        ...(config.publicConfig.authProvider === 'entra' ? { headers: { 'Content-Security-Policy':
          webResponseHeaders(config)['Content-Security-Policy'].replace("frame-ancestors 'none'", "frame-ancestors 'self'") } } : {}) },
      { route: '/config.json', methods, headers: { 'Cache-Control': 'no-store' } },
      { route: '/healthz', methods, rewrite: '/healthz.json', headers: { 'Cache-Control': 'no-store' } },
      { route: '/assets/*', methods, headers: { 'Cache-Control': 'public, max-age=0, must-revalidate' } },
    ],
    globalHeaders: webResponseHeaders(config),
    mimeTypes: { '.json': 'application/json' },
  };
  // Unknown paths retain a 404, matching the static Node server. Only the real
  // OAuth callback is rewritten, so missing files never return the application.
  return Object.freeze({
    'config.json': config.publicConfig,
    'staticwebapp.config.json': staticWebAppConfig,
    'healthz.json': { status: 'ok' },
  });
}

export async function writeAzureWebFiles(files, output) {
  await Promise.all(Object.entries(files).map(([name, value]) =>
    writeFile(new URL(name, output), `${JSON.stringify(value, null, 2)}\n`)));
}

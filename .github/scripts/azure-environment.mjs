import { appendFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { validateEntraConfig } from '../../web/entra-config.js';

const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;

export function deploymentEnvironment(env) {
  if (env.GITHUB_EVENT_NAME !== 'push' || env.GITHUB_REF_TYPE !== 'branch')
    throw new Error('Azure deployments require a branch push event');
  if (env.GITHUB_REF === 'refs/heads/main') return 'dev';
  if (/^refs\/heads\/release\/.+/.test(env.GITHUB_REF ?? '') &&
      !/[\r\n]/.test(env.GITHUB_REF)) return 'prod';
  throw new Error('Only main and release/ branches may deploy to Azure');
}

export function httpsOrigin(value, name) {
  let url;
  try { url = new URL(value); } catch { throw new Error(`${name} must be an HTTPS origin`); }
  if (url.protocol !== 'https:' || url.origin !== value || url.username || url.password ||
      url.pathname !== '/' || url.search || url.hash || url.hostname.includes('*'))
    throw new Error(`${name} must be an exact HTTPS origin`);
  return value;
}

function privateConfiguration(env) {
  if (typeof env.AZURE_DEPLOYMENT_CONFIG !== 'string' || !env.AZURE_DEPLOYMENT_CONFIG.trim())
    throw new Error('Missing GitHub Environment secret AZURE_DEPLOYMENT_CONFIG');
  try { return JSON.parse(env.AZURE_DEPLOYMENT_CONFIG); }
  catch { throw new Error('AZURE_DEPLOYMENT_CONFIG must contain valid JSON'); }
}

export function resolveEnvironment(env = process.env, suppliedConfig) {
  const name = deploymentEnvironment(env);
  const input = suppliedConfig ?? privateConfiguration(env);
  if (!input || typeof input !== 'object' || Array.isArray(input))
    throw new Error('AZURE_DEPLOYMENT_CONFIG must contain one environment object');
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/u.test(input.repository ?? '') || env.GITHUB_REPOSITORY !== input.repository)
    throw new Error('Deployment repository does not match the private configuration');
  if (input.environment !== name)
    throw new Error('Private deployment configuration belongs to another environment');
  if (env.DEPLOY_ENVIRONMENT && env.DEPLOY_ENVIRONMENT !== name)
    throw new Error('Branch and GitHub Environment do not match');
  const config = { ...input };
  for (const key of ['tenantId', 'subscriptionId', 'clientId']) {
    if (!uuid.test(config[key] ?? '')) throw new Error(`Missing Azure ${key}`);
  }
  if (config.resourceGroup !== `rg-sayrove-${name}` || config.apiApp !== `sayrove-${name}` ||
      config.staticApp !== `app-sayrove-${name}` || config.apiContainer !== 'main')
    throw new Error('Azure resource names do not match the selected environment');
  httpsOrigin(config.webOrigin, 'webOrigin');
  httpsOrigin(config.apiOrigin, 'apiOrigin');
  const auth = config.auth;
  if (auth?.provider !== 'entra' || !uuid.test(auth.clientId ?? '') || !uuid.test(auth.apiAudience ?? ''))
    throw new Error('Missing public Entra configuration');
  validateEntraConfig({ entraAuthority: auth.authority, entraClientId: auth.clientId,
    entraIssuer: auth.issuer, entraScopes: auth.scopes });
  const expectedScopes = [`api://${auth.apiAudience}/Sayrove.Read`, `api://${auth.apiAudience}/Sayrove.Write`];
  if (JSON.stringify(auth.scopes) !== JSON.stringify(expectedScopes))
    throw new Error('Entra delegated API permissions are not configured');
  const pg = config.postgres;
  if (!pg || !new RegExp(`^pg-sayrove-${name}-[a-z0-9-]+\\.postgres\\.database\\.azure\\.com$`).test(pg.host ?? '') ||
      pg.database !== `sayrove_${name}` || typeof pg.runtimeUser !== 'string' || !pg.runtimeUser ||
      typeof pg.migratorUser !== 'string' || !pg.migratorUser || pg.runtimeUser === pg.migratorUser)
    throw new Error('PostgreSQL metadata does not match the selected environment');
  return config;
}

export function configurationMasks(config) {
  const values = new Set();
  const visit = value => {
    if (typeof value === 'string' && value.length >= 8) values.add(value);
    else if (Array.isArray(value)) value.forEach(visit);
    else if (value && typeof value === 'object') Object.values(value).forEach(visit);
  };
  visit(config);
  return [...values].map(value => '::add-mask::' + value.replace(/%/gu, '%25').replace(/\r/gu, '%0D').replace(/\n/gu, '%0A'));
}

export function writeGithubTarget(env = process.env) {
  const environment = deploymentEnvironment(env);
  if (!env.GITHUB_OUTPUT) throw new Error('GITHUB_OUTPUT is required');
  appendFileSync(env.GITHUB_OUTPUT, `environment=${environment}\n`);
}

export function prepareGithubEnvironment(env = process.env, write = console.log) {
  if (env.GITHUB_ACTIONS !== 'true') throw new Error('Private deployment configuration may be prepared only on a GitHub runner');
  const config = resolveEnvironment(env);
  configurationMasks(config).forEach(line => write(line));
  // Only the non-sensitive branch target crosses job boundaries. Never emit
  // private configuration into step/job outputs, logs, summaries or artifacts.
  writeGithubTarget(env);
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  try {
    if (process.argv.includes('--github-target')) writeGithubTarget();
    else if (process.argv.includes('--github-output')) prepareGithubEnvironment();
    else throw new Error('Specify --github-target or --github-output; private configuration is never printed');
  } catch (error) { console.error(error.message); process.exitCode = 1; }
}

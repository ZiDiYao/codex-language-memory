import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { appendFileSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { isIP } from 'node:net';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { resolveEnvironment } from './azure-environment.mjs';

const exec = promisify(execFile);
const root = new URL('../../', import.meta.url);

export function validateRuntimeSettings(config, settings) {
  const values = Object.fromEntries(settings.map(({ name, value }) => [name, value]));
  for (const name of ['AUTH_ISSUER', 'AUTH_AUDIENCE', 'AUTH_JWKS_URL'])
    if (typeof values[name] !== 'string' || !values[name]) throw new Error(`Missing API setting ${name}`);
  if (values.AUTH_ISSUER !== config.auth.issuer || values.AUTH_AUDIENCE !== config.auth.apiAudience ||
      (config.auth.jwksUri && values.AUTH_JWKS_URL !== config.auth.jwksUri) ||
      values.AUTH_REQUIRED_SCOPES !== 'Sayrove.Read Sayrove.Write' || values.AUTH_WRITE_SCOPE !== 'Sayrove.Write')
    throw new Error('API authentication does not match this environment Entra application');
  if (values.PUBLIC_URL !== config.apiOrigin || values.WEB_ALLOWED_ORIGINS !== config.webOrigin)
    throw new Error('API public URL or browser origin belongs to a different environment');
  if (values.SAYROVE_EMAIL_OTP_ENABLED !== 'true' || values.ENTRA_NATIVE_CLIENT_ID !== config.auth.clientId ||
      values.ENTRA_NATIVE_AUTHORITY !== config.auth.authority || values.SAYROVE_EMAIL_AUTH_PROXY !== 'azure-app-service')
    throw new Error('Inline email authentication must use this environment Entra application and trusted App Service proxy');
  if (values.DATABASE_AUTH_MODE !== 'azure-managed-identity')
    throw new Error('The API must authenticate to PostgreSQL with managed identity');
  if (values.DATABASE_URL || values.PGPASSWORD)
    throw new Error('Password database settings must be removed before Azure deployment');
  if (values.SAYROVE_WORD_IMAGES_ENABLED !== 'false')
    throw new Error('Image retrieval must remain explicitly paused');
  if (values.SAYROVE_BUILD_REVISION)
    throw new Error('Runtime settings must not override the revision baked into the image');
  if (values.CLOUD_ALLOW_INSECURE_LOCAL && values.CLOUD_ALLOW_INSECURE_LOCAL !== 'false')
    throw new Error('Insecure development mode is not allowed in Azure');
  const pg = config.postgres;
  if (!pg || !/^[a-z0-9-]+\.postgres\.database\.azure\.com$/.test(pg.host ?? '') ||
      !/^[a-z][a-z0-9_]*$/.test(pg.database ?? '') || !pg.migratorUser || !pg.runtimeUser)
    throw new Error('Independent PostgreSQL deployment metadata is not configured');
  if (values.PGHOST !== pg.host || values.PGDATABASE !== pg.database || values.PGUSER !== pg.runtimeUser)
    throw new Error('API PostgreSQL settings do not match the private environment configuration');
  if (values.PGPORT && values.PGPORT !== '5432') throw new Error('Unexpected PostgreSQL port');
  return pg;
}

export function validateImage(image, owner) {
  const expected = `ghcr.io/${owner.toLowerCase()}/sayrove-api@sha256:`;
  if (typeof image !== 'string' || !image.startsWith(expected) ||
      !/^[a-f0-9]{64}$/.test(image.slice(expected.length)))
    throw new Error('Deployment requires the published immutable API image digest');
  return image;
}

export function validateBuiltPlatform(platform) {
  if (platform !== 'linux/amd64')
    throw new Error('The API runtime image must be a runnable linux/amd64 image');
  return platform;
}

export function runnerAddress(value) {
  const ip = value.trim();
  const parts = ip.split('.').map(Number);
  if (isIP(ip) !== 4 || [0, 10, 127].includes(parts[0]) ||
      (parts[0] === 169 && parts[1] === 254) || (parts[0] === 192 && parts[1] === 168) ||
      (parts[0] === 172 && parts[1] >= 16 && parts[1] <= 31))
    throw new Error('Could not determine this runner public IPv4 address');
  return ip;
}

export function commandFailure(file, args, error, env = process.env) {
  const exit = Number.isInteger(error?.code) ? error.code : 'unknown';
  // Only these Docker operations consume public source or registry metadata.
  // Azure and migration stderr can contain application settings or credentials.
  let stage;
  if (file === 'docker') {
    if (args[0] === 'buildx' && args[1] === 'build') stage = 'docker buildx build';
    else if (args[0] === 'build' || args[0] === 'push') stage = `docker ${args[0]}`;
    else if (args[0] === 'image' && args[1] === 'inspect') stage = 'docker image inspect';
    else if (args[0] === '--config' && args[2] === 'manifest' && args[3] === 'inspect') stage = 'docker manifest inspect';
  }
  const summary = `${stage ?? `${file} command`} failed (exit ${exit}); deployment stopped`;
  if (!stage || (typeof error?.stderr !== 'string' && !Buffer.isBuffer(error?.stderr))) return summary;
  let detail = String(error.stderr);
  if (typeof env.GHCR_TOKEN === 'string' && env.GHCR_TOKEN)
    detail = detail.replaceAll(env.GHCR_TOKEN, '[redacted]');
  detail = detail.replace(/github_pat_[A-Za-z0-9_]+|gh[pousr]_[A-Za-z0-9]+/gu, '[redacted]')
    .replace(/\u001b\[[0-?]*[ -/]*[@-~]/gu, '')
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/gu, '')
    .replaceAll('::', ': :').trim();
  return detail ? `${summary}\n${detail.slice(-6000)}` : summary;
}

async function command(file, args, options = {}) {
  try {
    const result = await exec(file, args, { cwd: root, timeout: 600000,
      maxBuffer: 8 * 1024 * 1024, ...options });
    if (options.print && result.stdout) process.stdout.write(result.stdout);
    return result.stdout.trim();
  } catch (error) { throw new Error(commandFailure(file, args, error, options.env ?? process.env)); }
}

async function az(config, args) {
  return command('az', [...args, '--subscription', config.subscriptionId, '--only-show-errors', '--output', 'json']);
}

/** App Service activates image changes itself; another restart can cancel MSI startup. */
export async function activateApiImage(config, image, port, runAzure = az) {
  await runAzure(config, ['webapp', 'sitecontainers', 'update', '--name', config.apiApp,
    '--resource-group', config.resourceGroup, '--container-name', config.apiContainer,
    '--image', image, '--target-port', String(port), '--is-main', 'true']);
}

export const API_READY_TIMEOUT_MS = 20 * 60 * 1000;

/** One uninterrupted cold-start window, including network time, for the exact image. */
export async function waitForApiRevision(origin, revision, { fetchImpl = fetch, now = () => performance.now(),
  wait = milliseconds => new Promise(resolve => setTimeout(resolve, milliseconds)), timeoutMs = API_READY_TIMEOUT_MS } = {}) {
  if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(revision ?? '') || !Number.isSafeInteger(timeoutMs) || timeoutMs < 1)
    throw new Error('Invalid API readiness boundary');
  const deadline = now() + timeoutMs;
  while (now() < deadline) {
    try {
      const response = await fetchImpl(origin + '/readyz', { redirect: 'manual', cache: 'no-store',
        signal: AbortSignal.timeout(Math.max(1, Math.min(10000, Math.ceil(deadline - now())))) });
      const body = response.status === 200 ? await response.json() : null;
      if (now() <= deadline && body?.status === 'ok' && body.revision === revision) return true;
    } catch { /* A cold MSI container can delay requests before Node starts. */ }
    const remaining = deadline - now();
    if (remaining > 0) await wait(Math.min(10000, remaining));
  }
  return false;
}

async function runtimePreflight(config) {
  // Values stay inside this process; they are never printed, emitted as job
  // outputs, or copied to a workflow artifact/GitHub secret.
  const settings = JSON.parse(await az(config, ['webapp', 'config', 'appsettings', 'list',
    '--name', config.apiApp, '--resource-group', config.resourceGroup]));
  return validateRuntimeSettings(config, settings);
}

function firewallState(env) {
  if (!env.RUNNER_TEMP || !/^\d+$/.test(env.GITHUB_RUN_ID ?? '') || !/^\d+$/.test(env.GITHUB_RUN_ATTEMPT ?? ''))
    throw new Error('Missing GitHub runner deployment identity');
  return join(env.RUNNER_TEMP, `sayrove-pg-firewall-${env.GITHUB_RUN_ID}-${env.GITHUB_RUN_ATTEMPT}.json`);
}

async function cleanup(config, env) {
  const path = firewallState(env);
  if (!existsSync(path)) return;
  const state = JSON.parse(readFileSync(path, 'utf8'));
  const expectedRule = `gh-${env.GITHUB_RUN_ID}-${env.GITHUB_RUN_ATTEMPT}`;
  if (state.resourceGroup !== config.resourceGroup || state.name !== expectedRule ||
      state.server !== config.postgres?.host?.split('.')[0])
    throw new Error('Firewall cleanup does not match this deployment');
  try {
    await exec('az', ['postgres', 'flexible-server', 'firewall-rule', 'delete',
      '--resource-group', state.resourceGroup, '--server-name', state.server,
      '--name', state.name, '--yes', '--subscription', config.subscriptionId,
      '--only-show-errors', '--output', 'none'], { timeout: 120000 });
  } catch (error) {
    if (!/ResourceNotFound|FirewallRuleNotFound|does not exist/i.test(error.stderr ?? ''))
      throw new Error('Temporary runner firewall cleanup failed; remove the run-specific rule');
  }
}

async function publish(config, env) {
  await runtimePreflight(config);
  if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(env.GITHUB_SHA ?? '') || !env.GHCR_TOKEN)
    throw new Error('Missing commit revision or ephemeral registry publishing token');
  const owner = env.GITHUB_REPOSITORY.split('/')[0];
  const image = `ghcr.io/${owner.toLowerCase()}/sayrove-api:${env.GITHUB_SHA}`;
  // Azure Linux B1 runs amd64. Load one runnable image into the daemon,
  // without an attached attestation/index that an ordinary push may omit.
  await command('docker', ['buildx', 'build', '--platform', 'linux/amd64', '--provenance=false', '--load',
    '--file', 'backend-node/Dockerfile',
    '--build-arg', `SAYROVE_BUILD_REVISION=${env.GITHUB_SHA}`,
    '--label', `org.opencontainers.image.source=https://github.com/${env.GITHUB_REPOSITORY}`,
    '--label', `org.opencontainers.image.revision=${env.GITHUB_SHA}`,
    '--tag', image, 'backend-node'], { print: true });
  validateBuiltPlatform(await command('docker', ['image', 'inspect', '--format', '{{.Os}}/{{.Architecture}}', image]));
  // Pass the short-lived GitHub token through stdin, never a command argument.
  await new Promise((resolve, reject) => {
    const child = execFile('docker', ['login', 'ghcr.io', '--username', owner, '--password-stdin'],
      { timeout: 30000 }, error => error ? reject(new Error('Container registry login failed')) : resolve());
    child.stdin.end(env.GHCR_TOKEN);
  });
  await command('docker', ['push', image], { print: true });
  const digest = await command('docker', ['image', 'inspect', '--format', '{{index .RepoDigests 0}}', image]);
  validateImage(digest, owner);
  const anonymous = mkdtempSync(join(env.RUNNER_TEMP, 'sayrove-anonymous-pull-'));
  try { await command('docker', ['--config', anonymous, 'manifest', 'inspect', digest]); }
  catch { throw new Error('Make the sayrove-api GHCR package public before deploying; Azure uses anonymous image pulls'); }
  if (!env.GITHUB_OUTPUT) throw new Error('GITHUB_OUTPUT is required');
  appendFileSync(env.GITHUB_OUTPUT, `image=${digest}\n`);
}

async function deploy(config, env) {
  const pg = await runtimePreflight(config);
  const image = validateImage(env.IMAGE_DIGEST, env.GITHUB_REPOSITORY.split('/')[0]);
  const baseArgs = ['--name', config.apiApp, '--resource-group', config.resourceGroup,
    '--container-name', config.apiContainer];
  const previous = JSON.parse(await az(config, ['webapp', 'sitecontainers', 'show', ...baseArgs,
    '--query', '{image:properties.image || image,port:properties.targetPort || targetPort,auth:properties.authType || authType}']));
  if (!previous.image || !/^\d+$/.test(String(previous.port)) || previous.auth !== 'Anonymous')
    throw new Error('Expected an existing main container with anonymous registry authentication');
  const ipResponse = await fetch('https://api.ipify.org', { signal: AbortSignal.timeout(15000) });
  if (!ipResponse.ok) throw new Error('Runner public address lookup failed');
  const ip = runnerAddress(await ipResponse.text());
  const state = { resourceGroup: config.resourceGroup, server: pg.host.split('.')[0],
    name: `gh-${env.GITHUB_RUN_ID}-${env.GITHUB_RUN_ATTEMPT}` };
  writeFileSync(firewallState(env), JSON.stringify(state), { mode: 0o600 });
  await az(config, ['postgres', 'flexible-server', 'firewall-rule', 'create',
    '--resource-group', state.resourceGroup, '--server-name', state.server,
    '--name', state.name, '--start-ip-address', ip, '--end-ip-address', ip]);
  const migrationEnv = { ...env, DATABASE_AUTH_MODE: 'azure-cli', PGHOST: pg.host,
    PGDATABASE: pg.database, PGUSER: pg.migratorUser, PGPORT: '5432', SAYROVE_WORD_IMAGES_ENABLED: 'false' };
  delete migrationEnv.DATABASE_URL;
  delete migrationEnv.PGPASSWORD;
  delete migrationEnv.AZURE_POSTGRESQL_CLIENT_ID;
  await command('node', ['src/deploy-migrate.js'], { cwd: new URL('../../backend-node/', import.meta.url),
    env: migrationEnv, print: true });
  let changed = false;
  try {
    // Mark before the request: an interrupted ARM request may still have applied.
    changed = true;
    console.info('api_image_configuration_update_started');
    await activateApiImage(config, image, 8080);
    console.info('api_image_configuration_updated');
    console.info('api_readiness_wait_started');
    const ready = await waitForApiRevision(config.apiOrigin, env.GITHUB_SHA);
    if (!ready) throw new Error('The new API image did not become ready');
    console.info('api_readiness_confirmed');
    if (env.GITHUB_STEP_SUMMARY) appendFileSync(env.GITHUB_STEP_SUMMARY,
      `API deployed to ${config.environment}.\n\nRevision: \`${env.GITHUB_SHA}\`\n`);
  } catch {
    console.info('api_previous_image_configuration_restore_started');
    if (changed) await activateApiImage(config, previous.image, previous.port);
    throw new Error('API rollout failed; previous image configuration restored. Verify runtime readiness. Database migrations were not reversed');
  }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  try {
    const config = resolveEnvironment();
    if (process.argv.includes('--cleanup-firewall')) await cleanup(config, process.env);
    else if (process.argv.includes('--publish')) await publish(config, process.env);
    else if (process.argv.includes('--deploy')) await deploy(config, process.env);
    else throw new Error('Specify --publish, --deploy, or --cleanup-firewall');
  } catch (error) { console.error(error.message); process.exitCode = 1; }
}

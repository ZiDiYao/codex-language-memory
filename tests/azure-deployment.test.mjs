import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { configurationMasks, deploymentEnvironment, httpsOrigin, prepareGithubEnvironment,
  resolveEnvironment, writeGithubTarget } from '../.github/scripts/azure-environment.mjs';
import { API_READY_TIMEOUT_MS, activateApiImage, waitForApiRevision, commandFailure, runnerAddress, validateBuiltPlatform, validateImage, validateRuntimeSettings } from '../.github/scripts/azure-api-deploy.mjs';

const tenant = '11111111-1111-4111-8111-111111111111';
const api = '22222222-2222-4222-8222-222222222222';
function configuration(name = 'dev') {
  return { repository: 'example-owner/example-repository', environment: name,
    tenantId: tenant, subscriptionId: tenant, clientId: tenant,
    resourceGroup: `rg-sayrove-${name}`, apiApp: `sayrove-${name}`, apiContainer: 'main',
    staticApp: `app-sayrove-${name}`, webOrigin: `https://${name}.sayrove.example`,
    apiOrigin: `https://api-${name}.sayrove.example`,
    auth: { provider: 'entra', authority: `https://sayrove${name}.ciamlogin.com/${tenant}`,
      clientId: tenant, issuer: `https://sayrove${name}.ciamlogin.com/${tenant}/v2.0`,
      apiAudience: api, scopes: [`api://${api}/Sayrove.Read`, `api://${api}/Sayrove.Write`] },
    postgres: { host: `pg-sayrove-${name}-example.postgres.database.azure.com`, database: `sayrove_${name}`,
      runtimeUser: 'example_runtime', migratorUser: 'example_migrator' },
  };
}
const push = (ref = 'refs/heads/main') => ({ GITHUB_EVENT_NAME: 'push', GITHUB_REF_TYPE: 'branch',
  GITHUB_REF: ref, GITHUB_REPOSITORY: 'example-owner/example-repository' });
function settings(config) {
  return Object.entries({ AUTH_ISSUER: config.auth.issuer, AUTH_AUDIENCE: config.auth.apiAudience,
    AUTH_JWKS_URL: `https://sayrove.ciamlogin.com/${tenant}/discovery/v2.0/keys`,
    AUTH_REQUIRED_SCOPES: 'Sayrove.Read Sayrove.Write', AUTH_WRITE_SCOPE: 'Sayrove.Write',
    PUBLIC_URL: config.apiOrigin, WEB_ALLOWED_ORIGINS: config.webOrigin,
    SAYROVE_EMAIL_OTP_ENABLED: 'true', ENTRA_NATIVE_CLIENT_ID: config.auth.clientId,
    ENTRA_NATIVE_AUTHORITY: config.auth.authority, SAYROVE_EMAIL_AUTH_PROXY: 'azure-app-service',
    DATABASE_AUTH_MODE: 'azure-managed-identity', PGHOST: config.postgres.host,
    PGDATABASE: config.postgres.database, PGUSER: config.postgres.runtimeUser,
    SAYROVE_WORD_IMAGES_ENABLED: 'false' }).map(([name, value]) => ({ name, value }));
}
function settingChanged(config, key, value) {
  return [...settings(config).filter(item => item.name !== key), { name: key, value }];
}

test('branch push routing accepts main and every release/ prefix depth', () => {
  assert.equal(deploymentEnvironment(push()), 'dev');
  for (const ref of ['refs/heads/release/1.0', 'refs/heads/release/2026/12'])
    assert.equal(deploymentEnvironment(push(ref)), 'prod');
});

test('PRs, tags, manual calls and similarly named branches cannot deploy', () => {
  for (const event of ['pull_request', 'pull_request_target', 'workflow_dispatch', 'workflow_call', 'release'])
    assert.throws(() => deploymentEnvironment({ ...push('refs/heads/release/1.0'), GITHUB_EVENT_NAME: event }));
  for (const ref of ['refs/tags/release/1.0', 'refs/heads/release', 'refs/heads/release/',
    'refs/heads/releases/1.0', 'refs/heads/feature/release/1.0', 'refs/heads/release/1.0\n'])
    assert.throws(() => deploymentEnvironment(push(ref)));
  assert.throws(() => deploymentEnvironment({ ...push('refs/heads/release/1.0'), GITHUB_REF_TYPE: 'tag' }));
});

test('repository and GitHub Environment must both match the branch', () => {
  assert.equal(resolveEnvironment(push(), configuration()).environment, 'dev');
  assert.equal(resolveEnvironment(push('refs/heads/release/1.0'), configuration('prod')).environment, 'prod');
  assert.throws(() => resolveEnvironment({ ...push(), DEPLOY_ENVIRONMENT: 'prod' }, configuration()));
  assert.throws(() => resolveEnvironment({ ...push(), GITHUB_REPOSITORY: 'someone/fork' }, configuration()));
  assert.throws(() => resolveEnvironment(push(), configuration('prod')));
  const crossed = configuration();
  crossed.apiApp = configuration('prod').apiApp;
  assert.throws(() => resolveEnvironment(push(), crossed));
  const crossedDatabase = configuration(); crossedDatabase.postgres = configuration('prod').postgres;
  assert.throws(() => resolveEnvironment(push(), crossedDatabase));
});

test('deployment reads only the flat environment secret and has no repository-file fallback', () => {
  assert.throws(() => resolveEnvironment(push()), /Missing GitHub Environment secret/);
  assert.throws(() => resolveEnvironment({ ...push(), AZURE_DEPLOYMENT_CONFIG: '{invalid-private-value' }), /valid JSON/);
  for (const value of [null, [], { dev: configuration() }])
    assert.throws(() => resolveEnvironment({ ...push(), AZURE_DEPLOYMENT_CONFIG: JSON.stringify(value) }));
  const env = { ...push(), AZURE_DEPLOYMENT_CONFIG: JSON.stringify(configuration()) };
  assert.deepEqual(resolveEnvironment(env), configuration());
});

test('test-job target resolution needs no deployment secret and never emits configuration', t => {
  const directory = mkdtempSync(join(tmpdir(), 'sayrove-target-test-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const output = join(directory, 'output');
  const env = { ...push(), GITHUB_OUTPUT: output, AZURE_DEPLOYMENT_CONFIG: 'unread-invalid-private-config' };
  writeGithubTarget(env);
  assert.equal(readFileSync(output, 'utf8'), 'environment=dev\n');
  const stdout = execFileSync(process.execPath, ['.github/scripts/azure-environment.mjs', '--github-target'],
    { env, encoding: 'utf8' });
  assert.equal(stdout, '');
  assert.equal(readFileSync(output, 'utf8'), 'environment=dev\nenvironment=dev\n');
});

test('runner masks private leaf strings before outputs and outputs only the environment', t => {
  const directory = mkdtempSync(join(tmpdir(), 'sayrove-mask-test-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const output = join(directory, 'output');
  const env = { ...push(), GITHUB_ACTIONS: 'true', GITHUB_OUTPUT: output,
    AZURE_DEPLOYMENT_CONFIG: JSON.stringify(configuration()) };
  const commands = [];
  prepareGithubEnvironment(env, (...args) => {
    assert.equal(args.length, 1, 'logging must not receive the array index or complete private mask array');
    commands.push(args[0]);
  });
  assert.ok(commands.includes('::add-mask::' + configuration().postgres.host));
  assert.ok(commands.includes('::add-mask::' + configuration().tenantId));
  assert.ok(commands.includes('::add-mask::' + configuration().auth.scopes[0]));
  const stdout = execFileSync(process.execPath, ['.github/scripts/azure-environment.mjs', '--github-output'],
    { env, encoding: 'utf8' });
  assert.deepEqual(stdout.trim().split('\n'), commands, 'the default console logger must emit one bare mask command per line');
  assert.equal(readFileSync(output, 'utf8'), 'environment=dev\nenvironment=dev\n');
  assert.deepEqual(configurationMasks({ nested: ['private%value\r\nline', 'short'] }),
    ['::add-mask::private%25value%0D%0Aline']);
  assert.throws(() => prepareGithubEnvironment({ ...env, GITHUB_ACTIONS: undefined }, () => assert.fail('must not print outside runner')),
    /only on a GitHub runner/);
});

test('Docker failure diagnostics identify the stage and redact registry credentials', () => {
  const exactToken = 'synthetic-registry-credential';
  const githubTokens = ['ghp_' + 'a'.repeat(36), 'ghs_' + 'b'.repeat(36), 'github_pat_' + 'c'.repeat(60)];
  const detail = `denied: permission to publish ${exactToken} ${githubTokens.join(' ')}\n::error::untrusted command`;
  for (const [args, stage] of [[['build', '--file', 'backend-node/Dockerfile'], 'docker build'],
    [['push', 'ghcr.io/example/api:revision'], 'docker push'],
    [['buildx', 'build', '--platform', 'linux/amd64'], 'docker buildx build'],
    [['image', 'inspect', '--format', 'template'], 'docker image inspect'],
    [['--config', '/tmp/anonymous', 'manifest', 'inspect', 'digest'], 'docker manifest inspect']]) {
    const message = commandFailure('docker', args, { code: 1, stderr: detail }, { GHCR_TOKEN: exactToken });
    assert.ok(message.startsWith(`${stage} failed (exit 1)`));
    assert.match(message, /denied: permission to publish/);
    for (const credential of [exactToken, ...githubTokens]) assert.ok(!message.includes(credential));
    assert.ok(!message.includes('::error::'), 'subprocess output must not become a runner command');
  }
});

test('failure diagnostics are bounded and exclude Azure, migration, login and stdout output', () => {
  const error = { code: 23, stderr: 'private-setting-value', stdout: 'private-stdout-value' };
  for (const [file, args] of [['az', ['webapp', 'config', 'appsettings', 'list']],
    ['node', ['src/deploy-migrate.js']], ['docker', ['login', 'ghcr.io']],
    ['docker', ['buildx', 'create']]]) {
    const message = commandFailure(file, args, error, {});
    assert.match(message, /failed \(exit 23\)/);
    assert.ok(!message.includes('private-'));
  }
  const message = commandFailure('docker', ['build'], { code: 1, stderr: 'x'.repeat(15000), stdout: 'private-stdout-value' }, {});
  assert.ok(message.length <= 6100);
  assert.ok(!message.includes('private-stdout-value'));
});

test('origins reject wildcards, credentials, paths and insecure transports', () => {
  assert.equal(httpsOrigin('https://app.sayrove.example', 'web'), 'https://app.sayrove.example');
  for (const origin of ['http://localhost:8080', 'https://*.sayrove.example', 'https://user:pass@app.example',
    'https://app.example/', 'https://app.example/path', 'https://app.example?q=x', 'https://app.example#hash'])
    assert.throws(() => httpsOrigin(origin, 'web'));
});

test('public Entra settings must include the actual delegated API permissions', () => {
  for (const change of [auth => { auth.provider = 'auth0'; }, auth => { auth.clientId = null; },
    auth => { auth.authority = 'http://tenant.ciamlogin.com/tenant'; }, auth => { auth.issuer = null; },
    auth => { auth.scopes = [`api://${api}/.default`]; }]) {
    const incomplete = configuration(); change(incomplete.auth);
    assert.throws(() => resolveEnvironment(push(), incomplete));
  }
});

test('API deployment requires independent managed identity database and paused images', () => {
  const config = resolveEnvironment(push(), configuration());
  assert.deepEqual(validateRuntimeSettings(config, settings(config)), config.postgres);
  for (const [key, value] of [
    ['AUTH_ISSUER', configuration('prod').auth.issuer], ['AUTH_AUDIENCE', tenant],
    ['AUTH_REQUIRED_SCOPES', 'memory:read memory:write'], ['AUTH_WRITE_SCOPE', 'memory:write'],
    ['PUBLIC_URL', configuration('prod').apiOrigin], ['WEB_ALLOWED_ORIGINS', '*'],
    ['SAYROVE_EMAIL_OTP_ENABLED', 'false'], ['SAYROVE_EMAIL_OTP_ENABLED', ''],
    ['ENTRA_NATIVE_CLIENT_ID', api], ['ENTRA_NATIVE_AUTHORITY', configuration('prod').auth.authority],
    ['SAYROVE_EMAIL_AUTH_PROXY', 'none'], ['SAYROVE_EMAIL_AUTH_PROXY', '*'],
    ['WEB_ALLOWED_ORIGINS', `${config.webOrigin},${configuration('prod').webOrigin}`],
    ['DATABASE_AUTH_MODE', 'azure-cli'], ['DATABASE_URL', 'postgres://password@example/db'],
    ['PGPASSWORD', 'do-not-use'], ['PGHOST', configuration('prod').postgres.host],
    ['PGDATABASE', configuration('prod').postgres.database], ['PGUSER', config.postgres.migratorUser],
    ['SAYROVE_WORD_IMAGES_ENABLED', 'true'], ['SAYROVE_WORD_IMAGES_ENABLED', ''],
    ['SAYROVE_BUILD_REVISION', 'a'.repeat(40)], ['CLOUD_ALLOW_INSECURE_LOCAL', 'true'],
  ]) assert.throws(() => validateRuntimeSettings(config, settingChanged(config, key, value)), key);
});

test('only the intended public registry image by immutable digest is accepted', () => {
  const image = `ghcr.io/zidiyao/sayrove-api@sha256:${'a'.repeat(64)}`;
  assert.equal(validateImage(image, 'ZiDiYao'), image);
  for (const invalid of ['ghcr.io/zidiyao/sayrove-api:latest', image.replace('zidiyao', 'someone'),
    image.replace('sayrove-api', 'other-app'), image + '\n', image.slice(0, -1)])
    assert.throws(() => validateImage(invalid, 'ZiDiYao'));
});

test('image updates and rollbacks do not cancel the platform automatic startup with another restart', async () => {
  const config = configuration(), calls = [];
  const runAzure = async (selected, args) => { assert.equal(selected, config); calls.push(args); };
  for (const [image, port] of [['ghcr.io/example/new@sha256:' + 'a'.repeat(64), 8080],
    ['ghcr.io/example/previous@sha256:' + 'b'.repeat(64), 80]]) {
    await activateApiImage(config, image, port, runAzure);
    const update = calls.at(-1);
    assert.deepEqual(update.slice(0, 3), ['webapp', 'sitecontainers', 'update']);
    assert.equal(update[update.indexOf('--image') + 1], image);
    assert.equal(update[update.indexOf('--target-port') + 1], String(port));
  }
  assert.equal(calls.length, 2);
  assert.ok(calls.every(args => !args.includes('restart')));
});

test('an unsuccessful image update cannot report activation or restart the unmodified site', async () => {
  const config = configuration(); let calls = 0;
  await assert.rejects(activateApiImage(config, 'image', 8080, async () => { calls++; throw new Error('ARM unavailable'); }));
  assert.equal(calls, 1);
});

test('readiness allows a thirteen-minute MSI cold start without accepting the previous process', async () => {
  let clock = 0, probes = 0;
  const revision = 'a'.repeat(40), previous = 'b'.repeat(40);
  assert.equal(API_READY_TIMEOUT_MS, 20 * 60 * 1000);
  const ready = await waitForApiRevision('https://api.example', revision, {
    now: () => clock, wait: async ms => { clock += ms; }, fetchImpl: async (url, options) => {
      assert.equal(url, 'https://api.example/readyz'); assert.equal(options.redirect, 'manual');
      clock += 10000; probes++;
      return { status: 200, json: async () => ({ status: 'ok', revision: clock >= 13 * 60 * 1000 ? revision : previous }) };
    },
  });
  assert.equal(ready, true); assert.ok(clock >= 13 * 60 * 1000 && clock < API_READY_TIMEOUT_MS);
  assert.ok(probes > 36);
});

test('readiness has one absolute deadline even when probes fail and never accepts wrong status/revision', async () => {
  let clock = 0, probes = 0;
  const revision = 'a'.repeat(40);
  const ready = await waitForApiRevision('https://api.example', revision, { timeoutMs: 60000,
    now: () => clock, wait: async ms => { clock += ms; }, fetchImpl: async () => {
      clock += 10000; probes++;
      if (probes % 2) throw new Error('startup unavailable');
      return { status: 503, json: async () => ({ status: 'ok', revision }) };
    },
  });
  assert.equal(ready, false); assert.equal(clock, 60000); assert.equal(probes, 3);
});

test('temporary database firewall must target one valid public runner IPv4', () => {
  assert.equal(runnerAddress('20.1.2.3\n'), '20.1.2.3');
  for (const ip of ['0.0.0.0', '10.0.0.1', '127.0.0.1', '169.254.1.1', '172.31.2.3',
    '192.168.1.1', '::1', '20.1.2.3/32', '20.1.2.3 20.2.3.4'])
    assert.throws(() => runnerAddress(ip));
});

test('API publication rejects non-runnable attestations and non-Azure image platforms', () => {
  assert.equal(validateBuiltPlatform('linux/amd64'), 'linux/amd64');
  for (const platform of ['unknown/unknown', 'linux/arm64', 'windows/amd64', '', 'linux/amd64\n'])
    assert.throws(() => validateBuiltPlatform(platform));
});

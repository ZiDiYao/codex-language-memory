import assert from 'node:assert/strict';
import test from 'node:test';
import { loadConfig } from '../src/config.js';
import { AZURE_POSTGRESQL_SCOPE, loadDatabaseConfig } from '../src/database-config.js';
import { createPool, timestamp } from '../src/database.js';

const azureEnvironment = { DATABASE_AUTH_MODE: 'azure-managed-identity',
  PGHOST: 'sayrove-prod.postgres.database.azure.com', PGDATABASE: 'sayrove_prod', PGUSER: 'sayrove-prod' };
const authEnvironment = { PUBLIC_URL: 'https://api.example.com', AUTH_ISSUER: 'https://auth.example.com',
  AUTH_AUDIENCE: 'sayrove', AUTH_JWKS_URL: 'https://auth.example.com/jwks' };

function fakePool(config, credential, options = {}) {
  let settings, event;
  const pool = createPool(config, options, { credentialFactory: () => credential,
    poolFactory: value => { settings = value; return { on: (name, handler) => { event = { name, handler }; } }; } });
  return { pool, settings, event };
}

test('database configuration preserves URL authentication and explicitly selects Azure modes', () => {
  const databaseUrl = 'postgresql+psycopg://test:password@localhost/memory';
  assert.deepEqual(loadDatabaseConfig({ DATABASE_URL: databaseUrl }),
    { authMode: 'connection-string', connectionString: databaseUrl });
  const { settings } = fakePool(databaseUrl);
  assert.equal(settings.connectionString, 'postgresql://test:password@localhost/memory');
  assert.equal(settings.types.getTypeParser(1184, 'text'), timestamp);
  assert.equal(loadConfig({ ...authEnvironment, DATABASE_URL: databaseUrl }).databaseUrl, databaseUrl);
  const config = loadConfig({ ...authEnvironment, ...azureEnvironment });
  assert.equal(config.databaseUrl, null);
  assert.equal(config.database.authMode, 'azure-managed-identity');
  assert.throws(() => loadConfig({ ...authEnvironment, ...azureEnvironment, DATABASE_AUTH_MODE: 'azure-cli' }), /only to migration/);
  assert.equal(loadDatabaseConfig({ ...azureEnvironment, DATABASE_AUTH_MODE: 'azure-cli' }).authMode, 'azure-cli');
});

test('Azure configuration fails closed on missing, conflicting or invalid connection settings', () => {
  for (const name of ['PGHOST', 'PGDATABASE', 'PGUSER']) {
    assert.throws(() => loadDatabaseConfig({ ...azureEnvironment, [name]: undefined }), new RegExp(name));
  }
  for (const invalid of [
    { DATABASE_AUTH_MODE: 'automatic' }, { DATABASE_URL: 'postgresql://secret:secret@other/db' },
    { PGPASSWORD: 'secret' }, { PGHOST: 'example.com' }, { PGHOST: 'server.postgres.database.azure.com.evil.test' },
    { PGHOST: 'https://server.postgres.database.azure.com' }, { PGDATABASE: 'db;DROP DATABASE other' },
    { PGUSER: 'user\npassword' }, { PGUSER: 'u'.repeat(64) }, { PGPORT: '0' }, { PGPORT: '65536' },
    { PGPORT: '5432x' }, { AZURE_POSTGRESQL_CLIENT_ID: 'not-an-identity' },
  ]) assert.throws(() => loadDatabaseConfig({ ...azureEnvironment, ...invalid }));
  // Generic Azure client IDs belong to deployment authentication, not database MI selection.
  assert.equal(loadDatabaseConfig({ ...azureEnvironment, AZURE_CLIENT_ID: 'deployment-client' }).clientId, undefined);
  const clientId = '11111111-2222-3333-4444-555555555555';
  assert.equal(loadDatabaseConfig({ ...azureEnvironment, AZURE_POSTGRESQL_CLIENT_ID: clientId }).clientId, clientId);
  assert.throws(() => loadDatabaseConfig({ ...azureEnvironment, DATABASE_AUTH_MODE: 'azure-cli',
    AZURE_POSTGRESQL_CLIENT_ID: clientId }), /cannot select a managed identity/);
});

test('Azure pools acquire a PostgreSQL token on each new connection with verified TLS', async () => {
  const scopes = [];
  const credential = { async getToken(scope) {
    scopes.push(scope); return { token: `renewed-token-${scopes.length}`, expiresOnTimestamp: Date.now() + 3_600_000 };
  } };
  for (const authMode of ['azure-managed-identity', 'azure-cli']) {
    const config = loadDatabaseConfig({ ...azureEnvironment, DATABASE_AUTH_MODE: authMode });
    const { settings, event } = fakePool(config, credential);
    assert.equal(settings.connectionString, undefined);
    assert.equal(settings.host, azureEnvironment.PGHOST);
    assert.equal(settings.database, azureEnvironment.PGDATABASE);
    assert.equal(settings.user, azureEnvironment.PGUSER);
    assert.equal(settings.port, 5432);
    assert.deepEqual(settings.ssl, { rejectUnauthorized: true, minVersion: 'TLSv1.2', servername: azureEnvironment.PGHOST });
    const first = await settings.password(), second = await settings.password();
    assert.notEqual(first, second, 'the pool must not store a startup token');
    assert.equal(event.name, 'error');
  }
  assert.deepEqual(scopes, Array(4).fill(AZURE_POSTGRESQL_SCOPE));
});

test('Azure pool option overrides cannot disable TLS, change the server or replace token authentication', () => {
  const config = loadDatabaseConfig(azureEnvironment);
  for (const [key, value] of Object.entries({ connectionString: 'postgresql://elsewhere/db', host: 'evil.test', port: 1,
    user: 'other', database: 'other', password: 'secret', ssl: { rejectUnauthorized: false } })) {
    assert.throws(() => fakePool(config, {}, { [key]: value }), /cannot be overridden/);
  }
  assert.throws(() => fakePool({ ...config, host: 'evil.test' }, {}), /PGHOST/);
});

test('missing, expired and failed Azure tokens expose only a fixed error code', async () => {
  const config = loadDatabaseConfig(azureEnvironment);
  for (const result of [null, {}, { token: '', expiresOnTimestamp: Date.now() + 3_600_000 },
    { token: 'secret-token', expiresOnTimestamp: Date.now() - 1 },
    { token: 'secret-token', expiresOnTimestamp: Date.now() + 30_000 }]) {
    const { settings } = fakePool(config, { getToken: async () => result });
    await assert.rejects(settings.password(), { message: 'database_identity_token_unavailable' });
  }
  const { settings } = fakePool(config, { getToken: async () => { throw new Error('secret provider response'); } });
  await assert.rejects(settings.password(), error => error.message === 'database_identity_token_unavailable' && error.cause === undefined);
  assert.throws(() => createPool(config, {}, { credentialFactory: () => { throw new Error('secret provider response'); } }),
    { message: 'database_identity_credential_unavailable' });
});

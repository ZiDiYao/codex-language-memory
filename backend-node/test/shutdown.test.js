import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createServer, get } from 'node:http';
import test from 'node:test';
import { createPool } from '../src/database.js';
import { start } from '../src/main.js';
import { migrate } from '../src/migration.js';
import { installWordImageSchema } from '../src/word-image-jobs.js';

const databaseUrl = process.env.TEST_DATABASE_URL;

test('an open event stream cannot keep the Node service alive indefinitely during shutdown', { skip: !databaseUrl, timeout: 20000 }, async t => {
  const schema = `shutdown_${randomUUID().replaceAll('-', '')}`, admin = createPool(databaseUrl);
  const scopedUrl = new URL(databaseUrl);
  scopedUrl.searchParams.set('options', `${scopedUrl.searchParams.get('options') ?? ''} -c search_path=${schema}`.trim());
  const pool = createPool(scopedUrl.href);
  let service;
  t.after(async () => {
    try { await service?.close(); }
    finally {
      try { await pool.end(); }
      finally {
        try { await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`); }
        finally { await admin.end(); }
      }
    }
  });
  await admin.query(`CREATE SCHEMA ${schema}`);
  await migrate(pool);
  await installWordImageSchema(pool);
  const reservation = createServer();
  await new Promise(resolve => reservation.listen(0, '127.0.0.1', resolve));
  const port = reservation.address().port;
  await new Promise(resolve => reservation.close(resolve));
  service = await start({
    DATABASE_URL: scopedUrl.href,
    PUBLIC_URL: `http://127.0.0.1:${port}`,
    AUTH_ISSUER: 'https://issuer.example/', AUTH_AUDIENCE: 'memory',
    AUTH_JWKS_URL: 'https://issuer.example/jwks',
    CLOUD_ALLOW_INSECURE_LOCAL: 'true', HOST: '127.0.0.1', PORT: String(port),
  });
  // Keep a real HTTP response open as a client listening for server events does.
  service.server.removeAllListeners('request');
  service.server.on('request', (_request, response) => {
    response.writeHead(200, { 'Content-Type': 'text/event-stream' });
    response.write(': connected\n\n');
  });
  const response = await new Promise((resolve, reject) => {
    const request = get(`http://127.0.0.1:${port}`, { agent: false }, resolve);
    request.on('error', reject);
  });
  response.on('error', () => {});
  response.resume();
  const started = performance.now();
  const firstClose = service.close();
  assert.equal(service.close(), firstClose);
  await firstClose;
  assert.ok(performance.now() - started < 7500, 'shutdown must have a bounded grace period');
  assert.equal(service.server.listening, false);
});

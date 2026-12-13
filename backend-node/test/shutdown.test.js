import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createServer, get } from 'node:http';
import test from 'node:test';
import { createPool } from '../src/database.js';
import { start } from '../src/main.js';
import { migrate } from '../src/migration.js';
import { Repository } from '../src/repository.js';
import { installWordImageSchema } from '../src/word-image-jobs.js';
import { wordImageSourceHash } from '../src/word-image-jobs.js';
import { WORD_IMAGE_VERIFICATION_POLICY } from '../src/word-images.js';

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

test('globally paused images leave due jobs and ready cache intact without any outbound fetch or retry worker', { skip: !databaseUrl, timeout: 20000 }, async t => {
  const schema = `paused_images_${randomUUID().replaceAll('-', '')}`, admin = createPool(databaseUrl);
  const scopedUrl = new URL(databaseUrl);
  scopedUrl.searchParams.set('options', `-c search_path=${schema}`);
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
  const repo = new Repository(pool, { issuer: 'https://paused.example/', subject: 'fixture' });
  const saved = await repo.save(randomUUID(), ['apple', 'pear'].map(title => ({ kind: 'word', language: 'en', title,
    sense_key: 'fruit', meaning: 'An edible fruit.', explanation: 'A literal fruit.',
    examples: [{ text: `Eat an ${title}.` }, { text: `Buy an ${title}.` }] })));
  const points = await Promise.all(saved.results.map(async ({ id }) => (await repo.get_point(id)).record));
  const image = { status: 'ready', verification_policy: WORD_IMAGE_VERIFICATION_POLICY, data_url: 'data:image/png;base64,iVBORw0KGgo=' };
  for (const [index, point] of points.entries()) {
    await pool.query(`INSERT INTO lm_word_images(tenant_id,point_id,source_hash,policy_version,state,image,attempts,next_attempt_at)
      VALUES($1,$2,$3,$4,$5,$6::jsonb,3,CURRENT_TIMESTAMP-INTERVAL '1 day')`,
    [repo.tenantId,point.id,wordImageSourceHash(point),WORD_IMAGE_VERIFICATION_POLICY,index ? 'ready' : 'unavailable',index ? JSON.stringify(image) : null]);
  }
  const before = (await pool.query('SELECT * FROM lm_word_images ORDER BY point_id')).rows;
  const outbound = t.mock.method(globalThis, 'fetch', async () => { throw new Error('paused images must not make network requests'); });
  const logs = [];
  t.mock.method(console, 'info', message => logs.push(message));
  const reservation = createServer();
  await new Promise(resolve => reservation.listen(0, '127.0.0.1', resolve));
  const port = reservation.address().port;
  await new Promise(resolve => reservation.close(resolve));
  service = await start({ DATABASE_URL: scopedUrl.href, PUBLIC_URL: `http://127.0.0.1:${port}`,
    AUTH_ISSUER: 'https://issuer.example/', AUTH_AUDIENCE: 'memory', AUTH_JWKS_URL: 'https://issuer.example/jwks',
    CLOUD_ALLOW_INSECURE_LOCAL: 'true', HOST: '127.0.0.1', PORT: String(port) });
  // Enabled workers claim already-due work immediately on startup.
  await new Promise(resolve => setTimeout(resolve, 250));
  assert.equal(outbound.mock.callCount(), 0);
  assert.ok(logs.includes('word_images_paused'));
  assert.equal(logs.includes('word_image_retry_started'), false);
  assert.deepEqual((await pool.query('SELECT * FROM lm_word_images ORDER BY point_id')).rows, before);
});

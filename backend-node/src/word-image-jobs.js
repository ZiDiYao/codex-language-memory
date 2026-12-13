/** Durable image cache and bounded, leased background retries; never learner evidence. */
import { createHash, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { createPool, checkSchema } from './database.js';
import { tenantIdentity } from './repository.js';

export const WORD_IMAGE_SCHEMA_VERSION = 'word-images.v1';
export const WORD_IMAGE_SCHEMA_SQL = `
CREATE TABLE lm_word_images (
  tenant_id VARCHAR(64) NOT NULL, point_id INTEGER NOT NULL,
  source_hash VARCHAR(64) NOT NULL,
  state VARCHAR(16) NOT NULL DEFAULT 'pending' CHECK(state IN ('pending','processing','ready','not_needed','unavailable')),
  image JSONB, attempts INTEGER NOT NULL DEFAULT 0 CHECK(attempts>=0),
  next_attempt_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
  lease_token UUID, lease_until TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY(tenant_id,point_id),
  FOREIGN KEY(tenant_id,point_id) REFERENCES lm_points(tenant_id,id) ON DELETE CASCADE,
  CHECK((state='ready' AND image IS NOT NULL AND image->>'status'='ready') OR (state<>'ready' AND image IS NULL)),
  CHECK(image IS NULL OR octet_length(image::text)<=1572864),
  CHECK((state='processing' AND lease_token IS NOT NULL AND lease_until IS NOT NULL)
    OR (state<>'processing' AND lease_token IS NULL AND lease_until IS NULL))
);
CREATE INDEX ix_lm_word_image_retry ON lm_word_images(next_attempt_at,tenant_id,point_id)
  WHERE state IN ('pending','unavailable','processing');
CREATE INDEX ix_lm_word_image_ready ON lm_word_images(updated_at DESC) WHERE state='ready';
CREATE FUNCTION lm_word_image_clear_point() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF ROW(OLD.kind,OLD.language,OLD.title,OLD.sense_key,OLD.meaning)
    IS DISTINCT FROM ROW(NEW.kind,NEW.language,NEW.title,NEW.sense_key,NEW.meaning) THEN
    DELETE FROM lm_word_images WHERE tenant_id=OLD.tenant_id AND point_id=OLD.id;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER lm_word_image_point_changed AFTER UPDATE OF kind,language,title,sense_key,meaning ON lm_points
  FOR EACH ROW EXECUTE FUNCTION lm_word_image_clear_point();
CREATE FUNCTION lm_word_image_clear_disabled() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.settings->>'word_images_enabled'='false' THEN
    DELETE FROM lm_word_images WHERE tenant_id=NEW.id;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER lm_word_image_setting_changed AFTER UPDATE OF settings ON lm_tenants
  FOR EACH ROW EXECUTE FUNCTION lm_word_image_clear_disabled();
CREATE TABLE lm_word_image_migrations(schema_version VARCHAR(32) PRIMARY KEY);
INSERT INTO lm_word_image_migrations(schema_version) VALUES ('word-images.v1');
`;

export async function checkWordImageSchema(pool) {
  const tables = (await pool.query(`SELECT to_regclass('lm_word_images') AS images,
    to_regclass('lm_word_image_migrations') AS marker`)).rows[0];
  if (!tables?.images || !tables.marker) return false;
  const versions = (await pool.query('SELECT schema_version FROM lm_word_image_migrations')).rows;
  if (versions.length !== 1 || versions[0].schema_version !== WORD_IMAGE_SCHEMA_VERSION) return false;
  const columns = (await pool.query(`SELECT COUNT(*)=11 AS valid FROM information_schema.columns
    WHERE table_schema=current_schema() AND table_name='lm_word_images'
      AND column_name IN ('tenant_id','point_id','source_hash','state','image','attempts','next_attempt_at','lease_token','lease_until','created_at','updated_at')`)).rows[0];
  const triggers = (await pool.query(`SELECT COUNT(*)=2 AS valid FROM pg_trigger
    WHERE NOT tgisinternal AND tgname IN ('lm_word_image_point_changed','lm_word_image_setting_changed')
      AND tgrelid IN ('lm_points'::regclass,'lm_tenants'::regclass)`)).rows[0];
  return columns?.valid === true && triggers?.valid === true;
}

/** Explicit deployment migration, deliberately separate from experimental/base revisions. */
export async function installWordImageSchema(pool) {
  if (!await checkSchema(pool)) throw new Error('word_image_base_schema_required');
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query("SELECT pg_advisory_xact_lock(hashtextextended('sayrove-word-images-schema',0))");
    const tables = (await client.query(`SELECT to_regclass('lm_word_images') AS images,
      to_regclass('lm_word_image_migrations') AS marker`)).rows[0];
    let migrated = false;
    if (!tables.images && !tables.marker) {
      await client.query(WORD_IMAGE_SCHEMA_SQL); migrated = true;
    }
    if (!await checkWordImageSchema(client)) throw new Error('word_image_schema_incomplete');
    await client.query('COMMIT');
    return { status: migrated ? 'migrated' : 'current', schema_version: WORD_IMAGE_SCHEMA_VERSION };
  } catch (error) { await client.query('ROLLBACK').catch(() => {}); throw error; }
  finally { client.release(); }
}

export function wordImageSourceHash(point) {
  return createHash('sha256').update(JSON.stringify(['kind','language','title','sense_key','meaning']
    .map(key => point?.[key] ?? null))).digest('hex');
}
const RETRIES = [60000,300000,1800000,7200000,43200000,86400000];
export function wordImageRetryDelay(attempts) {
  if (!Number.isSafeInteger(attempts) || attempts < 1) throw new Error('invalid_image_attempts');
  return RETRIES[Math.min(attempts - 1, RETRIES.length - 1)];
}
const UNAVAILABLE = Object.freeze({ status: 'unavailable' });
const NOT_NEEDED = Object.freeze({ status: 'not_needed' });
const DISABLED = Object.freeze({ status: 'disabled' });
const iso = value => new Date(value).toISOString();
const eligible = point => point && ['word','expression'].includes(point.kind);
const dueSql = `(j.state IN ('pending','unavailable') AND j.next_attempt_at<=CURRENT_TIMESTAMP)
  OR (j.state='processing' AND j.lease_until<CURRENT_TIMESTAMP)`;

async function transaction(pool, operation) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN'); const value = await operation(client); await client.query('COMMIT'); return value;
  } catch (error) { await client.query('ROLLBACK').catch(() => {}); throw error; }
  finally { client.release(); }
}

/** Keep encoded image payloads bounded; failed jobs retain their retry schedule. */
export async function pruneWordImageCache(pool, { maxReadyEntries = 512, maxReadyBytes = 64 * 1024 * 1024 } = {}) {
  if (![maxReadyEntries,maxReadyBytes].every(value => Number.isSafeInteger(value) && value > 0)) throw new Error('invalid_image_cache_limits');
  return transaction(pool, async client => {
    // Runs after completion commits: never acquire a global cache lock while a
    // tenant/job lock is held, which would invert lock order across replicas.
    await client.query("SELECT pg_advisory_xact_lock(hashtextextended('sayrove-word-images-cache',0))");
    const deleted = await client.query(`WITH ranked AS (
      SELECT tenant_id,point_id,ROW_NUMBER() OVER(ORDER BY updated_at DESC,tenant_id,point_id) AS ordinal,
        SUM(octet_length(image::text)) OVER(ORDER BY updated_at DESC,tenant_id,point_id ROWS UNBOUNDED PRECEDING) AS bytes
      FROM lm_word_images WHERE state='ready'
    ) DELETE FROM lm_word_images j USING ranked r WHERE j.tenant_id=r.tenant_id AND j.point_id=r.point_id
      AND j.state='ready' AND (r.ordinal>$1 OR r.bytes>$2)`, [maxReadyEntries,maxReadyBytes]);
    return deleted.rowCount;
  });
}

async function claim(pool, { tenantId, pointId, leaseMs = 60000 } = {}) {
  return transaction(pool, async client => {
    const tenant = tenantId
      ? (await client.query('SELECT id,settings FROM lm_tenants WHERE id=$1 FOR UPDATE', [tenantId])).rows[0]
      : (await client.query(`SELECT t.id,t.settings FROM lm_tenants t WHERE EXISTS (
          SELECT 1 FROM lm_word_images j WHERE j.tenant_id=t.id AND (${dueSql}))
        ORDER BY t.id FOR UPDATE OF t SKIP LOCKED LIMIT 1`)).rows[0];
    if (!tenant) return null;
    if (tenant.settings?.word_images_enabled === false) {
      await client.query('DELETE FROM lm_word_images WHERE tenant_id=$1', [tenant.id]);
      return { skipped: true };
    }
    const job = (await client.query(`SELECT j.* FROM lm_word_images j WHERE j.tenant_id=$1
      ${pointId ? 'AND j.point_id=$2' : ''} AND (${dueSql})
      ORDER BY j.next_attempt_at,j.point_id FOR UPDATE OF j SKIP LOCKED LIMIT 1`, pointId ? [tenant.id, pointId] : [tenant.id])).rows[0];
    if (!job) return null;
    const point = (await client.query('SELECT * FROM lm_points WHERE tenant_id=$1 AND id=$2', [tenant.id, job.point_id])).rows[0];
    if (!eligible(point) || wordImageSourceHash(point) !== job.source_hash) {
      await client.query('DELETE FROM lm_word_images WHERE tenant_id=$1 AND point_id=$2', [tenant.id, job.point_id]);
      return { skipped: true };
    }
    const token = randomUUID();
    await client.query(`UPDATE lm_word_images SET state='processing',image=NULL,attempts=attempts+1,
      lease_token=$3,lease_until=CURRENT_TIMESTAMP+($4*INTERVAL '1 millisecond'),updated_at=CURRENT_TIMESTAMP
      WHERE tenant_id=$1 AND point_id=$2`, [tenant.id, job.point_id, token, leaseMs]);
    return { tenantId: tenant.id, point, sourceHash: job.source_hash, token, attempts: job.attempts + 1 };
  });
}

function acceptedImage(result) {
  if (result?.status === 'not_needed') return NOT_NEEDED;
  if (result?.status !== 'ready' || typeof result.data_url !== 'string'
      || !/^data:image\/(?:jpeg|png|webp);base64,[A-Za-z0-9+/]+=*$/u.test(result.data_url)) return UNAVAILABLE;
  try { if (Buffer.byteLength(JSON.stringify(result)) > 1572864) return UNAVAILABLE; }
  catch { return UNAVAILABLE; }
  return result;
}

async function finish(pool, job, result) {
  return transaction(pool, async client => {
    const tenant = (await client.query('SELECT id,settings FROM lm_tenants WHERE id=$1 FOR UPDATE', [job.tenantId])).rows[0];
    if (!tenant) return UNAVAILABLE;
    if (tenant.settings?.word_images_enabled === false) {
      await client.query('DELETE FROM lm_word_images WHERE tenant_id=$1', [job.tenantId]); return DISABLED;
    }
    const current = (await client.query(`SELECT * FROM lm_word_images
      WHERE tenant_id=$1 AND point_id=$2 AND state='processing' AND lease_token=$3 FOR UPDATE`,
    [job.tenantId, job.point.id, job.token])).rows[0];
    if (!current) return UNAVAILABLE;
    const point = (await client.query('SELECT * FROM lm_points WHERE tenant_id=$1 AND id=$2', [job.tenantId, job.point.id])).rows[0];
    if (!eligible(point) || wordImageSourceHash(point) !== job.sourceHash || current.source_hash !== job.sourceHash) {
      await client.query('DELETE FROM lm_word_images WHERE tenant_id=$1 AND point_id=$2', [job.tenantId, job.point.id]); return UNAVAILABLE;
    }
    const image = acceptedImage(result);
    const delay = image.status === 'unavailable' ? wordImageRetryDelay(job.attempts) : 0;
    const updated = await client.query(`UPDATE lm_word_images SET state=$4,image=$5::jsonb,lease_token=NULL,lease_until=NULL,
      next_attempt_at=CURRENT_TIMESTAMP+($6*INTERVAL '1 millisecond'),updated_at=CURRENT_TIMESTAMP
      WHERE tenant_id=$1 AND point_id=$2 AND lease_token=$3 RETURNING next_attempt_at`,
    [job.tenantId, job.point.id, job.token, image.status, image.status === 'ready' ? JSON.stringify(image) : null, delay]);
    return image.status === 'unavailable' ? { status: 'unavailable', retry_after: iso(updated.rows[0].next_attempt_at) } : image;
  });
}

async function processJob(pool, service, options = {}) {
  const job = await claim(pool, options);
  if (!job) return { processed: false, image: UNAVAILABLE };
  if (job.skipped) return { processed: true, image: UNAVAILABLE };
  let image;
  try { image = await service.lookup(job.point, { signal: options.signal }); }
  catch { image = UNAVAILABLE; }
  const result = await finish(pool, job, image);
  if (result.status === 'ready') await pruneWordImageCache(pool, options);
  return { processed: true, image: result };
}

export async function runWordImageRetryOnce(pool, service, options = {}) {
  return (await processJob(pool, service, options)).processed;
}

/** Foreground reads and worker retries share the same durable, tenant-owned result. */
export function createPersistentWordImageService({ pool, service, logger = console, pollMs = 15000, leaseMs = 60000,
  maxReadyEntries = 512, maxReadyBytes = 64 * 1024 * 1024 } = {}) {
  if (!pool?.connect || !service?.lookup || !Number.isInteger(pollMs) || pollMs < 1 || !Number.isInteger(leaseMs) || leaseMs < 1000)
    throw new Error('invalid_persistent_image_configuration');
  if (![maxReadyEntries,maxReadyBytes].every(value => Number.isSafeInteger(value) && value > 0)) throw new Error('invalid_image_cache_limits');
  const cacheLimits = { maxReadyEntries,maxReadyBytes };
  const pending = new Map(), controller = new AbortController(); let loop, closed = false, timer, wake;
  async function seed(principal, supplied) {
    const tenantId = tenantIdentity(principal);
    if (!Number.isSafeInteger(supplied?.id) || supplied.id < 1) return { image: UNAVAILABLE };
    return transaction(pool, async client => {
      const tenant = (await client.query('SELECT id,settings FROM lm_tenants WHERE id=$1 FOR UPDATE', [tenantId])).rows[0];
      if (!tenant) return { image: UNAVAILABLE };
      if (tenant.settings?.word_images_enabled === false) {
        await client.query('DELETE FROM lm_word_images WHERE tenant_id=$1', [tenantId]); return { image: DISABLED };
      }
      const point = (await client.query('SELECT * FROM lm_points WHERE tenant_id=$1 AND id=$2', [tenantId, supplied.id])).rows[0];
      if (!point) return { image: UNAVAILABLE };
      if (!eligible(point)) return { image: NOT_NEEDED };
      const sourceHash = wordImageSourceHash(point);
      if (wordImageSourceHash(supplied) !== sourceHash) return { image: UNAVAILABLE };
      await client.query(`INSERT INTO lm_word_images(tenant_id,point_id,source_hash) VALUES($1,$2,$3)
        ON CONFLICT(tenant_id,point_id) DO UPDATE SET source_hash=EXCLUDED.source_hash,state='pending',image=NULL,
          attempts=0,next_attempt_at=CURRENT_TIMESTAMP,lease_token=NULL,lease_until=NULL,updated_at=CURRENT_TIMESTAMP
        WHERE lm_word_images.source_hash<>EXCLUDED.source_hash`, [tenantId, point.id, sourceHash]);
      const job = (await client.query('SELECT state,image,next_attempt_at,lease_until FROM lm_word_images WHERE tenant_id=$1 AND point_id=$2', [tenantId, point.id])).rows[0];
      if (job.state === 'ready') return { image: acceptedImage(job.image) };
      if (job.state === 'not_needed') return { image: NOT_NEEDED };
      return { tenantId, pointId: point.id, sourceHash,
        retryAfter: iso(job.state === 'processing' ? job.lease_until : job.next_attempt_at) };
    });
  }
  async function lookup(principal, point, { signal } = {}) {
    if (closed || signal?.aborted) return UNAVAILABLE;
    const seeded = await seed(principal, point);
    if (seeded.image) return seeded.image;
    const key = `${seeded.tenantId}:${seeded.pointId}:${seeded.sourceHash}`;
    if (!pending.has(key)) {
      const work = processJob(pool, service, { tenantId: seeded.tenantId, pointId: seeded.pointId, leaseMs,
        signal: controller.signal, ...cacheLimits })
        .then(result => result.processed ? result.image : { status: 'unavailable', retry_after: seeded.retryAfter })
        .finally(() => { pending.delete(key); });
      pending.set(key, work);
    }
    if (!signal) return pending.get(key);
    return new Promise((resolveCaller, rejectCaller) => {
      const abort = () => resolveCaller(UNAVAILABLE);
      signal.addEventListener('abort', abort, { once: true });
      if (signal.aborted) abort();
      pending.get(key).then(image => { signal.removeEventListener('abort', abort); resolveCaller(signal.aborted ? UNAVAILABLE : image); }, error => {
        signal.removeEventListener('abort', abort); rejectCaller(error);
      });
    });
  }
  function start() {
    if (loop || closed) return;
    loop = (async () => {
      try { await pruneWordImageCache(pool, cacheLimits); }
      catch { logger.error?.('word_image_cache_cleanup_failed'); }
      while (!closed) {
        try { if (await runWordImageRetryOnce(pool, service, { leaseMs, signal: controller.signal, ...cacheLimits })) continue; }
        catch { logger.error?.('word_image_retry_failed'); }
        if (!closed) await new Promise(resolve => { wake = resolve; timer = setTimeout(resolve, pollMs); timer.unref(); });
      }
    })();
  }
  async function close() {
    closed = true; controller.abort(); clearTimeout(timer); wake?.();
    await loop; await Promise.allSettled([...pending.values()]);
  }
  return Object.freeze({ lookup, start, close });
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  let pool;
  try {
    if (process.argv[2] !== 'migrate') throw new Error('invalid_word_image_command');
    pool = createPool(process.env.DATABASE_URL);
    const result = await installWordImageSchema(pool);
    console.log(`Word image schema ${result.status}: ${result.schema_version}`);
  } catch { console.error('word_image_migration_failed'); process.exitCode = 1; }
  finally { await pool?.end(); }
}

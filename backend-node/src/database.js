import pg from 'pg';
import { AzureCliCredential, ManagedIdentityCredential } from '@azure/identity';
import { AZURE_POSTGRESQL_SCOPE, loadDatabaseConfig } from './database-config.js';

export const SCHEMA_REVISION = '0003_point_views';
export const SUPPORTED_BASE_REVISIONS = Object.freeze(['0001_remote_storage', '0002_point_favorite', SCHEMA_REVISION]);
export const NODE_SCHEMA_REVISION = '0012_quiz_context';

// Keep PostgreSQL microseconds in cursors. The driver's default Date parser
// truncates them, which can skip points encountered in the same millisecond.
export function timestamp(value) {
  if (value == null) return null;
  if (value instanceof Date) return value.toISOString().replace(/\.(\d{3})Z$/, (_, ms) => `.${ms}000+00:00`);
  const text = String(value);
  const date = new Date(text);
  if (!Number.isFinite(date.getTime())) throw new TypeError('Invalid timestamp');
  const fraction = (text.match(/\.(\d+)/)?.[1] ?? '').padEnd(6, '0').slice(0, 6);
  return `${date.toISOString().slice(0, 19)}.${fraction}+00:00`;
}

function databaseConfig(input) {
  if (typeof input === 'string') return loadDatabaseConfig({ DATABASE_URL: input });
  if (!input || typeof input !== 'object') throw new TypeError('Database configuration is required');
  // Revalidate objects as well as environment input before creating any credential.
  return loadDatabaseConfig({ DATABASE_AUTH_MODE: input.authMode, DATABASE_URL: input.connectionString,
    PGHOST: input.host, PGDATABASE: input.database, PGUSER: input.user,
    PGPORT: input.port === undefined ? undefined : String(input.port),
    AZURE_POSTGRESQL_CLIENT_ID: input.clientId });
}

function createCredential(config) {
  if (config.authMode === 'azure-cli') return new AzureCliCredential({ processTimeoutInMs: 10_000 });
  // Do not use DefaultAzureCredential: runtime must never silently fall back to a
  // deployment service principal, local CLI login, or password credential.
  return new ManagedIdentityCredential(config.clientId ? { clientId: config.clientId } : {});
}

export function createPool(input, options = {}, { credentialFactory = createCredential,
  poolFactory = (settings) => new pg.Pool(settings) } = {}) {
  const config = databaseConfig(input);
  let authentication;
  if (config.authMode === 'connection-string') {
    authentication = { connectionString: config.connectionString.replace(/^postgresql\+psycopg:\/\//u, 'postgresql://') };
  } else {
    for (const key of ['connectionString', 'host', 'port', 'database', 'user', 'password', 'ssl']) {
      if (Object.hasOwn(options, key)) throw new Error('Azure database connection settings cannot be overridden');
    }
    let credential;
    try { credential = credentialFactory(config); }
    catch { throw new Error('database_identity_credential_unavailable'); }
    authentication = { host: config.host, port: config.port, database: config.database, user: config.user,
      ssl: { rejectUnauthorized: true, minVersion: 'TLSv1.2', servername: config.host },
      // pg calls this for every new physical connection, so reconnects never
      // reuse a token captured when the process started. The SDK refreshes it.
      password: async () => {
        try {
          const token = await credential.getToken(AZURE_POSTGRESQL_SCOPE);
          if (typeof token?.token !== 'string' || !token.token || !Number.isFinite(token.expiresOnTimestamp)
              || token.expiresOnTimestamp <= Date.now() + 60_000) throw new Error();
          return token.token;
        } catch { throw new Error('database_identity_token_unavailable'); }
      } };
  }
  const types = {
    getTypeParser(oid, format) {
      if (format !== 'binary' && [1184, 1114].includes(oid)) return timestamp;
      return pg.types.getTypeParser(oid, format);
    },
  };
  const pool = poolFactory({ ...authentication, max: 10, connectionTimeoutMillis: 10_000,
    idleTimeoutMillis: 30_000, types, ...options });
  pool.on('error', (error) => {
    // Never log database messages, SQL bind values, connection strings or notes.
    console.error('database_pool_error', { code: /^[A-Z0-9_]{1,30}$/.test(error.code ?? '') ? error.code : 'unknown' });
  });
  return pool;
}

export async function checkSchema(pool) {
  const result = await pool.query('SELECT version_num FROM alembic_version');
  if (result.rows.length !== 1 || result.rows[0].version_num !== SCHEMA_REVISION) return false;
  const extensions = await pool.query('SELECT revision FROM lm_node_migrations');
  return extensions.rows.length === 1 && extensions.rows[0].revision === NODE_SCHEMA_REVISION
    && (await pool.query("SELECT to_regclass('lm_desktop_imports') AS name")).rows[0].name != null
    && (await pool.query("SELECT to_regclass('lm_enrichment_jobs') AS name")).rows[0].name != null
    && (await pool.query("SELECT to_regclass('lm_activity_events') AS name")).rows[0].name != null
    && (await pool.query("SELECT to_regclass('lm_point_views') AS name")).rows[0].name != null
    && (await pool.query("SELECT to_regclass('lm_quiz_materials') AS name")).rows[0].name != null
    && (await pool.query("SELECT to_regclass('lm_quiz_sessions') AS name")).rows[0].name != null
    && (await pool.query("SELECT to_regclass('lm_quiz_questions') AS name")).rows[0].name != null
    && (await pool.query("SELECT to_regclass('lm_quiz_attempts') AS name")).rows[0].name != null
    && (await pool.query("SELECT to_regclass('lm_quiz_review_items') AS name")).rows[0].name != null
    && (await pool.query("SELECT to_regclass('lm_feedback_contacts') AS name")).rows[0].name != null
    && (await pool.query(`SELECT COUNT(*)=4 AS present FROM information_schema.columns
      WHERE table_schema=current_schema()
        AND ((table_name='lm_quiz_materials' AND column_name='context_version' AND data_type='integer' AND is_nullable='NO')
          OR (table_name='lm_quiz_materials' AND column_name='context' AND data_type='text')
          OR (table_name IN ('lm_quiz_materials','lm_quiz_questions') AND column_name='context_source' AND data_type='jsonb'))`)).rows[0].present
    && (await pool.query(`SELECT COUNT(*)=2 AS present FROM information_schema.columns
      WHERE table_schema=current_schema() AND table_name='lm_feedback_contacts'
        AND ((column_name='key' AND data_type='character varying' AND character_maximum_length=32 AND is_nullable='NO')
          OR (column_name='email' AND data_type='character varying' AND character_maximum_length=254 AND is_nullable='YES'))`)).rows[0].present
    && (await pool.query(`SELECT EXISTS (SELECT 1 FROM information_schema.columns
      WHERE table_schema=current_schema() AND table_name='lm_quiz_questions' AND column_name='answer_kind'
      AND data_type='character varying') AS present`)).rows[0].present
    && (await pool.query(`SELECT EXISTS (SELECT 1 FROM information_schema.columns
      WHERE table_schema=current_schema() AND table_name='lm_quiz_sessions' AND column_name='completed_at'
      AND data_type='timestamp with time zone') AS present`)).rows[0].present
    && (await pool.query(`SELECT EXISTS (SELECT 1 FROM information_schema.columns
      WHERE table_schema=current_schema() AND table_name='lm_points' AND column_name='favorite'
      AND data_type='boolean' AND is_nullable='NO' AND column_default='false') AS present`)).rows[0].present;
}

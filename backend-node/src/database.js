import pg from 'pg';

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

export function createPool(url, options = {}) {
  if (typeof url !== 'string') throw new TypeError('DATABASE_URL is required');
  const connectionString = url.replace(/^postgresql\+psycopg:\/\//, 'postgresql://');
  const parsed = new URL(connectionString);
  if (!['postgres:', 'postgresql:'].includes(parsed.protocol)) throw new TypeError('PostgreSQL is required');
  const types = {
    getTypeParser(oid, format) {
      if (format !== 'binary' && [1184, 1114].includes(oid)) return timestamp;
      return pg.types.getTypeParser(oid, format);
    },
  };
  const pool = new pg.Pool({ connectionString, max: 10, connectionTimeoutMillis: 10_000,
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

import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { createPool, checkSchema, SUPPORTED_BASE_REVISIONS, NODE_SCHEMA_REVISION } from './database.js';
import { loadDatabaseConfig } from './database-config.js';

const tables = ['lm_tenants', 'lm_points', 'lm_scenes', 'lm_point_scenes', 'lm_save_requests',
  'lm_encounters', 'lm_memory_states', 'lm_review_events', 'lm_review_requests'];

export async function migrate(pool, { baseOnly = false } = {}) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    // Transaction-scoped lock shared by all Node migrators for this database.
    await client.query("SELECT pg_advisory_xact_lock(hashtextextended('language-memory-schema', 0))");
    const versionTable = await client.query("SELECT to_regclass('alembic_version') AS name");
    let migrated = false;
    if (versionTable.rows[0].name != null) {
      const versions = await client.query('SELECT version_num FROM alembic_version');
      if (versions.rows.length !== 1 || !SUPPORTED_BASE_REVISIONS.includes(versions.rows[0].version_num)) {
        throw new Error('Unsupported database migration revision');
      }
      for (const table of tables) {
        if ((await client.query('SELECT to_regclass($1) AS name', [table])).rows[0].name == null) {
          throw new Error('Database schema is incomplete');
        }
      }
    } else {
      // Refuse to stamp or modify an unversioned, partially populated database.
      for (const table of [...tables, 'lm_node_migrations', 'lm_desktop_imports', 'lm_enrichment_jobs', 'lm_activity_events', 'lm_point_views', 'lm_quiz_materials', 'lm_quiz_sessions', 'lm_quiz_questions', 'lm_quiz_attempts', 'lm_quiz_review_items', 'lm_feedback_contacts']) {
        if ((await client.query('SELECT to_regclass($1) AS name', [table])).rows[0].name != null) {
          throw new Error('Unversioned database contains language memory tables');
        }
      }
      const sql = await readFile(new URL('../migrations/0001_remote_storage.sql', import.meta.url), 'utf8');
      await client.query(sql);
      migrated = true;
    }
    if (!baseOnly) {
      const marker = (await client.query("SELECT to_regclass('lm_node_migrations') AS name")).rows[0].name;
      if (marker == null) {
        if ((await client.query("SELECT to_regclass('lm_desktop_imports') AS name")).rows[0].name != null)
          throw new Error('Unversioned Node extension tables');
        await client.query(await readFile(new URL('../migrations/0002_desktop_imports.sql', import.meta.url), 'utf8'));
        migrated = true;
      } else {
        const revisions = (await client.query('SELECT revision FROM lm_node_migrations')).rows;
        if (revisions.length !== 1 || !['0002_desktop_imports', '0003_lightweight_capture', '0004_activity_events', '0005_point_favorite', '0006_point_views', '0007_quiz', '0008_quiz_attempts', '0009_quiz_lifecycle', '0010_quiz_review', '0011_feedback_contact', NODE_SCHEMA_REVISION].includes(revisions[0].revision)
            || (await client.query("SELECT to_regclass('lm_desktop_imports') AS name")).rows[0].name == null)
          throw new Error('Unsupported Node extension revision');
      }
      const head = (await client.query('SELECT revision FROM lm_node_migrations')).rows[0]?.revision;
      if (head === '0002_desktop_imports') {
        if ((await client.query("SELECT to_regclass('lm_enrichment_jobs') AS name")).rows[0].name != null)
          throw new Error('Unversioned enrichment table');
        await client.query(await readFile(new URL('../migrations/0003_lightweight_capture.sql', import.meta.url), 'utf8'));
        migrated = true;
      } else if ((await client.query("SELECT to_regclass('lm_enrichment_jobs') AS name")).rows[0].name == null) {
        throw new Error('Missing enrichment table');
      }
      const activityHead = (await client.query('SELECT revision FROM lm_node_migrations')).rows[0]?.revision;
      if (activityHead === '0003_lightweight_capture') {
        if ((await client.query("SELECT to_regclass('lm_activity_events') AS name")).rows[0].name != null)
          throw new Error('Unversioned activity table');
        await client.query(await readFile(new URL('../migrations/0004_activity_events.sql', import.meta.url), 'utf8'));
        migrated = true;
      } else if ((await client.query("SELECT to_regclass('lm_activity_events') AS name")).rows[0].name == null) {
        throw new Error('Missing activity table');
      }
      const favoriteHead = (await client.query('SELECT revision FROM lm_node_migrations')).rows[0]?.revision;
      if (favoriteHead === '0004_activity_events') {
        await client.query(await readFile(new URL('../migrations/0005_point_favorite.sql', import.meta.url), 'utf8'));
        migrated = true;
      }
      const viewsHead = (await client.query('SELECT revision FROM lm_node_migrations')).rows[0]?.revision;
      if (viewsHead === '0005_point_favorite') {
        await client.query(await readFile(new URL('../migrations/0006_point_views.sql', import.meta.url), 'utf8'));
        migrated = true;
      }
      const quizHead = (await client.query('SELECT revision FROM lm_node_migrations')).rows[0]?.revision;
      if (quizHead === '0006_point_views') {
        for (const table of ['lm_quiz_materials', 'lm_quiz_sessions', 'lm_quiz_questions'])
          if ((await client.query('SELECT to_regclass($1) AS name', [table])).rows[0].name != null)
            throw new Error('Unversioned quiz tables');
        await client.query(await readFile(new URL('../migrations/0007_quiz.sql', import.meta.url), 'utf8'));
        migrated = true;
      }
      const attemptsHead = (await client.query('SELECT revision FROM lm_node_migrations')).rows[0]?.revision;
      if (attemptsHead === '0007_quiz') {
        if ((await client.query("SELECT to_regclass('lm_quiz_attempts') AS name")).rows[0].name != null)
          throw new Error('Unversioned quiz attempts table');
        await client.query(await readFile(new URL('../migrations/0008_quiz_attempts.sql', import.meta.url), 'utf8'));
        migrated = true;
      }
      const lifecycleHead = (await client.query('SELECT revision FROM lm_node_migrations')).rows[0]?.revision;
      if (lifecycleHead === '0008_quiz_attempts') {
        const orphan = (await client.query(`SELECT EXISTS (SELECT 1 FROM information_schema.columns
          WHERE table_schema=current_schema() AND table_name='lm_quiz_sessions' AND column_name='completed_at') AS present`)).rows[0].present;
        if (orphan) throw new Error('Unversioned quiz lifecycle columns');
        await client.query(await readFile(new URL('../migrations/0009_quiz_lifecycle.sql', import.meta.url), 'utf8'));
        migrated = true;
      }
      const reviewHead = (await client.query('SELECT revision FROM lm_node_migrations')).rows[0]?.revision;
      if (reviewHead === '0009_quiz_lifecycle') {
        if ((await client.query("SELECT to_regclass('lm_quiz_review_items') AS name")).rows[0].name != null)
          throw new Error('Unversioned quiz review table');
        await client.query(await readFile(new URL('../migrations/0010_quiz_review.sql', import.meta.url), 'utf8'));
        migrated = true;
      }
      const feedbackHead = (await client.query('SELECT revision FROM lm_node_migrations')).rows[0]?.revision;
      if (feedbackHead === '0010_quiz_review') {
        if ((await client.query("SELECT to_regclass('lm_feedback_contacts') AS name")).rows[0].name != null)
          throw new Error('Unversioned feedback contact table');
        await client.query(await readFile(new URL('../migrations/0011_feedback_contact.sql', import.meta.url), 'utf8'));
        migrated = true;
      }
      const contextHead = (await client.query('SELECT revision FROM lm_node_migrations')).rows[0]?.revision;
      if (contextHead === '0011_feedback_contact') {
        const orphan = (await client.query(`SELECT EXISTS (SELECT 1 FROM information_schema.columns
          WHERE table_schema=current_schema() AND table_name IN ('lm_quiz_materials','lm_quiz_questions')
            AND column_name IN ('context_version','context_source','context')) AS present`)).rows[0].present;
        if (orphan) throw new Error('Unversioned quiz context columns');
        await client.query(await readFile(new URL('../migrations/0012_quiz_context.sql', import.meta.url), 'utf8'));
        migrated = true;
      }
      if (!await checkSchema(client)) throw new Error('Database schema is incomplete');
    }
    const revision = (await client.query('SELECT version_num FROM alembic_version')).rows[0].version_num;
    await client.query('COMMIT');
    return { status: migrated ? 'migrated' : 'current', revision,
      ...(baseOnly ? {} : { node_revision: NODE_SCHEMA_REVISION }) };
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  let pool;
  try {
    pool = createPool(loadDatabaseConfig());
    const result = await migrate(pool);
    console.log(`Database ${result.status}: ${result.revision}`);
  } catch {
    console.error('Database migration failed. Check connectivity and the current schema revision.');
    process.exitCode = 1;
  } finally {
    await pool?.end();
  }
}

/** Sequential production migrations, without installing experimental schemas. */
import { createPool } from './database.js';
import { migrate } from './migration.js';
import { installWordImageSchema } from './word-image-jobs.js';

let pool;
try {
  pool = createPool(process.env.DATABASE_URL);
  const base = await migrate(pool);
  const images = await installWordImageSchema(pool);
  console.log(`Database ${base.status}; word image schema ${images.status}: ${images.schema_version}`);
} catch {
  console.error('deployment_migration_failed');
  process.exitCode = 1;
} finally {
  await pool?.end();
}

/** Sequential production migrations, without installing experimental schemas. */
import { createPool } from './database.js';
import { loadDatabaseConfig } from './database-config.js';
import { loadWordImagesEnabled } from './config.js';
import { migrate } from './migration.js';
import { installWordImageSchema } from './word-image-jobs.js';

let pool;
try {
  const wordImagesEnabled = loadWordImagesEnabled();
  pool = createPool(loadDatabaseConfig());
  const base = await migrate(pool);
  if (wordImagesEnabled) {
    const images = await installWordImageSchema(pool);
    console.log(`Database ${base.status}; word image schema ${images.status}: ${images.schema_version}`);
  } else console.log(`Database ${base.status}; word images paused, cache schema unchanged`);
} catch {
  console.error('deployment_migration_failed');
  process.exitCode = 1;
} finally {
  await pool?.end();
}

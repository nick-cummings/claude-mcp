import { sweepLifecycle } from '../src/lifecycle.js';
import { migrateDatabase, runtimeFromEnvironment } from '../src/runtime.js';

const configured = runtimeFromEnvironment();
if (!configured) {
  if (process.argv.includes('--if-configured')) console.log('Connection database not configured; M0-only build.');
  else { console.error('Configure DATABASE_URL and the documented public-origin/encryption variables before migrating.'); process.exitCode = 1; }
} else {
  try {
    const { runtime, database } = configured;
    await migrateDatabase(runtime, database);
    console.log('Connection authorization and credential schema migrations completed (legacy account tables unchanged).');
    // Exercise the query on the migrated schema, including production. A
    // build must never delete user data, resume work or count as a cron run.
    const { days, mode } = runtime.maintenance.policy;
    await sweepLifecycle(database, days, 'report');
    console.log(`Maintenance report check passed (mode=${mode}, days=${days}, accepting_jobs=${runtime.jobs.accepting}).`);
  }
  catch { console.error('Database migration failed. Check database access, TLS, and configuration. No credentials have been logged.'); process.exitCode = 1; }
  finally { await configured.database.end(); }
}

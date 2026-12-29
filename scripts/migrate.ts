import { migrateDatabase, runtimeFromEnvironment } from '../src/runtime.js';

const configured = runtimeFromEnvironment();
if (!configured) {
  if (process.argv.includes('--if-configured')) console.log('Connection database not configured; M0-only build.');
  else { console.error('Configure DATABASE_URL and the documented public-origin/encryption variables before migrating.'); process.exitCode = 1; }
} else {
  try { await migrateDatabase(configured.runtime, configured.database); console.log('Connection authorization and credential schema migrations completed (legacy account tables unchanged).'); }
  catch { console.error('Database migration failed. Check database access, TLS, and configuration. No credentials have been logged.'); process.exitCode = 1; }
  finally { await configured.database.end(); }
}

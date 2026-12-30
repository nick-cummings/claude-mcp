import { LIFECYCLE_SQL } from './lifecycle.js';
import { MAINTENANCE_SQL, Maintenance, maintenancePolicy, type Policy } from './maintenance.js';
import { JobCipher } from './jobs/crypto.js';
import { JOBS_SQL, JobStore } from './jobs/store.js';
import { Jobs } from './jobs/runner.js';
import { Pool } from 'pg';
import { RELAY_AUTH_SCHEMA_SQL } from './auth/store.js';
import { createAuth, authUrls, type Auth } from './auth/index.js';
import { CredentialCipher, CredentialVault, CredentialError, PostgresCredentialRepository, CREDENTIALS_SCHEMA_SQL, type CredentialCandidate, type CredentialStatus } from './credentials/index.js';
import { ClaudeProvider, validateAnthropicCredential } from './claude/provider.js';

export type ClaudeRuntime = {
  jobs: Jobs;
  maintenance: Maintenance;
  origin: string;
  auth: Auth;
  vault: CredentialVault;
  provider: ClaudeProvider;
  vaultForDatabase: (database: Pick<Pool, 'query'>) => CredentialVault;
  saveConnectionKey: (connectionId: string, candidate: CredentialCandidate) => Promise<CredentialStatus>;
};

/** Runtime and migrations use verified TLS for remote PostgreSQL connections. */
export function createDatabase(connectionString: string): Pool {
  let url: URL;
  try { url = new URL(connectionString); }
  catch { throw new Error('DATABASE_URL must be a valid PostgreSQL connection string.'); }
  if (!['postgres:', 'postgresql:'].includes(url.protocol)) throw new Error('DATABASE_URL must identify PostgreSQL.');
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  // Do not let URL flags silently weaken Node's certificate verification.
  for (const name of ['ssl', 'sslmode', 'sslcert', 'sslkey', 'sslrootcert', 'uselibpqcompat']) url.searchParams.delete(name);
  return new Pool({ connectionString: url.href, ssl: local ? false : { rejectUnauthorized: true } });
}

export function createRuntime(options: {
  database: Pool; origin: string; activeKeyId: string; encryptionKeys: Record<string, string>;
  cleanup?: Policy;
  acceptJobs?: boolean;
  fetch?: typeof fetch; validationIntervalMs?: number;
}): ClaudeRuntime {
  const origin = authUrls(options.origin).origin;
  const cipher = new CredentialCipher({ activeKeyId: options.activeKeyId, keys: options.encryptionKeys });
  const vaultForDatabase = (database: Pick<Pool, 'query'>) => new CredentialVault({
    repository: new PostgresCredentialRepository(database), cipher,
    validate: candidate => validateAnthropicCredential(candidate, options.fetch ? { fetch: options.fetch } : {}),
    ...(options.validationIntervalMs === undefined ? {} : { validationIntervalMs: options.validationIntervalMs }),
  });
  const vault = vaultForDatabase(options.database);
  const auth = createAuth({ database: options.database, origin, hasUsableKey: ownerId => vault.hasUsableKey(ownerId) });
  const provider = new ClaudeProvider({ vault, ...(options.fetch ? { fetch: options.fetch } : {}) });
  const jobs = new Jobs(new JobStore(options.database, 7 * 24),
    new JobCipher({ activeKeyId: options.activeKeyId, keys: options.encryptionKeys }), provider, origin, options.acceptJobs);
  const maintenance = new Maintenance(options.database, options.cleanup ?? maintenancePolicy({}), jobs);
  return {
    origin, auth, vault, vaultForDatabase, provider, jobs, maintenance,
    async saveConnectionKey(connectionId, candidate) {
      const transaction = await options.database.connect();
      try {
        await transaction.query('BEGIN');
        const active = await transaction.query('SELECT id FROM relay_connections WHERE id = $1 AND revoked_at IS NULL FOR UPDATE', [connectionId]);
        if (!active.rowCount) throw new CredentialError('CLAUDE_KEY_REQUIRED');
        const status = await vaultForDatabase(transaction).save(connectionId, candidate);
        await transaction.query('COMMIT');
        return status;
      } catch (error) { await transaction.query('ROLLBACK').catch(() => {}); throw error; }
      finally { transaction.release(); }
    },
  };
}

export async function migrateDatabase(_runtime: ClaudeRuntime, database: Pool): Promise<void> {
  // Additive only. Legacy account/password/key tables are never read or changed.
  // Run explicitly or by the configured preview build, never a public endpoint.
  const transaction = await database.connect();
  try {
    await transaction.query('BEGIN');
    // Serialize concurrent builds without applying a global application lock.
    await transaction.query('SELECT pg_advisory_xact_lock(728109264)');
    await transaction.query(RELAY_AUTH_SCHEMA_SQL);
    await transaction.query(CREDENTIALS_SCHEMA_SQL);
    await transaction.query(LIFECYCLE_SQL);
    await transaction.query(JOBS_SQL);
    await transaction.query(MAINTENANCE_SQL);
    await transaction.query('COMMIT');
  } catch (error) { await transaction.query('ROLLBACK').catch(() => {}); throw error; }
  finally { transaction.release(); }
}

export function runtimeFromEnvironment(env: NodeJS.ProcessEnv = process.env): { runtime: ClaudeRuntime; database: Pool } | undefined {
  const required = ['DATABASE_URL', 'CREDENTIAL_ENCRYPTION_KEYS', 'CREDENTIAL_ENCRYPTION_KEY_ID'] as const;
  const origin = env.CLAUDE_PUBLIC_ORIGIN || env.BETTER_AUTH_URL;
  if (!required.some(name => Boolean(env[name])) && !origin) return undefined;
  if (!origin || required.some(name => !env[name])) throw new Error('Claude connection configuration is incomplete. Set the public origin, database, and encryption variables.');
  let keys: Record<string, string>;
  try {
    const parsed: unknown = JSON.parse(env.CREDENTIAL_ENCRYPTION_KEYS!);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) || Object.values(parsed).some(value => typeof value !== 'string')) throw new Error();
    keys = parsed as Record<string, string>;
  } catch { throw new Error('CREDENTIAL_ENCRYPTION_KEYS must be a JSON object of key IDs and base64-encoded encryption keys.'); }
  const hours = env.CLAUDE_KEY_REVALIDATION_HOURS === undefined ? 24 : Number(env.CLAUDE_KEY_REVALIDATION_HOURS);
  if (!Number.isFinite(hours) || hours < 0 || env.CLAUDE_KEY_REVALIDATION_HOURS?.trim() === '') throw new Error('CLAUDE_KEY_REVALIDATION_HOURS must be a nonnegative number.');
  const cleanup = maintenancePolicy(env);
  // Preserve foreground service and access to old results if scheduling
  // credentials are removed. Do not admit new retained work in that case.
  const acceptJobs = env.VERCEL_ENV !== 'production' || /^[A-Za-z0-9_=-]{24,}$/.test(env.CRON_SECRET ?? '');
  let database: Pool | undefined;
  try {
    database = createDatabase(env.DATABASE_URL!);
    return { database, runtime: createRuntime({ database, origin, cleanup, acceptJobs, activeKeyId: env.CREDENTIAL_ENCRYPTION_KEY_ID!, encryptionKeys: keys, validationIntervalMs: hours * 60 * 60 * 1000 }) };
  } catch {
    void database?.end();
    throw new Error('Claude connection configuration is invalid. Check the database URL, canonical origin, and encryption-key settings.');
  }
}

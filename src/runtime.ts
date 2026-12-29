import { Pool } from 'pg';
import { RELAY_AUTH_SCHEMA_SQL } from './auth/store.js';
import { createAuth, authUrls, type Auth } from './auth/index.js';
import { CredentialCipher, CredentialVault, CredentialError, PostgresCredentialRepository, CREDENTIALS_SCHEMA_SQL, type CredentialCandidate, type CredentialStatus } from './credentials/index.js';
import { ClaudeProvider, validateAnthropicCredential } from './claude/provider.js';

export type ClaudeRuntime = {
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
  return {
    origin, auth, vault, vaultForDatabase,
    provider: new ClaudeProvider({ vault, ...(options.fetch ? { fetch: options.fetch } : {}) }),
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
  let database: Pool | undefined;
  try {
    database = createDatabase(env.DATABASE_URL!);
    return { database, runtime: createRuntime({ database, origin, activeKeyId: env.CREDENTIAL_ENCRYPTION_KEY_ID!, encryptionKeys: keys, validationIntervalMs: hours * 60 * 60 * 1000 }) };
  } catch {
    void database?.end();
    throw new Error('Claude connection configuration is invalid. Check the database URL, canonical origin, and encryption-key settings.');
  }
}

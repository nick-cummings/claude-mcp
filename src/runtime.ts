import { Pool } from 'pg';
import { getMigrations } from 'better-auth/db/migration';
import { createAuth, type Auth } from './auth/index.js';
import { CredentialCipher, CredentialVault, PostgresCredentialRepository, CREDENTIALS_SCHEMA_SQL } from './credentials/index.js';
import { ClaudeProvider, validateAnthropicCredential } from './claude/provider.js';

export type ClaudeRuntime = { origin: string; auth: Auth; vault: CredentialVault; provider: ClaudeProvider };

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

export function createRuntime(options: { database: Pool; origin: string; authSecret: string; activeKeyId: string; encryptionKeys: Record<string, string>; fetch?: typeof fetch }): ClaudeRuntime {
  const vault = new CredentialVault({
    repository: new PostgresCredentialRepository(options.database),
    cipher: new CredentialCipher({ activeKeyId: options.activeKeyId, keys: options.encryptionKeys }),
    validate: candidate => validateAnthropicCredential(candidate, options.fetch ? { fetch: options.fetch } : {}),
  });
  const auth = createAuth({ database: options.database, origin: options.origin, secret: options.authSecret, hasUsableKey: ownerId => vault.hasUsableKey(ownerId) });
  return { origin: new URL(options.origin).origin, auth, vault, provider: new ClaudeProvider({ vault, ...(options.fetch ? { fetch: options.fetch } : {}) }) };
}

export async function migrateDatabase(runtime: ClaudeRuntime, database: Pool): Promise<void> {
  // This is an explicit operator/build action, never a public HTTP endpoint.
  const { runMigrations } = await getMigrations(runtime.auth.options);
  await runMigrations();
  await database.query(CREDENTIALS_SCHEMA_SQL);
}

export function runtimeFromEnvironment(env: NodeJS.ProcessEnv = process.env): { runtime: ClaudeRuntime; database: Pool } | undefined {
  const required = ['DATABASE_URL', 'BETTER_AUTH_URL', 'BETTER_AUTH_SECRET', 'CREDENTIAL_ENCRYPTION_KEYS', 'CREDENTIAL_ENCRYPTION_KEY_ID'] as const;
  if (!required.some(name => Boolean(env[name]))) return undefined;
  if (required.some(name => !env[name])) throw new Error('Claude account configuration is incomplete. Set all required auth, database, and encryption variables.');
  let keys: Record<string, string>;
  try {
    const parsed: unknown = JSON.parse(env.CREDENTIAL_ENCRYPTION_KEYS!);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) || Object.values(parsed).some(value => typeof value !== 'string')) throw new Error();
    keys = parsed as Record<string, string>;
  } catch { throw new Error('CREDENTIAL_ENCRYPTION_KEYS must be a JSON object of key IDs and base64-encoded encryption keys.'); }
  try {
    const database = createDatabase(env.DATABASE_URL!);
    return { database, runtime: createRuntime({ database, origin: env.BETTER_AUTH_URL!, authSecret: env.BETTER_AUTH_SECRET!, activeKeyId: env.CREDENTIAL_ENCRYPTION_KEY_ID!, encryptionKeys: keys }) };
  } catch { throw new Error('Claude account configuration is invalid. Check the database URL, canonical origin, auth secret, and encryption-key settings.'); }
}

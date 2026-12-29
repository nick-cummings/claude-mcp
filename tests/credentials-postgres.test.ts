import { randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { CREDENTIALS_SCHEMA_SQL, CredentialCipher, CredentialVault, PostgresCredentialRepository } from '../src/credentials/index.js';
import { ENCRYPTION_KEY, KEY_A, KEY_B, deferred } from './credentials-fixtures.js';

const connectionString = process.env.TEST_DATABASE_URL;

describe.skipIf(!connectionString)('real PostgreSQL credential persistence', () => {
  const schema = `credentials_${randomUUID().replaceAll('-', '')}`;
  const admin = new Pool({ connectionString });
  const database = new Pool({ connectionString, options: `-c search_path=${schema}` });
  const repository = new PostgresCredentialRepository(database);
  const cipher = new CredentialCipher({ activeKeyId: 'v1', keys: { v1: ENCRYPTION_KEY } });
  const vault = new CredentialVault({ repository, cipher, validate: async () => {} });

  beforeAll(async () => {
    await admin.query(`CREATE SCHEMA "${schema}"`);
    await database.query('CREATE TABLE relay_connections (id TEXT PRIMARY KEY, revoked_at TIMESTAMPTZ)');
    await database.query(CREDENTIALS_SCHEMA_SQL);
  });

  beforeEach(async () => {
    await database.query('TRUNCATE relay_credentials, relay_connections CASCADE');
    await database.query('INSERT INTO relay_connections(id) VALUES ($1), ($2)', ['A', 'B']);
  });

  afterAll(async () => {
    await database.end();
    await admin.query(`DROP SCHEMA "${schema}" CASCADE`);
    await admin.end();
  });

  it('upgrades existing M2 rows without replacing their keys or fabricating diagnostic history', async () => {
    await vault.save('A', { apiKey: KEY_A });
    const old = await repository.get('A');
    // This disposable schema contains only synthetic credentials.
    await database.query('ALTER TABLE relay_credentials DROP COLUMN last_revalidated_at, DROP COLUMN last_provider_error, DROP COLUMN last_provider_error_at');
    await database.query(CREDENTIALS_SCHEMA_SQL);
    await database.query(CREDENTIALS_SCHEMA_SQL);
    expect(await repository.get('A')).toEqual(old);
    expect(await vault.withCredential('A', async k => k.apiKey)).toBe(KEY_A);
    expect((await vault.status('A')).lastRevalidatedAt).toBeUndefined();
  });

  it('keeps only the newest classified error, isolates owners, and clears history on replacement', async () => {
    await vault.save('A', { apiKey: KEY_A });
    await vault.save('B', { apiKey: KEY_B });
    const { version } = (await repository.get('A'))!;
    const now = new Date();
    await repository.recordValidation('A', version, now);
    await repository.recordFailure('A', version, 'CLAUDE_UNAVAILABLE', now);
    await repository.recordFailure('A', version, 'CLAUDE_RATE_LIMITED', new Date(now.getTime() - 1));
    expect(await vault.status('A')).toMatchObject({ status: 'ready', lastRevalidatedAt: now.toISOString(),
      lastProviderError: { code: 'CLAUDE_UNAVAILABLE', at: now.toISOString() } });
    expect((await vault.status('B')).lastProviderError).toBeUndefined();
    await vault.save('A', { apiKey: KEY_B });
    await repository.recordFailure('A', version, 'CLAUDE_KEY_INVALID', new Date());
    expect(await repository.recordValidation('A', version, new Date())).toBe(false);
    expect(await repository.get('A')).toMatchObject({ status: 'ready', lastProviderError: null, lastRevalidatedAt: null });
  });

  it('never relays an unknown stored diagnostic, even if a database field is malformed', async () => {
    await vault.save('A', { apiKey: KEY_A });
    await database.query('UPDATE relay_credentials SET last_provider_error = $1, last_provider_error_at = now() WHERE owner_id = $2', [KEY_A, 'A']);
    const status = await vault.status('A');
    expect(status.lastProviderError).toBeUndefined();
    expect(JSON.stringify(status)).not.toContain(KEY_A);
    await vault.delete('A');
    const row = (await database.query("SELECT * FROM relay_credentials WHERE owner_id='A'")).rows[0];
    expect(row).toMatchObject({ last_provider_error: null, last_provider_error_at: null, last_revalidated_at: null });
  });

  it('persists encrypted keys, reloads across new pools, and keeps owner selection parameterized', async () => {
    await vault.save('A', { apiKey: KEY_A, workspaceId: 'workspace-A' });
    await vault.save('B', { apiKey: KEY_B });
    const row = (await database.query('SELECT * FROM relay_credentials WHERE owner_id = $1', ['A'])).rows[0];
    expect(JSON.stringify(row)).not.toContain(KEY_A);
    expect(row.ciphertext).toBeTruthy();
    const restartedPool = new Pool({ connectionString, options: `-c search_path=${schema}` });
    try {
      const restarted = new CredentialVault({ repository: new PostgresCredentialRepository(restartedPool), cipher, validate: async () => {} });
      expect(await restarted.withCredential('A', async key => key.apiKey)).toBe(KEY_A);
      expect(await restarted.withCredential('B', async key => key.apiKey)).toBe(KEY_B);
      expect(await restarted.status("A' OR '1'='1")).toEqual({ configured: false, status: 'missing' });
    } finally { await restartedPool.end(); }
  });

  it('removes all secret columns on delete and allows an intentional new save', async () => {
    await vault.save('A', { apiKey: KEY_A, workspaceId: 'workspace-A' });
    await vault.delete('A');
    const row = (await database.query('SELECT * FROM relay_credentials WHERE owner_id = $1', ['A'])).rows[0];
    for (const field of ['ciphertext', 'iv', 'auth_tag', 'encryption_key_id', 'display_suffix', 'workspace_id', 'validated_at']) expect(row[field]).toBeNull();
    await expect(vault.withCredential('A', async () => 'unreachable')).rejects.toMatchObject({ code: 'CLAUDE_KEY_REQUIRED' });
    await vault.save('A', { apiKey: KEY_B });
    expect(await vault.withCredential('A', async key => key.apiKey)).toBe(KEY_B);
  });

  it.each([false, true])('atomically prevents a pending save from undoing deletion (existing=%s)', async existing => {
    if (existing) await vault.save('A', { apiKey: KEY_A });
    const gate = deferred(), started = deferred();
    const delayed = new CredentialVault({ repository, cipher, validate: async () => { started.resolve(); await gate.promise; } });
    const saving = delayed.save('A', { apiKey: KEY_B });
    await started.promise;
    await vault.delete('A');
    gate.resolve();
    await expect(saving).rejects.toMatchObject({ code: 'CREDENTIAL_CHANGED' });
    expect(await vault.hasUsableKey('A')).toBe(false);
  });

  it('uses compare-and-swap for concurrent replacement and ignores stale revocation updates', async () => {
    await vault.save('A', { apiKey: KEY_A });
    const prior = (await repository.get('A'))!;
    await vault.save('A', { apiKey: KEY_B });
    await repository.recordFailure('A', prior.version, 'CLAUDE_KEY_INVALID', new Date());
    expect(await vault.hasUsableKey('A')).toBe(true);
    expect(await repository.compareAndSet(prior, prior.version)).toBe(false);
    expect(await vault.withCredential('A', async key => key.apiKey)).toBe(KEY_B);
  });

  it('cascades the credential row when its owning connection is deleted', async () => {
    await vault.save('A', { apiKey: KEY_A });
    await database.query('DELETE FROM relay_connections WHERE id = $1', ['A']);
    expect(await repository.get('A')).toBeNull();
    await expect(vault.save('unknown-owner', { apiKey: KEY_A })).rejects.toMatchObject({ code: 'CREDENTIAL_CHANGED' });
  });

  it('reruns the additive schema without reading or changing legacy account records', async () => {
    await database.query('CREATE TABLE IF NOT EXISTS "user" (id TEXT PRIMARY KEY, marker TEXT)');
    await database.query('INSERT INTO "user" (id, marker) VALUES ($1, $2) ON CONFLICT DO NOTHING', ['legacy-dummy', 'leave-unchanged']);
    await vault.save('A', { apiKey: KEY_A });
    const before = await repository.get('A');
    await database.query(CREDENTIALS_SCHEMA_SQL);
    expect(await repository.get('A')).toEqual(before);
    expect((await database.query('SELECT marker FROM "user" WHERE id = $1', ['legacy-dummy'])).rows[0].marker).toBe('leave-unchanged');
  });

  it('uses a PoolClient transaction for enrollment and rolls back owner and key together', async () => {
    const client = await database.connect();
    try {
      await client.query('BEGIN');
      await client.query('INSERT INTO relay_connections (id) VALUES ($1)', ['uncommitted']);
      const pending = new CredentialVault({ repository: new PostgresCredentialRepository(client), cipher, validate: async () => {} });
      await pending.save('uncommitted', { apiKey: KEY_A });
      expect(await pending.hasUsableKey('uncommitted')).toBe(true);
      expect(await repository.get('uncommitted')).toBeNull();
      await client.query('ROLLBACK');
    } finally { client.release(); }
    expect(await repository.get('uncommitted')).toBeNull();
    expect((await database.query('SELECT id FROM relay_connections WHERE id = $1', ['uncommitted'])).rowCount).toBe(0);
  });

  it('does not save a key to a revoked connection even after a successful validation', async () => {
    await vault.save('A', { apiKey: KEY_A });
    const started = deferred(), gate = deferred();
    const delayed = new CredentialVault({ repository, cipher, validate: async () => { started.resolve(); await gate.promise; } });
    const saving = delayed.save('A', { apiKey: KEY_B });
    await started.promise;
    await database.query('UPDATE relay_connections SET revoked_at = now() WHERE id = $1', ['A']);
    await vault.delete('A');
    gate.resolve();
    await expect(saving).rejects.toMatchObject({ code: 'CREDENTIAL_CHANGED' });
    expect((await repository.get('A'))!.encrypted).toBeNull();
    await expect(vault.save('A', { apiKey: KEY_B })).rejects.toMatchObject({ code: 'CREDENTIAL_CHANGED' });
  });

  it('records provider validation separately from activity, monotonically and for the same active revision only', async () => {
    await vault.save('A', { apiKey: KEY_A });
    const record = (await repository.get('A'))!;
    const time = new Date(record.validatedAt!.getTime() + 1000);
    expect(await repository.recordValidation('A', record.version, time)).toBe(true);
    expect((await repository.get('A'))!.lastUsedAt).toBeNull();
    expect(await repository.recordSuccess('A', record.version, time)).toBe(true);
    expect((await repository.get('A'))!.lastUsedAt).toEqual(time);
    await repository.recordSuccess('A', record.version, new Date(time.getTime() - 500));
    expect((await repository.get('A'))!.lastUsedAt).toEqual(time);
    await repository.recordFailure('A', record.version, 'CLAUDE_KEY_INVALID', new Date());
    expect(await repository.recordValidation('A', record.version, new Date(time.getTime() + 1000))).toBe(false);
    expect(await repository.recordSuccess('A', record.version, new Date(time.getTime() + 1000))).toBe(false);
    expect((await repository.get('A'))!.status).toBe('needs_attention');
    await vault.save('A', { apiKey: KEY_B });
    expect(await repository.recordSuccess('A', record.version, new Date(time.getTime() + 2000))).toBe(false);
    expect((await repository.get('A'))!.lastUsedAt).toBeNull();
  });

  it('stops a stale revalidation from authorizing work after the saved key was deleted', async () => {
    await vault.save('A', { apiKey: KEY_A });
    await database.query("UPDATE relay_credentials SET validated_at = now() - interval '2 days' WHERE owner_id = $1", ['A']);
    const started = deferred(), gate = deferred();
    const delayed = new CredentialVault({ repository, cipher, validate: async () => { started.resolve(); await gate.promise; } });
    let operationCalled = false;
    const work = delayed.withCredential('A', async () => { operationCalled = true; });
    await started.promise;
    await vault.delete('A');
    gate.resolve();
    await expect(work).rejects.toMatchObject({ code: 'CREDENTIAL_CHANGED' });
    expect(operationCalled).toBe(false);
    expect((await repository.get('A'))!.lastUsedAt).toBeNull();
  });

  it('sanitizes database failures instead of retaining parameter values or the underlying exception', async () => {
    const endedPool = new Pool({ connectionString });
    await endedPool.end();
    const broken = new PostgresCredentialRepository(endedPool);
    await expect(broken.get('A')).rejects.toMatchObject({ code: 'CREDENTIAL_STORAGE_UNAVAILABLE' });
    try { await broken.remove('A'); }
    catch (error) {
      expect(error).not.toHaveProperty('cause');
      expect(JSON.stringify(error)).not.toContain(KEY_A);
    }
  });
});

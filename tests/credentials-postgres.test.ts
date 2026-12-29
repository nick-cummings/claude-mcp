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
    await database.query('CREATE TABLE "user" (id TEXT PRIMARY KEY)');
    await database.query(CREDENTIALS_SCHEMA_SQL);
  });

  beforeEach(async () => {
    await database.query('TRUNCATE claude_credentials, "user" CASCADE');
    await database.query('INSERT INTO "user"(id) VALUES ($1), ($2)', ['A', 'B']);
  });

  afterAll(async () => {
    await database.end();
    await admin.query(`DROP SCHEMA "${schema}" CASCADE`);
    await admin.end();
  });

  it('persists encrypted keys, reloads across new pools, and keeps owner selection parameterized', async () => {
    await vault.save('A', { apiKey: KEY_A, workspaceId: 'workspace-A' });
    await vault.save('B', { apiKey: KEY_B });
    const row = (await database.query('SELECT * FROM claude_credentials WHERE owner_id = $1', ['A'])).rows[0];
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
    const row = (await database.query('SELECT * FROM claude_credentials WHERE owner_id = $1', ['A'])).rows[0];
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
    await repository.markNeedsAttention('A', prior.version);
    expect(await vault.hasUsableKey('A')).toBe(true);
    expect(await repository.compareAndSet(prior, prior.version)).toBe(false);
    expect(await vault.withCredential('A', async key => key.apiKey)).toBe(KEY_B);
  });

  it('cascades the credential row when its authenticated owner is deleted', async () => {
    await vault.save('A', { apiKey: KEY_A });
    await database.query('DELETE FROM "user" WHERE id = $1', ['A']);
    expect(await repository.get('A')).toBeNull();
    await expect(vault.save('unknown-owner', { apiKey: KEY_A })).rejects.toMatchObject({ code: 'CREDENTIAL_STORAGE_UNAVAILABLE' });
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

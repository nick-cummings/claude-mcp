import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { Pool } from 'pg';
import { createRuntime, migrateDatabase, type ClaudeRuntime } from '../src/runtime.js';
import { CredentialCipher, CredentialVault, PostgresCredentialRepository, type CredentialRecord } from '../src/credentials/index.js';
import { ENCRYPTION_KEY, KEY_A, KEY_B } from './credentials-fixtures.js';
import { M2_BASELINE_SHA, M2_REMOVE_SQL, M2_REVOKE_CREDENTIAL_SQL, M2_SAVE_SQL } from './fixtures/m2-credential-writes.js';

const diagnosticColumns = ['last_revalidated_at', 'last_provider_error', 'last_provider_error_at'] as const;
const secretColumns = ['ciphertext', 'iv', 'auth_tag', 'encryption_key_id', 'display_suffix', 'workspace_id', 'validated_at', 'last_used_at'] as const;
const replacementKey = 'synthetic-rollback-replacement-key-not-real-CCCC';
const connectionString = process.env.TEST_DATABASE_URL;
const origin = 'http://127.0.0.1:3000';
const callback = 'https://client.example.test/callback';
const challenge = 'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM';

describe.skipIf(!connectionString)(`M2 rollback writers (${M2_BASELINE_SHA.slice(0, 7)}) on the M2.1 schema`, () => {
  const schema = `rollback_${randomUUID().replaceAll('-', '')}`;
  const admin = new Pool({ connectionString });
  const database = new Pool({ connectionString, options: `-c search_path=${schema}` });
  const cipher = new CredentialCipher({ activeKeyId: 'test', keys: { test: ENCRYPTION_KEY } });
  const repository = new PostgresCredentialRepository(database);
  const vault = new CredentialVault({ repository, cipher, validate: async () => {} });
  let runtime: ClaudeRuntime;

  beforeAll(async () => {
    await admin.query(`CREATE SCHEMA ${schema}`);
    runtime = createRuntime({ database, origin, activeKeyId: 'test', encryptionKeys: { test: ENCRYPTION_KEY },
      fetch: async () => { throw new Error('No provider transport is permitted in rollback SQL tests.'); } });
    await migrateDatabase(runtime, database);
  });
  beforeEach(async () => { await database.query('TRUNCATE relay_oauth_clients CASCADE'); });
  afterAll(async () => {
    await database.end();
    await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await admin.end();
  });

  async function connection(apiKey: string) {
    const client = await runtime.auth.store.registerClient({ redirect_uris: [callback], token_endpoint_auth_method: 'none', client_name: 'Synthetic rollback fixture' });
    const pending = await runtime.auth.store.startEnrollment(client, { redirectUri: callback, codeChallenge: challenge, resource: new URL(`${origin}/claude/mcp`), scopes: ['claude:interact', 'offline_access'] });
    const finished = await runtime.auth.store.completeEnrollment(pending.requestId, pending.browserToken, async (id, transaction) => {
      await new CredentialVault({ repository: new PostgresCredentialRepository(transaction), cipher, validate: async () => {} }).save(id, { apiKey });
    });
    const code = new URL(finished.redirectUrl).searchParams.get('code')!;
    const tokens = await runtime.auth.store.exchangeAuthorizationCode(client.client_id, code, callback, new URL(`${origin}/claude/mcp`));
    const record = (await repository.get(finished.connectionId))!;
    const checkedAt = new Date(record.validatedAt!.getTime() + 1000);
    const failedAt = new Date(checkedAt.getTime() + 1000);
    await repository.recordValidation(finished.connectionId, record.version, checkedAt);
    await repository.recordFailure(finished.connectionId, record.version, 'CLAUDE_UNAVAILABLE', failedAt);
    return { id: finished.connectionId, clientId: client.client_id, tokens, checkedAt, failedAt, version: record.version };
  }
  async function pair() { return { a: await connection(KEY_A), b: await connection(KEY_B) }; }
  async function row(id: string): Promise<Record<string, unknown>> {
    return (await database.query<{ value: Record<string, unknown> }>('SELECT to_jsonb(c) AS value FROM relay_credentials c WHERE owner_id=$1', [id])).rows[0]!.value;
  }
  async function snapshot(link: Awaited<ReturnType<typeof connection>>) {
    const selections: Record<string, string> = {
      credentials: 'SELECT to_jsonb(c) AS value FROM relay_credentials c WHERE owner_id=$1',
      connection: 'SELECT to_jsonb(c) AS value FROM relay_connections c WHERE id=$1',
      grants: 'SELECT to_jsonb(g) AS value FROM relay_oauth_grants g WHERE connection_id=$1',
      tokens: 'SELECT to_jsonb(t) AS value FROM relay_oauth_tokens t JOIN relay_oauth_grants g ON g.id=t.grant_id WHERE g.connection_id=$1',
      management: 'SELECT to_jsonb(m) AS value FROM relay_management_sessions m WHERE connection_id=$1',
      codes: 'SELECT to_jsonb(c) AS value FROM relay_oauth_codes c WHERE connection_id=$1',
    };
    const data: Record<string, unknown[]> = {};
    for (const [name, sql] of Object.entries(selections)) {
      data[name] = (await database.query<{ value: unknown }>(sql, [link.id])).rows.map(r => r.value)
        .sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));
    }
    return data;
  }
  async function migrateTwice() { await migrateDatabase(runtime, database); await migrateDatabase(runtime, database); }
  function expectDiagnosticsCleared(record: Record<string, unknown>) {
    for (const column of diagnosticColumns) expect(record[column]).toBeNull();
  }
  async function legacySave(id: string, expectedVersion: string) {
    const previous = (await repository.get(id))!;
    const version = randomUUID();
    const now = new Date();
    const record: CredentialRecord = { ...previous, version, status: 'ready',
      encrypted: cipher.seal(id, version, { apiKey: replacementKey }), displaySuffix: replacementKey.slice(-4),
      workspaceId: null, updatedAt: now, validatedAt: now, lastUsedAt: null,
      // These values are deliberately NOT passed to M2 SQL, as old code does not know them.
      lastRevalidatedAt: null, lastProviderError: null };
    const encrypted = record.encrypted!;
    return database.query(M2_SAVE_SQL, [record.ownerId, record.version, record.status,
      encrypted.keyId, encrypted.ciphertext, encrypted.iv, encrypted.tag,
      record.displaySuffix, record.workspaceId, record.createdAt, record.updatedAt,
      record.validatedAt, record.lastUsedAt, expectedVersion]);
  }
  async function legacyRevoke(id: string) {
    const transaction = await database.connect();
    try {
      await transaction.query('BEGIN');
      // Preserve the M2 connection-first lock and full revoke transaction, not merely its key UPDATE.
      const existing = await transaction.query('SELECT id FROM relay_connections WHERE id=$1 FOR UPDATE', [id]);
      if (existing.rowCount) {
        await transaction.query('UPDATE relay_connections SET revoked_at=COALESCE(revoked_at,now()) WHERE id=$1', [id]);
        await transaction.query(M2_REVOKE_CREDENTIAL_SQL, [id, randomUUID()]);
        await transaction.query('UPDATE relay_oauth_grants SET revoked_at=COALESCE(revoked_at,now()) WHERE connection_id=$1', [id]);
        await transaction.query('DELETE FROM relay_oauth_codes WHERE connection_id=$1', [id]);
        await transaction.query('DELETE FROM relay_management_sessions WHERE connection_id=$1', [id]);
      }
      await transaction.query('COMMIT');
    } catch (error) { await transaction.query('ROLLBACK'); throw error; }
    finally { transaction.release(); }
  }

  it('reapplies migrations twice without rewriting unchanged histories, ciphertext, or grants', async () => {
    const { a, b } = await pair();
    const beforeA = await snapshot(a), beforeB = await snapshot(b);
    await migrateTwice();
    expect(await snapshot(a)).toEqual(beforeA);
    expect(await snapshot(b)).toEqual(beforeB);
    expect(await vault.status(a.id)).toMatchObject({ lastRevalidatedAt: a.checkedAt.toISOString(), lastProviderError: { code: 'CLAUDE_UNAVAILABLE', at: a.failedAt.toISOString() } });
  });

  it('clears only the replaced revision when exact M2 UPSERT SQL replaces a key', async () => {
    const { a, b } = await pair();
    const beforeA = await snapshot(a), beforeB = await snapshot(b);
    expect((await legacySave(a.id, a.version)).rowCount).toBe(1);
    await migrateTwice();
    const replacement = await row(a.id);
    expect(replacement.credential_version).not.toBe(a.version);
    expectDiagnosticsCleared(replacement);
    expect(await vault.status(a.id)).not.toHaveProperty('lastRevalidatedAt');
    expect(await vault.status(a.id)).not.toHaveProperty('lastProviderError');
    expect(await vault.withCredential(a.id, async credential => credential.apiKey)).toBe(replacementKey);
    const afterA = await snapshot(a);
    expect({ ...afterA, credentials: [] }).toEqual({ ...beforeA, credentials: [] });
    expect(await snapshot(b)).toEqual(beforeB);
  });

  it('does not reset history when an old compare-and-swap loses its version race', async () => {
    const { a, b } = await pair();
    const beforeA = await snapshot(a), beforeB = await snapshot(b);
    expect((await legacySave(a.id, randomUUID())).rowCount).toBe(0);
    expect(await snapshot(a)).toEqual(beforeA);
    expect(await snapshot(b)).toEqual(beforeB);
  });

  it('clears diagnostics and secrets with exact M2 repository-removal SQL', async () => {
    const { a, b } = await pair();
    const beforeA = await snapshot(a), beforeB = await snapshot(b);
    await database.query(M2_REMOVE_SQL, [a.id, randomUUID()]);
    await migrateTwice();
    const removed = await row(a.id);
    expectDiagnosticsCleared(removed);
    for (const column of secretColumns) expect(removed[column]).toBeNull();
    expect(await vault.status(a.id)).toEqual({ configured: false, status: 'missing' });
    const afterA = await snapshot(a);
    expect({ ...afterA, credentials: [] }).toEqual({ ...beforeA, credentials: [] });
    expect(await snapshot(b)).toEqual(beforeB);
  });

  it('clears diagnostics with the complete M2 revoke transaction and isolates the other grant', async () => {
    const { a, b } = await pair();
    const beforeB = await snapshot(b);
    await legacyRevoke(a.id);
    await migrateTwice();
    const deleted = await row(a.id);
    expectDiagnosticsCleared(deleted);
    for (const column of secretColumns) expect(deleted[column]).toBeNull();
    await expect(runtime.auth.store.verifyAccessToken(a.tokens.access_token)).rejects.toMatchObject({ errorCode: 'invalid_token' });
    expect(a.tokens.refresh_token).toBeTypeOf('string');
    await expect(runtime.auth.store.exchangeRefreshToken(a.clientId, a.tokens.refresh_token!, undefined, new URL(`${origin}/claude/mcp`))).rejects.toMatchObject({ errorCode: 'invalid_grant' });
    expect((await runtime.auth.store.verifyAccessToken(b.tokens.access_token)).extra?.connectionId).toBe(b.id);
    expect(await snapshot(b)).toEqual(beforeB);
  });

  it('also clears diagnostics when a writer marks a key missing without changing its revision', async () => {
    const { a, b } = await pair();
    const beforeB = await snapshot(b);
    await database.query(`UPDATE relay_credentials SET status='missing',encryption_key_id=NULL,ciphertext=NULL,
      iv=NULL,auth_tag=NULL,display_suffix=NULL,workspace_id=NULL,validated_at=NULL,last_used_at=NULL WHERE owner_id=$1`, [a.id]);
    const removed = await row(a.id);
    expect(removed.credential_version).toBe(a.version);
    expectDiagnosticsCleared(removed);
    expect(await snapshot(b)).toEqual(beforeB);
  });

  it('preserves and advances same-revision validation, use, and classified error history', async () => {
    const { a, b } = await pair();
    const beforeB = await snapshot(b);
    const usedAt = new Date(a.failedAt.getTime() + 1000);
    expect(await repository.recordSuccess(a.id, a.version, usedAt)).toBe(true);
    expect(await vault.status(a.id)).toMatchObject({ lastUsedAt: usedAt.toISOString(), lastRevalidatedAt: a.checkedAt.toISOString(), lastProviderError: { code: 'CLAUDE_UNAVAILABLE', at: a.failedAt.toISOString() } });
    const checkedAt = new Date(usedAt.getTime() + 1000);
    expect(await repository.recordValidation(a.id, a.version, checkedAt)).toBe(true);
    const failedAt = new Date(checkedAt.getTime() + 1000);
    await repository.recordFailure(a.id, a.version, 'CLAUDE_RATE_LIMITED', failedAt);
    expect(await vault.status(a.id)).toMatchObject({ status: 'ready', lastUsedAt: usedAt.toISOString(), lastRevalidatedAt: checkedAt.toISOString(), lastProviderError: { code: 'CLAUDE_RATE_LIMITED', at: failedAt.toISOString() } });
    const rejectedAt = new Date(failedAt.getTime() + 1000);
    await repository.recordFailure(a.id, a.version, 'CLAUDE_KEY_INVALID', rejectedAt);
    expect(await vault.status(a.id)).toMatchObject({ status: 'needs_attention', lastRevalidatedAt: checkedAt.toISOString(), lastProviderError: { code: 'CLAUDE_KEY_INVALID', at: rejectedAt.toISOString() } });
    await migrateTwice();
    expect(await vault.status(a.id)).toMatchObject({ lastRevalidatedAt: checkedAt.toISOString(), lastProviderError: { code: 'CLAUDE_KEY_INVALID', at: rejectedAt.toISOString() } });
    expect(await snapshot(b)).toEqual(beforeB);
  });
});

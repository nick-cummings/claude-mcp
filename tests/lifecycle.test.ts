import { randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createAuth, type Auth } from '../src/auth/index.js';
import { RELAY_AUTH_SCHEMA_SQL } from '../src/auth/store.js';
import { CREDENTIALS_SCHEMA_SQL } from '../src/credentials/repository.js';
import { connectionLifecycle, LIFECYCLE_SQL, sweepLifecycle, touchConnection } from '../src/lifecycle.js';

const connectionString = process.env.TEST_DATABASE_URL;
const redirectUri = 'https://client.example.test/redirect';
const params = { redirectUri, scopes: ['claude:interact', 'offline_access'], codeChallenge: 'x'.repeat(43) };
const empty = { connections: 0, enrollments: 0, codes: 0, sessions: 0, access_tokens: 0 };

describe.skipIf(!connectionString)('dormant connections and expired sessions', { timeout: 15_000 }, () => {
  const schema = 'lifecycle_' + randomUUID().replaceAll('-', '');
  const admin = new Pool({ connectionString });
  const db = new Pool({ connectionString, options: `-c search_path=${schema}` });
  let auth: Auth;

  beforeAll(async () => {
    await admin.query(`CREATE SCHEMA ${schema}`);
    await db.query(RELAY_AUTH_SCHEMA_SQL);
    await db.query(CREDENTIALS_SCHEMA_SQL);
    await db.query(LIFECYCLE_SQL);
    auth = createAuth({ database: db, origin: 'https://relay.example.test' });
  });
  beforeEach(async () => { await db.query('TRUNCATE relay_oauth_clients CASCADE'); });
  afterAll(async () => {
    await db.end();
    await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await admin.end();
  });

  async function enroll() {
    const client = await auth.store.registerClient({ redirect_uris: [redirectUri], token_endpoint_auth_method: 'none' });
    const p = await auth.store.startEnrollment(client, params);
    const e = await auth.store.completeEnrollment(p.requestId, p.browserToken, async (id, tx) => {
      await tx.query(`INSERT INTO relay_credentials
        (owner_id,credential_version,status,encryption_key_id,ciphertext,iv,auth_tag,display_suffix,validated_at)
        VALUES ($1,$2,'ready','test','synthetic','test','test','TEST',now())`, [id, randomUUID()]);
    });
    return { client, id: e.connectionId, session: e.managementToken, code: new URL(e.redirectUrl).searchParams.get('code')! };
  }

  async function connect() {
    const e = await enroll();
    const tokens = await auth.store.exchangeAuthorizationCode(e.client.client_id, e.code, redirectUri);
    return { ...e, access: tokens.access_token, refresh: tokens.refresh_token! };
  }

  async function age(id: string) {
    await db.query("UPDATE relay_connections SET created_at=now()-interval '60 days',last_activity_at=now()-interval '31 days' WHERE id=$1", [id]);
    await db.query("UPDATE relay_credentials SET validated_at=now()-interval '40 days' WHERE owner_id=$1", [id]);
  }

  it('grants old connections a full grace period once and reports the same deadline on passive reads', async () => {
    const a = await connect();
    await age(a.id);
    await db.query('ALTER TABLE relay_connections DROP COLUMN last_activity_at');
    await db.query(LIFECYCLE_SQL);
    const first = await connectionLifecycle(db, a.id, 30);
    expect(Date.parse(first.eligible_at!) - Date.parse(first.last_activity_at)).toBe(30 * 86_400_000);
    expect(await sweepLifecycle(db, 30, 'delete')).toEqual(empty);
    await db.query(LIFECYCLE_SQL);
    expect(await connectionLifecycle(db, a.id, 30)).toEqual(first);
    expect(await connectionLifecycle(db, a.id, null)).toEqual({ ...first, eligible_at: null, inactivity_days: null });
  });

  it('reports the maximum inactivity period without underflowing PostgreSQL timestamps', async () => {
    const a = await connect();
    await age(a.id);
    expect(await sweepLifecycle(db, 90_000_000, 'report')).toEqual(empty);
    expect(await sweepLifecycle(db, 30, 'report')).toEqual({ ...empty, connections: 1 });
  });

  it('defaults to read-only reporting with the same counts as a later explicit deletion', async () => {
    const stale = await connect(), staleCode = await enroll(), active = await connect();
    await enroll();
    await age(stale.id);
    await age(staleCode.id);
    await auth.store.startEnrollment(active.client, params);
    await db.query(`
      UPDATE relay_oauth_pending SET expires_at=now();
      UPDATE relay_oauth_codes SET expires_at=now();
      UPDATE relay_management_sessions SET expires_at=now();
      UPDATE relay_oauth_tokens SET expires_at=now() WHERE kind='access';
    `);
    const counts = { connections: 2, enrollments: 1, codes: 1, sessions: 2, access_tokens: 1 };
    const readOnly = new Pool({ connectionString, options: `-c search_path=${schema} -c default_transaction_read_only=on` });
    try {
      expect(await sweepLifecycle(readOnly, 30)).toEqual(counts);
      expect(await sweepLifecycle(readOnly, 30, 'report')).toEqual(counts);
    } finally { await readOnly.end(); }
    await expect(sweepLifecycle(db, 30, 'mistyped' as 'delete')).rejects.toThrow('explicit deletion');
    expect((await db.query('SELECT 1 FROM relay_credentials')).rowCount).toBe(4);
    expect((await db.query('SELECT 1 FROM relay_management_sessions')).rowCount).toBe(4);
    expect(await sweepLifecycle(db, 30, 'delete')).toEqual(counts);
    expect(await sweepLifecycle(db, 30)).toEqual(empty);
  });

  it('removes dormant secrets, grants, active or rotated tokens and browser sessions without affecting peers', async () => {
    const a = await connect(), b = await connect();
    await age(a.id);
    const original = await connectionLifecycle(db, a.id, 30);
    const rotated = await auth.store.exchangeRefreshToken(a.client.client_id, a.refresh);
    expect(await connectionLifecycle(db, a.id, 30)).toEqual(original);
    expect(await sweepLifecycle(db, null)).toEqual(empty);
    expect(await sweepLifecycle(db, 90, 'delete')).toEqual(empty);
    expect(await sweepLifecycle(db, 30, 'delete')).toEqual({ ...empty, connections: 1 });
    expect(await sweepLifecycle(db, 30, 'delete')).toEqual(empty);
    for (const name of ['relay_connections', 'relay_credentials', 'relay_oauth_grants', 'relay_management_sessions']) {
      expect((await db.query(`SELECT 1 FROM ${name}`)).rowCount).toBe(1);
    }
    expect((await db.query('SELECT 1 FROM relay_oauth_tokens')).rowCount).toBe(2);
    await expect(auth.store.verifyAccessToken(rotated.access_token)).rejects.toMatchObject({ errorCode: 'invalid_token' });
    await expect(auth.store.exchangeRefreshToken(a.client.client_id, rotated.refresh_token!)).rejects.toMatchObject({ errorCode: 'invalid_grant' });
    expect(await auth.store.getManagementSession(a.session)).toBeNull();
    await expect(touchConnection(db, a.id)).rejects.toMatchObject({ code: 'CLAUDE_KEY_REQUIRED' });
    await expect(connectionLifecycle(db, a.id, 30)).rejects.toMatchObject({ code: 'CLAUDE_KEY_REQUIRED' });
    expect(await auth.store.verifyAccessToken(b.access)).toMatchObject({ clientId: b.client.client_id });
    expect(await auth.store.getManagementSession(b.session)).toMatchObject({ connectionId: b.id });
    expect(await auth.store.exchangeRefreshToken(b.client.client_id, b.refresh)).toHaveProperty('access_token');
  });

  it('counts authenticated calls, recent validation and provider use separately', async () => {
    const a = await connect(), b = await connect(), c = await connect();
    for (const { id } of [a, b, c]) await age(id);
    await touchConnection(db, a.id);
    await db.query('UPDATE relay_credentials SET validated_at=now() WHERE owner_id=$1', [b.id]);
    await db.query('UPDATE relay_credentials SET last_used_at=now() WHERE owner_id=$1', [c.id]);
    expect(await sweepLifecycle(db, 30, 'delete')).toEqual(empty);
    const { rows: [today] } = await db.query("SELECT now()-interval '1 hour' AS cutoff");
    for (const { id } of [a, b, c]) {
      expect(Date.parse((await connectionLifecycle(db, id, 30)).last_activity_at)).toBeGreaterThan(today.cutoff.getTime());
    }
    await auth.store.revokeConnection(a.id);
    await expect(touchConnection(db, a.id)).rejects.toMatchObject({ code: 'CLAUDE_KEY_REQUIRED' });
  });

  it('prunes expired protocol rows only on explicit deletion and keeps refresh replay revocation', async () => {
    const a = await connect(), b = await enroll();
    const pending = await auth.store.startEnrollment(b.client, params);
    await db.query(`
      UPDATE relay_oauth_pending SET expires_at=now();
      UPDATE relay_oauth_codes SET expires_at=now();
      UPDATE relay_management_sessions SET expires_at=now();
      UPDATE relay_oauth_tokens SET expires_at=now() WHERE kind='access';
    `);
    const c = await enroll();
    const kept = await auth.store.startEnrollment(c.client, params);
    const rotated = await auth.store.exchangeRefreshToken(a.client.client_id, a.refresh);
    const counts = { connections: 0, enrollments: 1, codes: 1, sessions: 2, access_tokens: 1 };
    expect(await sweepLifecycle(db, null)).toEqual(counts);
    await expect(sweepLifecycle(db, null, 'delete')).rejects.toThrow('explicit deletion');
    expect(await sweepLifecycle(db, 30, 'delete')).toEqual(counts);
    expect(await auth.store.getEnrollment(pending.requestId, pending.browserToken)).toBeNull();
    expect(await auth.store.getEnrollment(kept.requestId, kept.browserToken)).toBeTruthy();
    expect(await auth.store.getManagementSession(c.session)).toBeTruthy();
    expect(await auth.store.exchangeAuthorizationCode(c.client.client_id, c.code, redirectUri)).toHaveProperty('access_token');
    expect(await auth.store.verifyAccessToken(rotated.access_token)).toBeTruthy();
    await expect(auth.store.exchangeRefreshToken(a.client.client_id, a.refresh)).rejects.toMatchObject({ errorCode: 'invalid_grant' });
    await expect(auth.store.verifyAccessToken(rotated.access_token)).rejects.toMatchObject({ errorCode: 'invalid_token' });
  });

  it('skips a connection locked by active work and serializes overlapping sweeps', async () => {
    const a = await connect(), b = await connect();
    await age(a.id);
    await age(b.id);
    await auth.store.transaction(async tx => {
      await touchConnection(tx, a.id);
      const results = await Promise.all([sweepLifecycle(db, 30, 'delete'), sweepLifecycle(db, 30, 'delete')]);
      expect(results.map(r => r.connections).sort()).toEqual([0, 1]);
    });
    expect(await sweepLifecycle(db, 30, 'delete')).toEqual(empty);
    expect(await auth.store.verifyAccessToken(a.access)).toBeTruthy();
  });

  it('rechecks a provider success committed after the candidate scan', async () => {
    const a = await connect();
    await age(a.id);
    const sweep: Promise<unknown>[] = [];
    await auth.store.transaction(async tx => {
      await tx.query('UPDATE relay_credentials SET last_used_at=now() WHERE owner_id=$1', [a.id]);
      const pid = (await tx.query('SELECT pg_backend_pid() AS id')).rows[0].id;
      sweep.push(sweepLifecycle(db, 30, 'delete'));
      await expect.poll(async () => (await db.query(
        'SELECT 1 FROM pg_stat_activity WHERE $1=ANY(pg_blocking_pids(pid))', [pid])).rowCount,
      { timeout: 5_000 }).toBeGreaterThan(0);
    });
    expect(await sweep[0]).toEqual(empty);
    expect(await auth.store.verifyAccessToken(a.access)).toBeTruthy();
  });

  it('rolls back earlier deletions on any pruning failure', async () => {
    const a = await connect();
    await age(a.id);
    await db.query('ALTER TABLE relay_oauth_pending RENAME TO relay_pending_hidden');
    try {
      await expect(sweepLifecycle(db, 30, 'delete')).rejects.toThrow();
      expect(await auth.store.verifyAccessToken(a.access)).toBeTruthy();
      expect(await auth.store.getManagementSession(a.session)).toBeTruthy();
      expect((await db.query('SELECT 1 FROM relay_credentials WHERE owner_id=$1', [a.id])).rowCount).toBe(1);
    } finally {
      await db.query('ALTER TABLE relay_pending_hidden RENAME TO relay_oauth_pending');
    }
  });

  it.each([0, -1, 0.25, NaN, Infinity])('rejects unsafe inactivity setting %s before deletion', async days => {
    await expect(sweepLifecycle(db, days)).rejects.toThrow('positive whole');
  });
});

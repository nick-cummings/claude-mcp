import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Pool, type PoolClient } from 'pg';
import express from 'express';
import type { Server } from 'node:http';
import {
  AUTH_SCOPES, CLAUDE_SCOPE, ENROLLMENT_COOKIE, authUrls, createAuth,
  createMcpAccessVerifier, getProtectedResourceMetadata, type Auth,
} from '../src/auth/index.js';
import { RELAY_AUTH_SCHEMA_SQL } from '../src/auth/store.js';
import { CREDENTIALS_SCHEMA_SQL } from '../src/credentials/repository.js';
import type { OAuthClientInformationFull } from '@modelcontextprotocol/sdk/shared/auth.js';

const digest = (value: string) => createHash('sha256').update(value).digest('hex');

describe('canonical connection auth configuration', () => {
  it('uses one stable origin for issuer, resource and discovery', () => {
    expect(authUrls('https://claude.example')).toMatchObject({
      issuer: 'https://claude.example/api/auth', resource: 'https://claude.example/claude/mcp',
      resourceMetadata: 'https://claude.example/.well-known/oauth-protected-resource/claude/mcp',
    });
  });
  it.each(['http://claude.example', 'https://claude.example/path', 'https://user:password@claude.example',
    'https://claude.example/?secret=x', 'https://claude.example/#fragment'])('rejects noncanonical origin %s', origin => {
    expect(() => authUrls(origin)).toThrow();
  });
  it('permits loopback development', () => {
    expect(authUrls('http://127.0.0.1:5000').resource).toBe('http://127.0.0.1:5000/claude/mcp');
  });
});

// Fresh isolated schemas, synthetic credential records, zero provider calls.
// HTTP cases exercise the pinned SDK's actual PKCE and client validation.
describe.runIf(Boolean(process.env.TEST_DATABASE_URL))('durable accountless OAuth grants', { timeout: 30_000 }, () => {
  const schema = `auth_test_${randomUUID().replaceAll('-', '')}`;
  const redirectUri = 'https://chatgpt.com/connector_platform_oauth_redirect';
  const verifier = 'dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk';
  const challenge = 'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM';
  let admin: Pool;
  let database: Pool;
  let auth: Auth;
  let server: Server;
  let origin: string;

  beforeAll(async () => {
    admin = new Pool({ connectionString: process.env.TEST_DATABASE_URL });
    await admin.query(`CREATE SCHEMA ${schema}`);
    database = new Pool({ connectionString: process.env.TEST_DATABASE_URL, options: `-c search_path=${schema}` });
    await database.query(RELAY_AUTH_SCHEMA_SQL);
    await database.query(CREDENTIALS_SCHEMA_SQL);
    const app = express();
    server = app.listen(0, '127.0.0.1');
    await new Promise<void>(resolve => server.once('listening', resolve));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Missing test HTTP address');
    origin = `http://127.0.0.1:${address.port}`;
    auth = createAuth({ database, origin });
    app.use(auth.router);
  });

  afterAll(async () => {
    if (server) await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    if (database) await database.end();
    if (admin) { await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`); await admin.end(); }
  });

  async function client() {
    return auth.store.registerClient({ client_name: 'Synthetic ChatGPT client', redirect_uris: [redirectUri], token_endpoint_auth_method: 'none' });
  }
  async function start(c?: OAuthClientInformationFull, scopes = [...AUTH_SCOPES] as string[]) {
    const registered = c ?? await client();
    const pending = await auth.store.startEnrollment(registered, { redirectUri, codeChallenge: challenge, state: 'synthetic-state', scopes, resource: new URL(auth.urls.resource) });
    return { ...pending, client: registered };
  }
  async function saveSynthetic(connectionId: string, tx: PoolClient) {
    await tx.query(`INSERT INTO relay_credentials
      (owner_id,credential_version,status,encryption_key_id,ciphertext,iv,auth_tag,display_suffix,validated_at)
      VALUES ($1,$2,'ready','test-only','synthetic-ciphertext','synthetic-iv','synthetic-tag','TEST',now())`, [connectionId, randomUUID()]);
  }
  async function enrollment(c?: OAuthClientInformationFull, scopes?: string[]) {
    const p = await start(c, scopes);
    const completed = await auth.store.completeEnrollment(p.requestId, p.browserToken, saveSynthetic);
    return { ...p, ...completed, code: new URL(completed.redirectUrl).searchParams.get('code')! };
  }
  async function tokens(c?: OAuthClientInformationFull, scopes?: string[]) {
    const e = await enrollment(c, scopes);
    return { ...e, tokens: await auth.store.exchangeAuthorizationCode(e.client.client_id, e.code, redirectUri, new URL(auth.urls.resource)) };
  }
  async function tokenHttp(clientId: string, code: string, overrides: Record<string, string> = {}) {
    return fetch(auth.urls.token, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ grant_type: 'authorization_code', client_id: clientId, code, code_verifier: verifier,
        redirect_uri: redirectUri, resource: auth.urls.resource, ...overrides }), redirect: 'manual' });
  }

  it('applies additive migrations repeatedly without creating identity tables', async () => {
    await database.query(RELAY_AUTH_SCHEMA_SQL);
    await database.query(CREDENTIALS_SCHEMA_SQL);
    const result = await database.query("SELECT tablename FROM pg_tables WHERE schemaname=current_schema()");
    for (const table of ['user', 'account', 'session']) expect(result.rows.map(row => row.tablename)).not.toContain(table);
    expect(result.rows.map(row => row.tablename)).toContain('relay_connections');
  });

  it('advertises public PKCE OAuth, resource binding, and no identity scopes', async () => {
    const response = await fetch(auth.urls.authorizationMetadata);
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ issuer: auth.urls.issuer, token_endpoint_auth_methods_supported: ['none'], code_challenge_methods_supported: ['S256'] });
    for (const scope of ['openid', 'profile', 'email']) expect(auth.metadata.scopes_supported).not.toContain(scope);
    expect(await getProtectedResourceMetadata(auth)).toMatchObject({ resource: auth.urls.resource, authorization_servers: [auth.urls.issuer] });
  });

  it('registers distinct public clients without any client secrets', async () => {
    const a = await client(), b = await client();
    expect(a.client_id).not.toBe(b.client_id);
    expect(a.client_secret).toBeUndefined();
    expect(await auth.store.getClient(a.client_id)).toEqual(a);
    expect(await auth.store.getClient('missing')).toBeUndefined();
  });

  it.each(['https://x.example/cb#fragment', 'https://user:password@x.example/cb', 'http://x.example/cb', 'javascript:alert(1)'])('rejects unsafe client redirect %s', async uri => {
    await expect(auth.store.registerClient({ redirect_uris: [uri], token_endpoint_auth_method: 'none' })).rejects.toMatchObject({ errorCode: 'invalid_client_metadata' });
  });
  it('rejects unsupported client-secret authentication instead of storing secrets', async () => {
    await expect(auth.store.registerClient({ redirect_uris: [redirectUri], token_endpoint_auth_method: 'client_secret_post' })).rejects.toMatchObject({ errorCode: 'invalid_client_metadata' });
  });

  it.each(['text/html', 'application/json'])('returns a real browser redirect even with Accept %s', async accept => {
    const c = await client();
    const u = new URL(auth.urls.authorize);
    u.search = new URLSearchParams({ response_type: 'code', client_id: c.client_id, redirect_uri: redirectUri,
      code_challenge: challenge, code_challenge_method: 'S256', resource: auth.urls.resource, scope: CLAUDE_SCOPE }).toString();
    const response = await fetch(u, { redirect: 'manual', headers: { Accept: accept, 'Sec-Fetch-Mode': 'cors' } });
    expect(response.status).toBe(302);
    expect(response.headers.get('location')).toMatch(/^\/connect\?request=/);
    expect(response.headers.get('set-cookie')).toContain(`${ENROLLMENT_COOKIE}=`);
    expect(response.headers.get('set-cookie')).toContain('HttpOnly');
    expect(response.headers.get('ratelimit-limit')).toBeNull();
    expect(await response.text()).not.toContain('"redirect":true');
  });

  it('rejects an unregistered callback without redirecting to it', async () => {
    const c = await client();
    const u = new URL(auth.urls.authorize);
    u.search = new URLSearchParams({ response_type: 'code', client_id: c.client_id, redirect_uri: 'https://attacker.example/cb', code_challenge: challenge, code_challenge_method: 'S256' }).toString();
    const response = await fetch(u, { redirect: 'manual' });
    expect(response.status).toBe(400);
    expect(response.headers.get('location')).toBeNull();
  });

  it('requires enrollment proof, keeps state server side and binds CSRF to this request', async () => {
    const a = await start(), b = await start();
    const record = await auth.store.getEnrollment(a.requestId, a.browserToken);
    expect(record).toMatchObject({ clientId: a.client.client_id, resource: auth.urls.resource, redirectUri });
    expect(record?.csrfToken).not.toBe(a.browserToken);
    expect(record).not.toHaveProperty('state');
    expect(await auth.store.getEnrollment(a.requestId, b.browserToken)).toBeNull();
    expect(await auth.store.getEnrollment(a.requestId, 'invalid')).toBeNull();
  });

  it('rejects expired pending requests before key validation', async () => {
    const e = await start();
    await database.query("UPDATE relay_oauth_pending SET expires_at=now()-interval '1 second' WHERE id=$1", [e.requestId]);
    let called = false;
    await expect(auth.store.completeEnrollment(e.requestId, e.browserToken, async () => { called = true; })).rejects.toMatchObject({ errorCode: 'invalid_grant' });
    expect(called).toBe(false);
    expect(await auth.store.getEnrollment(e.requestId, e.browserToken)).toBeNull();
  });

  it('rolls back a failed key save without losing the retryable enrollment', async () => {
    const e = await start();
    let failedConnection = '';
    await expect(auth.store.completeEnrollment(e.requestId, e.browserToken, async connectionId => { failedConnection = connectionId; throw new Error('synthetic validation failure'); })).rejects.toThrow('synthetic validation failure');
    expect((await database.query('SELECT 1 FROM relay_connections WHERE id=$1', [failedConnection])).rowCount).toBe(0);
    expect(await auth.store.getEnrollment(e.requestId, e.browserToken)).not.toBeNull();
  });

  it('cannot complete enrollment without a persisted ready key', async () => {
    const e = await start();
    await expect(auth.store.completeEnrollment(e.requestId, e.browserToken, async () => {})).rejects.toMatchObject({ errorCode: 'invalid_grant' });
    expect(await auth.store.getEnrollment(e.requestId, e.browserToken)).not.toBeNull();
  });

  it('consumes an enrollment once and stores only hashes of browser/code credentials', async () => {
    const e = await enrollment();
    const callback = new URL(e.redirectUrl);
    expect(callback.searchParams.get('state')).toBe('synthetic-state');
    expect(callback.searchParams.get('iss')).toBe(auth.urls.issuer);
    expect(callback.searchParams.has('apiKey')).toBe(false);
    expect(await auth.store.getEnrollment(e.requestId, e.browserToken)).toBeNull();
    await expect(auth.store.completeEnrollment(e.requestId, e.browserToken, saveSynthetic)).rejects.toMatchObject({ errorCode: 'invalid_grant' });
    const records = await database.query('SELECT code_hash FROM relay_oauth_codes WHERE connection_id=$1', [e.connectionId]);
    expect(records.rows[0]?.code_hash).toBe(digest(e.code));
    expect(records.rows[0]?.code_hash).not.toBe(e.code);
    const session = await auth.store.getManagementSession(e.managementToken);
    expect(session?.connectionId).toBe(e.connectionId);
    expect(session?.csrfToken).not.toBe(e.managementToken);
  });

  it('allows only one concurrent completion and one key validation', async () => {
    const e = await start();
    let validations = 0;
    const save = async (connectionId: string, tx: PoolClient) => { validations++; await saveSynthetic(connectionId, tx); };
    const result = await Promise.allSettled([
      auth.store.completeEnrollment(e.requestId, e.browserToken, save), auth.store.completeEnrollment(e.requestId, e.browserToken, save),
    ]);
    expect(result.filter(item => item.status === 'fulfilled')).toHaveLength(1);
    expect(validations).toBe(1);
  });

  it('creates distinct connections for new authorizations by the same client', async () => {
    const c = await client();
    const a = await enrollment(c), b = await enrollment(c);
    expect(a.connectionId).not.toBe(b.connectionId);
    expect((await auth.store.getManagementSession(a.managementToken))?.connectionId).toBe(a.connectionId);
    expect((await auth.store.getManagementSession(b.managementToken))?.connectionId).toBe(b.connectionId);
  });

  it('cancels pending enrollment without creating a connection or grant', async () => {
    const e = await start();
    const u = new URL(await auth.store.cancelEnrollment(e.requestId, e.browserToken));
    expect(u.searchParams.get('error')).toBe('access_denied');
    expect(u.searchParams.get('state')).toBe('synthetic-state');
    expect(u.searchParams.get('iss')).toBe(auth.urls.issuer);
    expect(await auth.store.getEnrollment(e.requestId, e.browserToken)).toBeNull();
    await expect(auth.store.cancelEnrollment(e.requestId, e.browserToken)).rejects.toMatchObject({ errorCode: 'invalid_grant' });
  });

  it('rejects unsupported scope and resource before enrollment state is created', async () => {
    const c = await client();
    await expect(auth.store.startEnrollment(c, { redirectUri, codeChallenge: challenge, scopes: ['openid'] })).rejects.toMatchObject({ errorCode: 'invalid_scope' });
    await expect(auth.store.startEnrollment(c, { redirectUri, codeChallenge: challenge, resource: new URL('https://other.example/mcp') })).rejects.toMatchObject({ errorCode: 'invalid_target' });
  });

  it('enforces S256 PKCE through the real SDK token handler', async () => {
    const e = await enrollment();
    const wrong = await tokenHttp(e.client.client_id, e.code, { code_verifier: 'wrong-verifier' });
    expect(wrong.status).toBe(400);
    expect(await wrong.json()).toMatchObject({ error: 'invalid_grant' });
    const valid = await tokenHttp(e.client.client_id, e.code);
    expect(valid.status).toBe(200);
    expect(await valid.json()).toMatchObject({ token_type: 'Bearer', expires_in: 3600 });
  });

  it('binds authorization code to its client, callback and resource', async () => {
    const e = await enrollment(), other = await client();
    await expect(auth.store.challengeForAuthorizationCode(other.client_id, e.code)).rejects.toMatchObject({ errorCode: 'invalid_grant' });
    await expect(auth.store.exchangeAuthorizationCode(other.client_id, e.code, redirectUri)).rejects.toMatchObject({ errorCode: 'invalid_grant' });
    await expect(auth.store.exchangeAuthorizationCode(e.client.client_id, e.code, 'https://attacker.example/cb')).rejects.toMatchObject({ errorCode: 'invalid_grant' });
    await expect(auth.store.exchangeAuthorizationCode(e.client.client_id, e.code, redirectUri, new URL('https://other.example/mcp'))).rejects.toMatchObject({ errorCode: 'invalid_grant' });
    expect(await auth.store.challengeForAuthorizationCode(e.client.client_id, e.code)).toBe(challenge);
  });

  it('atomically consumes a code during parallel exchanges', async () => {
    const e = await enrollment();
    const result = await Promise.allSettled([
      auth.store.exchangeAuthorizationCode(e.client.client_id, e.code, redirectUri),
      auth.store.exchangeAuthorizationCode(e.client.client_id, e.code, redirectUri),
    ]);
    expect(result.filter(item => item.status === 'fulfilled')).toHaveLength(1);
    await expect(auth.store.challengeForAuthorizationCode(e.client.client_id, e.code)).rejects.toMatchObject({ errorCode: 'invalid_grant' });
  });

  it('rejects expired codes and keys removed between enrollment and exchange', async () => {
    const expired = await enrollment();
    await database.query("UPDATE relay_oauth_codes SET expires_at=now()-interval '1 second' WHERE code_hash=$1", [digest(expired.code)]);
    await expect(auth.store.exchangeAuthorizationCode(expired.client.client_id, expired.code, redirectUri)).rejects.toMatchObject({ errorCode: 'invalid_grant' });
    const e = await enrollment();
    await database.query("UPDATE relay_credentials SET status='needs_attention' WHERE owner_id=$1", [e.connectionId]);
    await expect(auth.store.exchangeAuthorizationCode(e.client.client_id, e.code, redirectUri)).rejects.toMatchObject({ errorCode: 'invalid_grant' });
  });

  it('resolves a token to exactly one connection and stores only its hash', async () => {
    const e = await tokens();
    const identity = await createMcpAccessVerifier(auth)(new Request(auth.urls.resource, { headers: { Authorization: `Bearer ${e.tokens.access_token}` } }));
    const stored = await database.query('SELECT grant_id,token_hash,expires_at FROM relay_oauth_tokens WHERE token_hash=$1', [digest(e.tokens.access_token)]);
    expect(stored.rowCount).toBe(1);
    expect(identity).toEqual({ connectionId: e.connectionId, grantId: stored.rows[0].grant_id,
      clientId: e.client.client_id, scopes: [...AUTH_SCOPES], grantStatus: expect.any(Function) });
    expect(stored.rows[0]?.token_hash).not.toBe(e.tokens.access_token);
    expect((await database.query('SELECT last_used_at FROM relay_credentials WHERE owner_id=$1', [e.connectionId])).rows[0]?.last_used_at).toBeNull();
  });

  it('returns 401 for missing, invalid, expired and refresh-as-access credentials', async () => {
    const e = await tokens();
    const verify = createMcpAccessVerifier(auth);
    for (const value of ['', 'Bearer invalid', `Bearer ${randomBytes(32).toString('base64url')}`, `Bearer ${e.tokens.refresh_token}`]) {
      await expect(verify(new Request(auth.urls.resource, { headers: { Authorization: value } }))).rejects.toMatchObject({ statusCode: 401 });
    }
    await database.query("UPDATE relay_oauth_tokens SET expires_at=now()-interval '1 second' WHERE token_hash=$1", [digest(e.tokens.access_token)]);
    await expect(verify(new Request(auth.urls.resource, { headers: { Authorization: `Bearer ${e.tokens.access_token}` } }))).rejects.toMatchObject({ statusCode: 401 });
  });

  it('returns 403 when the token lacks the Claude interaction scope', async () => {
    const e = await tokens(undefined, ['offline_access']);
    await expect(createMcpAccessVerifier(auth)(new Request(auth.urls.resource, { headers: { Authorization: `Bearer ${e.tokens.access_token}` } }))).rejects.toMatchObject({ statusCode: 403 });
  });

  it('binds the diagnostic query to a single verified grant and rejects revoked sessions', async () => {
    const first = await tokens(), other = await tokens(first.client);
    const verify = createMcpAccessVerifier(auth);
    const identity = await verify(new Request(auth.urls.resource, { headers: { Authorization: 'Bearer ' + first.tokens.access_token } }));
    const info = await auth.store.verifyAccessToken(first.tokens.access_token);
    await expect(auth.store.grantStatus(other.connectionId, String(info.extra?.grantId), info.expiresAt!)).rejects.toMatchObject({ errorCode: 'invalid_grant' });
    expect((await identity.grantStatus()).lastRefreshedAt).toBeNull();
    await auth.store.revokeConnection(first.connectionId);
    await expect(identity.grantStatus()).rejects.toMatchObject({ errorCode: 'invalid_grant' });
  });

  it('rotates refresh credentials and invalidates their grant on replay', async () => {
    const e = await tokens();
    const rotated = await auth.store.exchangeRefreshToken(e.client.client_id, e.tokens.refresh_token!);
    expect(rotated.refresh_token).not.toBe(e.tokens.refresh_token);
    expect((await auth.store.verifyAccessToken(rotated.access_token)).extra?.connectionId).toBe(e.connectionId);
    await expect(auth.store.exchangeRefreshToken(e.client.client_id, e.tokens.refresh_token!)).rejects.toMatchObject({ errorCode: 'invalid_grant' });
    await expect(auth.store.verifyAccessToken(rotated.access_token)).rejects.toMatchObject({ errorCode: 'invalid_token' });
    await expect(auth.store.exchangeRefreshToken(e.client.client_id, rotated.refresh_token!)).rejects.toMatchObject({ errorCode: 'invalid_grant' });
  });

  it('binds refresh to client/resource and prevents widening a narrowed scope', async () => {
    const e = await tokens(), other = await client();
    await expect(auth.store.exchangeRefreshToken(other.client_id, e.tokens.refresh_token!)).rejects.toMatchObject({ errorCode: 'invalid_grant' });
    await expect(auth.store.exchangeRefreshToken(e.client.client_id, e.tokens.refresh_token!, undefined, new URL('https://other.example/mcp'))).rejects.toMatchObject({ errorCode: 'invalid_grant' });
    await expect(auth.store.exchangeRefreshToken(e.client.client_id, e.tokens.refresh_token!, ['openid'])).rejects.toMatchObject({ errorCode: 'invalid_scope' });
    const narrowed = await auth.store.exchangeRefreshToken(e.client.client_id, e.tokens.refresh_token!, [CLAUDE_SCOPE]);
    expect((await auth.store.verifyAccessToken(narrowed.access_token)).scopes).toEqual([CLAUDE_SCOPE]);
    await expect(auth.store.exchangeRefreshToken(e.client.client_id, narrowed.refresh_token!, [...AUTH_SCOPES])).rejects.toMatchObject({ errorCode: 'invalid_scope' });
  });

  it('allows refresh/status while provider credentials need attention, without validating or renewing usage', async () => {
    const e = await tokens();
    await database.query("UPDATE relay_credentials SET status='needs_attention' WHERE owner_id=$1", [e.connectionId]);
    const refreshed = await auth.store.exchangeRefreshToken(e.client.client_id, e.tokens.refresh_token!);
    expect((await auth.store.verifyAccessToken(refreshed.access_token)).extra?.connectionId).toBe(e.connectionId);
    expect((await database.query('SELECT last_used_at FROM relay_credentials WHERE owner_id=$1', [e.connectionId])).rows[0]?.last_used_at).toBeNull();
  });

  it('revokes only the owning client grant and leaves its key for explicit deletion', async () => {
    const a = await tokens(), b = await tokens();
    await auth.store.revokeToken(b.client.client_id, { token: a.tokens.access_token });
    expect(await auth.store.verifyAccessToken(a.tokens.access_token)).toBeTruthy();
    await auth.store.revokeToken(a.client.client_id, { token: a.tokens.access_token });
    await expect(auth.store.verifyAccessToken(a.tokens.access_token)).rejects.toMatchObject({ errorCode: 'invalid_token' });
    expect(await auth.store.verifyAccessToken(b.tokens.access_token)).toBeTruthy();
    expect((await database.query('SELECT status FROM relay_credentials WHERE owner_id=$1', [a.connectionId])).rows[0]?.status).toBe('ready');
    await auth.store.revokeToken(a.client.client_id, { token: 'unknown' });
  });

  it('expires browser management only, without imposing a connection or refresh expiry', async () => {
    const e = await tokens();
    await database.query("UPDATE relay_management_sessions SET expires_at=now()-interval '1 second' WHERE token_hash=$1", [digest(e.managementToken)]);
    expect(await auth.store.getManagementSession(e.managementToken)).toBeNull();
    expect(await auth.store.verifyAccessToken(e.tokens.access_token)).toBeTruthy();
    expect(await auth.store.exchangeRefreshToken(e.client.client_id, e.tokens.refresh_token!)).toBeTruthy();
  });

  it('atomically deletes key material and invalidates all grants, codes and management sessions for that connection', async () => {
    const a = await tokens(), b = await tokens();
    await auth.store.revokeConnection(a.connectionId);
    expect(await auth.store.getManagementSession(a.managementToken)).toBeNull();
    await expect(auth.store.verifyAccessToken(a.tokens.access_token)).rejects.toMatchObject({ errorCode: 'invalid_token' });
    await expect(auth.store.exchangeRefreshToken(a.client.client_id, a.tokens.refresh_token!)).rejects.toMatchObject({ errorCode: 'invalid_grant' });
    const key = (await database.query('SELECT * FROM relay_credentials WHERE owner_id=$1', [a.connectionId])).rows[0];
    expect(key).toMatchObject({ status: 'missing', encryption_key_id: null, ciphertext: null, iv: null, auth_tag: null, display_suffix: null, workspace_id: null, validated_at: null, last_used_at: null });
    expect(await auth.store.verifyAccessToken(b.tokens.access_token)).toBeTruthy();
    await auth.store.revokeConnection(a.connectionId);
  });

  it('fails closed during persistence outages without mislabeling a valid token as bad', async () => {
    const unavailable = createAuth({ database: { query: async () => { throw new Error('synthetic database outage'); } } as unknown as Pool, origin });
    await expect(createMcpAccessVerifier(unavailable)(new Request(auth.urls.resource, { headers: { Authorization: `Bearer ${randomBytes(32).toString('base64url')}` } }))).rejects.toThrow('synthetic database outage');
  });
});

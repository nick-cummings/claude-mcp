import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Pool } from 'pg';
import { getMigrations } from 'better-auth/db/migration';
import { signJWT } from 'better-auth/plugins/jwt';
import {
  AUTH_SCOPES,
  CLAUDE_SCOPE,
  authUrls,
  createAuth,
  createMcpAccessVerifier,
  getProtectedResourceMetadata,
  verifySignedOAuthQuery,
  type Auth,
} from '../src/auth/index.js';

describe('canonical auth configuration', () => {
  it('uses one stable origin for issuer, MCP audience and discovery', () => {
    expect(authUrls('https://claude.example')).toMatchObject({
      issuer: 'https://claude.example/api/auth',
      resource: 'https://claude.example/claude/mcp',
      resourceMetadata: 'https://claude.example/.well-known/oauth-protected-resource/claude/mcp',
    });
  });
  it.each([
    'http://claude.example', 'https://claude.example/path',
    'https://user:password@claude.example', 'https://claude.example/?secret=x',
    'https://claude.example/#fragment',
  ])('rejects a noncanonical origin: %s', (origin) => {
    expect(() => authUrls(origin)).toThrow();
  });
  it('supports loopback development without changing the production rule', () => {
    expect(authUrls('http://127.0.0.1:5000').resource).toBe('http://127.0.0.1:5000/claude/mcp');
  });
});

// This suite runs against an isolated schema in a disposable PostgreSQL DB.
// It exercises Better Auth's real HTTP handler, persistence and OAuth state.
// No Anthropic credentials or paid provider requests are involved.
describe.runIf(Boolean(process.env.TEST_DATABASE_URL))('durable OAuth connection flow', { timeout: 30_000 }, () => {
  const origin = 'http://127.0.0.1:43151';
  const urls = authUrls(origin);
  const redirectUri = 'https://chatgpt.com/connector_platform_oauth_redirect';
  const secret = 'test-only-better-auth-secret-never-use-in-production-582714';
  // RFC 7636 Appendix B's public interoperability vector, not a live secret.
  const verifier = 'dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk';
  const challenge = 'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM';
  const schema = `auth_test_${randomUUID().replaceAll('-', '')}`;
  const usableKeys = new Set<string>();
  let admin: Pool;
  let database: Pool;
  let auth: Auth;

  beforeAll(async () => {
    admin = new Pool({ connectionString: process.env.TEST_DATABASE_URL });
    await admin.query(`CREATE SCHEMA ${schema}`);
    database = new Pool({ connectionString: process.env.TEST_DATABASE_URL, options: `-c search_path=${schema}` });
    auth = createAuth({ database, origin, secret, hasUsableKey: async (id) => usableKeys.has(id) });
    const migrations = await getMigrations(auth.options);
    await migrations.runMigrations();
    // A fresh instance seeds configured resources after schema creation.
    auth = createAuth({ database, origin, secret, hasUsableKey: async (id) => usableKeys.has(id) });
    await auth.$context;
  }, 60_000);

  afterAll(async () => {
    if (database) await database.end();
    if (admin) {
      await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
      await admin.end();
    }
  });

  class Browser {
    private cookies = new Map<string, string>();
    constructor(readonly instance: Auth = auth) {}
    async send(path: string, options: { method?: string; body?: unknown; form?: URLSearchParams; headers?: HeadersInit; noOrigin?: boolean } = {}) {
      const headers = new Headers(options.headers);
      const method = options.method ?? 'GET';
      if (!options.noOrigin) headers.set('Origin', origin);
      if (this.cookies.size) headers.set('Cookie', [...this.cookies].map(([key, value]) => `${key}=${value}`).join('; '));
      let body: string | undefined;
      if (options.form) { headers.set('Content-Type', 'application/x-www-form-urlencoded'); body = options.form.toString(); }
      else if (options.body !== undefined) { headers.set('Content-Type', 'application/json'); body = JSON.stringify(options.body); }
      const response = await this.instance.handler(new Request(new URL(path, origin), {
        method, headers, ...(body === undefined ? {} : { body }),
      }));
      for (const cookie of response.headers.getSetCookie()) {
        const [part = ''] = cookie.split(';');
        const index = part.indexOf('=');
        if (index > 0) this.cookies.set(part.slice(0, index), part.slice(index + 1));
      }
      return response;
    }
    headers() { return new Headers({ Cookie: [...this.cookies].map(([key, value]) => `${key}=${value}`).join('; '), Origin: origin }); }
  }

  async function newUser() {
    const browser = new Browser();
    const email = `auth-${randomUUID()}@example.test`;
    const response = await browser.send('/api/auth/sign-up/email', {
      method: 'POST', body: { name: 'Test account', email, password: 'test-only-password-937142' },
    });
    expect(response.status).toBe(200);
    const result = await response.json() as { user: { id: string; emailVerified: boolean } };
    return { browser, userId: result.user.id, email };
  }

  async function newClient() {
    const response = await new Browser().send('/api/auth/oauth2/register', {
      method: 'POST', noOrigin: true,
      body: {
        client_name: 'ChatGPT test client', redirect_uris: [redirectUri],
        grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'],
        token_endpoint_auth_method: 'none',
      },
    });
    expect(response.status).toBe(201);
    return await response.json() as { client_id: string; resources: string[]; scope: string };
  }

  async function authorize(browser: Browser, clientId: string, overrides: Record<string, string> = {}) {
    const query = new URLSearchParams({
      response_type: 'code', client_id: clientId, redirect_uri: redirectUri,
      scope: AUTH_SCOPES.join(' '), state: `test-state-${randomUUID()}`,
      code_challenge: challenge, code_challenge_method: 'S256', resource: urls.resource,
      ...overrides,
    });
    return browser.send(`/api/auth/oauth2/authorize?${query}`);
  }

  function location(response: Response) {
    expect(response.status).toBe(302);
    const url = response.headers.get('Location');
    expect(url).toBeTruthy();
    return new URL(url!, origin);
  }

  async function signedQuery(url: URL) {
    const params = await verifySignedOAuthQuery(auth, url.href);
    expect(params).not.toBeNull();
    return params!.toString();
  }

  async function continueSetup(browser: Browser, url: URL) {
    return browser.send('/api/auth/oauth2/continue', {
      method: 'POST', body: { postLogin: true, oauth_query: await signedQuery(url) },
    });
  }

  async function consent(browser: Browser, url: URL, accept = true) {
    return browser.send('/api/auth/oauth2/consent', {
      method: 'POST', body: { accept, oauth_query: await signedQuery(url) },
    });
  }

  async function exchange(clientId: string, code: string, additions: Record<string, string> = {}) {
    return new Browser().send('/api/auth/oauth2/token', {
      method: 'POST', noOrigin: true, form: new URLSearchParams({
        grant_type: 'authorization_code', client_id: clientId, code,
        redirect_uri: redirectUri, code_verifier: verifier, resource: urls.resource, ...additions,
      }),
    });
  }

  async function authorizeCode(scopes = AUTH_SCOPES.join(' ')) {
    const account = await newUser();
    const client = await newClient();
    usableKeys.add(account.userId);
    const consentUrl = location(await authorize(account.browser, client.client_id, { scope: scopes }));
    expect(consentUrl.pathname).toBe('/consent');
    const consentResponse = await consent(account.browser, consentUrl);
    expect(consentResponse.status).toBe(200);
    const result = await consentResponse.json() as { url: string };
    const callback = new URL(result.url);
    expect(callback.origin + callback.pathname).toBe(redirectUri);
    expect(callback.searchParams.get('iss')).toBe(urls.issuer);
    const code = callback.searchParams.get('code');
    expect(code).toBeTruthy();
    return { ...account, client, code: code!, consentUrl };
  }

  async function linkedUser(scopes = AUTH_SCOPES.join(' ')) {
    const flow = await authorizeCode(scopes);
    const response = await exchange(flow.client.client_id, flow.code);
    expect(response.status).toBe(200);
    const tokens = await response.json() as { access_token: string; refresh_token: string; id_token: string; scope: string };
    return { ...flow, tokens };
  }

  function mcpRequest(token?: string) {
    return new Request(urls.resource, { method: 'POST', headers: token ? { Authorization: `Bearer ${token}` } : {} });
  }

  it('publishes OAuth discovery with PKCE and unauthenticated DCR', async () => {
    const response = await new Browser().send('/.well-known/oauth-authorization-server/api/auth', { noOrigin: true });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      issuer: urls.issuer,
      authorization_endpoint: `${urls.issuer}/oauth2/authorize`,
      token_endpoint: `${urls.issuer}/oauth2/token`,
      registration_endpoint: `${urls.issuer}/oauth2/register`,
      code_challenge_methods_supported: ['S256'],
      authorization_response_iss_parameter_supported: true,
    });
    expect(await getProtectedResourceMetadata(auth)).toMatchObject({
      resource: urls.resource, authorization_servers: [urls.issuer], scopes_supported: [CLAUDE_SCOPE],
    });
    expect((await newClient()).resources).toEqual([urls.resource]);
  });

  it('requires sign-in and provides discovery when the MCP request is unauthenticated', async () => {
    const client = await newClient();
    expect(location(await authorize(new Browser(), client.client_id)).pathname).toBe('/sign-in');
    await expect(createMcpAccessVerifier(auth)(mcpRequest())).rejects.toMatchObject({ statusCode: 401 });
    try { await createMcpAccessVerifier(auth)(mcpRequest()); } catch (error) {
      const headers = new Headers((error as { headers: HeadersInit }).headers);
      expect(headers.get('WWW-Authenticate')).toContain(urls.resourceMetadata);
    }
  });

  it('holds a new user at key setup and then continues through consent', async () => {
    const account = await newUser();
    const client = await newClient();
    const setup = location(await authorize(account.browser, client.client_id));
    expect(setup.pathname).toBe('/account/claude-key');
    const blocked = await continueSetup(account.browser, setup);
    expect(blocked.status).toBe(200);
    expect(new URL((await blocked.json() as { url: string }).url, origin).pathname).toBe('/account/claude-key');
    usableKeys.add(account.userId);
    const ready = await continueSetup(account.browser, setup);
    expect(ready.status).toBe(200);
    expect(new URL((await ready.json() as { url: string }).url, origin).pathname).toBe('/consent');
  });

  it('does not allow direct consent to bypass missing key setup', async () => {
    const account = await newUser();
    const client = await newClient();
    const setup = location(await authorize(account.browser, client.client_id));
    const response = await consent(account.browser, setup);
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({ code: 'CLAUDE_API_KEY_REQUIRED' });
  });

  it('rechecks the key after reaching a previously cleared consent page', async () => {
    const account = await newUser();
    const client = await newClient();
    usableKeys.add(account.userId);
    const consentUrl = location(await authorize(account.browser, client.client_id));
    usableKeys.delete(account.userId);
    expect((await consent(account.browser, consentUrl)).status).toBe(403);
  });

  it('rejects a modified signed authorization query and an unbound continuation', async () => {
    const account = await newUser();
    const client = await newClient();
    const setup = location(await authorize(account.browser, client.client_id));
    const modified = new URL(setup);
    modified.searchParams.set('redirect_uri', 'https://untrusted.example/callback');
    expect(await verifySignedOAuthQuery(auth, modified.href)).toBeNull();
    const response = await account.browser.send('/api/auth/oauth2/continue', {
      method: 'POST', body: { postLogin: true, oauth_query: modified.searchParams.toString() },
    });
    expect(response.status).toBe(400);
    expect((await account.browser.send('/api/auth/oauth2/continue', { method: 'POST', body: { postLogin: true } })).status).toBe(400);
  });

  it('retains the signed transaction when a page adds its own harmless parameters', async () => {
    const account = await newUser();
    const client = await newClient();
    const setup = location(await authorize(account.browser, client.client_id));
    setup.searchParams.set('notice', 'saved');
    const query = await verifySignedOAuthQuery(auth, setup.href);
    expect(query).not.toBeNull();
    expect(query!.has('notice')).toBe(false);
  });

  it('issues audience-bound access and refresh tokens and resolves the signed-in owner', async () => {
    const flow = await linkedUser();
    expect(flow.tokens.refresh_token).toBeTruthy();
    expect(await createMcpAccessVerifier(auth)(mcpRequest(flow.tokens.access_token))).toMatchObject({
      userId: flow.userId, clientId: flow.client.client_id, scopes: expect.arrayContaining([CLAUDE_SCOPE]),
    });
  });

  it('preserves account identity, sessions and grants across a new auth instance', async () => {
    const flow = await linkedUser();
    const restarted = createAuth({ database, origin, secret, hasUsableKey: async (id) => usableKeys.has(id) });
    expect((await createMcpAccessVerifier(restarted)(mcpRequest(flow.tokens.access_token))).userId).toBe(flow.userId);
    const session = await restarted.api.getSession({ headers: flow.browser.headers() });
    expect(session?.user.id).toBe(flow.userId);
    const response = await authorize(flow.browser, flow.client.client_id);
    expect(location(response).searchParams.get('code')).toBeTruthy();
  });

  it('keeps concurrent users and their separately authorized tokens distinct', async () => {
    const [first, second] = await Promise.all([linkedUser(), linkedUser()]);
    const verify = createMcpAccessVerifier(auth);
    const identities = await Promise.all([verify(mcpRequest(first.tokens.access_token)), verify(mcpRequest(second.tokens.access_token))]);
    expect(identities.map((identity) => identity.userId)).toEqual([first.userId, second.userId]);
    expect(first.userId).not.toBe(second.userId);
  });

  it('rejects a wrong PKCE verifier, then permits the correct verifier', async () => {
    const flow = await authorizeCode();
    expect((await exchange(flow.client.client_id, flow.code, { code_verifier: 'incorrect-verifier-with-at-least-forty-three-characters' })).status).toBe(400);
    expect((await exchange(flow.client.client_id, flow.code)).status).toBe(200);
  });

  it('rejects code replay and a token request for another resource', async () => {
    const flow = await authorizeCode();
    expect((await exchange(flow.client.client_id, flow.code, { resource: 'https://other.example/mcp' })).status).toBe(400);
    expect((await exchange(flow.client.client_id, flow.code)).status).toBe(200);
    expect((await exchange(flow.client.client_id, flow.code)).status).toBe(400);
  });

  it('rejects issuance if the key was removed after the authorization code was created', async () => {
    const flow = await authorizeCode();
    usableKeys.delete(flow.userId);
    const response = await exchange(flow.client.client_id, flow.code);
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({ code: 'CLAUDE_API_KEY_REQUIRED' });
  });

  it('rotates refresh tokens, rejects reuse, and honors refresh revocation', async () => {
    const flow = await linkedUser();
    const refresh = (token: string) => new Browser().send('/api/auth/oauth2/token', {
      method: 'POST', noOrigin: true, form: new URLSearchParams({
        grant_type: 'refresh_token', client_id: flow.client.client_id,
        refresh_token: token, resource: urls.resource,
      }),
    });
    const response = await refresh(flow.tokens.refresh_token);
    expect(response.status).toBe(200);
    const rotated = await response.json() as { access_token: string; refresh_token: string };
    expect(rotated.refresh_token).not.toBe(flow.tokens.refresh_token);
    expect((await createMcpAccessVerifier(auth)(mcpRequest(rotated.access_token))).userId).toBe(flow.userId);
    expect((await refresh(flow.tokens.refresh_token)).status).toBe(400);
    const another = await linkedUser();
    expect((await new Browser().send('/api/auth/oauth2/revoke', {
      method: 'POST', noOrigin: true, form: new URLSearchParams({
        client_id: another.client.client_id, token: another.tokens.refresh_token, token_type_hint: 'refresh_token',
      }),
    })).status).toBe(200);
    const revoked = await new Browser().send('/api/auth/oauth2/token', {
      method: 'POST', noOrigin: true, form: new URLSearchParams({
        grant_type: 'refresh_token', client_id: another.client.client_id,
        refresh_token: another.tokens.refresh_token, resource: urls.resource,
      }),
    });
    expect(revoked.status).toBe(400);
    // Refresh revocation prevents minting another access token. The provider's
    // already-issued offline JWT remains valid until its normal expiration;
    // revocation is not an immediate access-token blacklist.
    expect((await createMcpAccessVerifier(auth)(mcpRequest(another.tokens.access_token))).userId).toBe(another.userId);
  });

  it('keeps an existing OAuth connection usable for status and key repair after key deletion', async () => {
    const flow = await linkedUser();
    usableKeys.delete(flow.userId);
    const response = await new Browser().send('/api/auth/oauth2/token', {
      method: 'POST', noOrigin: true, form: new URLSearchParams({
        grant_type: 'refresh_token', client_id: flow.client.client_id, refresh_token: flow.tokens.refresh_token, resource: urls.resource,
      }),
    });
    expect(response.status).toBe(200);
    const refreshed = await response.json() as { access_token: string };
    expect((await createMcpAccessVerifier(auth)(mcpRequest(refreshed.access_token))).userId).toBe(flow.userId);
    expect(location(await authorize(flow.browser, flow.client.client_id)).pathname).toBe('/account/claude-key');
  });

  it('requires the Claude permission and returns an insufficient-scope challenge', async () => {
    const flow = await linkedUser('openid profile offline_access');
    await expect(createMcpAccessVerifier(auth)(mcpRequest(flow.tokens.access_token))).rejects.toMatchObject({
      statusCode: 403, body: { error: 'insufficient_scope' },
    });
  });

  it('rejects expired, wrong-issuer, wrong-audience, wrong-type and clientless JWTs', async () => {
    const flow = await linkedUser();
    const verify = createMcpAccessVerifier(auth);
    const base = {
      iss: urls.issuer, aud: urls.resource, sub: flow.userId, azp: flow.client.client_id,
      scope: CLAUDE_SCOPE, exp: Math.floor(Date.now() / 1000) + 300,
    };
    const cases = [
      { payload: { ...base, exp: 1 }, typ: 'at+jwt' },
      { payload: { ...base, iss: 'https://wrong.example/api/auth' }, typ: 'at+jwt' },
      { payload: { ...base, aud: 'https://wrong.example/mcp' }, typ: 'at+jwt' },
      { payload: base, typ: 'JWT' },
      { payload: { ...base, azp: undefined }, typ: 'at+jwt' },
    ];
    for (const item of cases) {
      // Sign fixture claims with the established library; no test implements a
      // signing algorithm or token format itself.
      const token = await signJWT({ context: await auth.$context } as Parameters<typeof signJWT>[0], {
        payload: item.payload, header: { typ: item.typ },
      });
      await expect(verify(mcpRequest(token))).rejects.toMatchObject({ statusCode: 401 });
    }
  });

  it('checks live session state for session-bound access tokens', async () => {
    const flow = await linkedUser('openid profile claude:interact');
    const verify = createMcpAccessVerifier(auth);
    expect((await verify(mcpRequest(flow.tokens.access_token))).userId).toBe(flow.userId);
    expect((await flow.browser.send('/api/auth/sign-out', { method: 'POST', body: {} })).status).toBe(200);
    await expect(verify(mcpRequest(flow.tokens.access_token))).rejects.toMatchObject({ statusCode: 401 });
  });

  it('checks live account and OAuth client status', async () => {
    const flow = await linkedUser();
    const verify = createMcpAccessVerifier(auth);
    await database.query('UPDATE "oauthClient" SET disabled = true WHERE "clientId" = $1', [flow.client.client_id]);
    await expect(verify(mcpRequest(flow.tokens.access_token))).rejects.toMatchObject({ statusCode: 401 });
    const another = await linkedUser();
    await database.query('DELETE FROM "user" WHERE id = $1', [another.userId]);
    await expect(verify(mcpRequest(another.tokens.access_token))).rejects.toMatchObject({ statusCode: 401 });
  });

  it('keeps the first-party session JWT endpoint and internal grant checker off HTTP', async () => {
    const flow = await linkedUser();
    expect((await flow.browser.send('/api/auth/token')).status).toBe(404);
    expect((await flow.browser.send('/api/auth/claude-mcp/check-grant', {
      method: 'POST', body: { token: flow.tokens.access_token },
    })).status).toBe(404);
    expect((await flow.browser.send('/api/auth/get-session')).headers.has('set-auth-jwt')).toBe(false);
  });

  it('rejects account mutations from an untrusted browser origin', async () => {
    const response = await auth.handler(new Request(`${origin}/api/auth/sign-up/email`, {
      method: 'POST', headers: { Origin: 'https://untrusted.example', 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Test account', email: `auth-${randomUUID()}@example.test`, password: 'test-only-password-937142' }),
    }));
    expect(response.status).toBe(403);
  });

  it('denies unsupported client-credentials grants and unregistered redirect URIs', async () => {
    const client = await newClient();
    expect((await new Browser().send('/api/auth/oauth2/token', {
      method: 'POST', noOrigin: true, form: new URLSearchParams({ grant_type: 'client_credentials', client_id: client.client_id }),
    })).status).toBe(400);
    const account = await newUser();
    usableKeys.add(account.userId);
    const invalid = location(await authorize(account.browser, client.client_id, { redirect_uri: 'https://untrusted.example/callback' }));
    expect(invalid.origin).not.toBe('https://untrusted.example');
    expect(invalid.searchParams.has('code')).toBe(false);
  });
});

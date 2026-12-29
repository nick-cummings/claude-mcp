import { randomUUID } from 'node:crypto';
import type { Server } from 'node:http';
import express from 'express';
import { Pool } from 'pg';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { createApp } from '../src/app.js';
import { AUTH_SCOPES, authUrls, verifySignedOAuthQuery } from '../src/auth/index.js';
import { createRuntime, migrateDatabase, type ClaudeRuntime } from '../src/runtime.js';
import { ENCRYPTION_KEY } from './credentials-fixtures.js';

const model = { id: 'claude-http-test', type: 'model', display_name: 'Synthetic HTTP test model', max_tokens: 77777, max_input_tokens: 200000, lifecycle: 'active' };
const authSecret = 'test-only-http-auth-secret-never-use-in-production-193714';
const redirectUri = 'https://chatgpt.com/connector_platform_oauth_redirect';
// RFC 7636 Appendix B's published interoperability vector.
const verifier = 'dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk';
const challenge = 'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM';

function json(value: unknown, status = 200) {
  return new Response(JSON.stringify(value), { status, headers: { 'Content-Type': 'application/json', 'x-should-retry': 'false' } });
}

function messageStream(text: string) {
  const events = [
    { type: 'message_start', message: { id: 'msg-http-test', type: 'message', role: 'assistant', content: [], model: model.id, stop_reason: null, stop_sequence: null, usage: { input_tokens: 12, output_tokens: 0 } } },
    { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
    { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } },
    { type: 'content_block_stop', index: 0 },
    { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 9 } },
    { type: 'message_stop' },
  ];
  return new Response(events.map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(''), { headers: { 'Content-Type': 'text/event-stream' } });
}

function requestUrl(input: Parameters<typeof fetch>[0]) { return typeof input === 'string' ? input : input instanceof URL ? input.href : input.url; }

type SyntheticCredential = { label: string; workspaceId?: string; rejected?: boolean; echoKey?: boolean };
type ProviderRequest = { path: string; key: string; workspaceId: string | null; body: Record<string, unknown> | null };

/** An injected, synthetic provider. It never delegates to a network fetch. */
class SyntheticAnthropic {
  readonly credentials = new Map<string, SyntheticCredential>();
  readonly requests: ProviderRequest[] = [];
  key(label: string, options: Omit<SyntheticCredential, 'label'> = {}) {
    const key = `test-only-http-anthropic-${randomUUID()}-${label}`;
    this.credentials.set(key, { label, ...options });
    return key;
  }
  readonly fetch: typeof globalThis.fetch = async (input, init) => {
    const url = new URL(requestUrl(input));
    expect(url.origin).toBe('https://api.anthropic.com');
    expect(init?.redirect).toBe('error');
    const headers = new Headers(init?.headers);
    expect(headers.has('cookie')).toBe(false);
    expect(headers.has('origin')).toBe(false);
    const key = headers.get('authorization')?.replace(/^Bearer /, '') ?? '';
    const workspaceId = headers.get('anthropic-workspace-id');
    const body = init?.body ? JSON.parse(String(init.body)) as Record<string, unknown> : null;
    for (const knownKey of this.credentials.keys()) expect(JSON.stringify(body)).not.toContain(knownKey);
    this.requests.push({ path: url.pathname, key, workspaceId, body });
    const credential = this.credentials.get(key);
    if (!credential || credential.rejected) return json({ type: 'error', error: { type: 'authentication_error', message: `Rejected synthetic credential ${key}` } }, 401);
    if (credential.workspaceId && workspaceId !== credential.workspaceId) return json({ type: 'error', error: { type: 'invalid_request_error', message: 'This key requires the anthropic-workspace-id header.' } }, 400);
    const modelData = credential.echoKey ? { ...model, display_name: `${model.display_name} ${key}` } : model;
    if (url.pathname === '/v1/models') return json({ data: [modelData], has_more: false, first_id: model.id, last_id: model.id });
    if (url.pathname === `/v1/models/${model.id}`) return json(modelData);
    if (url.pathname === '/v1/messages') return messageStream(`Response for ${credential.label}${credential.echoKey ? ` ${key}` : ''}`);
    throw new Error(`Unexpected synthetic provider endpoint: ${url.pathname}`);
  };
}

type Tokens = { access_token: string; refresh_token: string; id_token: string };

describe.runIf(Boolean(process.env.TEST_DATABASE_URL))('account pages, OAuth and Claude MCP over HTTP', { timeout: 30_000 }, () => {
  const schema = `account_test_${randomUUID().replaceAll('-', '')}`;
  const provider = new SyntheticAnthropic();
  const responses: string[] = [];
  const clients: Client[] = [];
  let database: Pool;
  let admin: Pool;
  let server: Server;
  let origin: string;
  let runtime: ClaudeRuntime;
  let currentApp: ReturnType<typeof createApp>;

  const auditedFetch: typeof globalThis.fetch = async (input, init) => {
    // Every real network request in this suite is to its own HTTP server. All
    // requests addressed to Anthropic are handled by the injected fixture.
    expect(new URL(requestUrl(input)).origin).toBe(origin);
    const response = await globalThis.fetch(input, { ...init, redirect: 'manual' });
    responses.push(await response.clone().text());
    return response;
  };

  function makeRuntime(pool = database) {
    return createRuntime({ database: pool, origin, authSecret, activeKeyId: 'test-v1', encryptionKeys: { 'test-v1': ENCRYPTION_KEY }, fetch: provider.fetch });
  }

  beforeAll(async () => {
    admin = new Pool({ connectionString: process.env.TEST_DATABASE_URL });
    await admin.query(`CREATE SCHEMA ${schema}`);
    database = new Pool({ connectionString: process.env.TEST_DATABASE_URL, options: `-c search_path=${schema}` });
    // Bind first so the actual HTTP origin is also the canonical OAuth issuer.
    // The mutable dispatch allows a fresh runtime to use the same external URL.
    const dispatch = express();
    dispatch.use((req, res, next) => currentApp(req, res, next));
    server = dispatch.listen(0, '127.0.0.1');
    await new Promise<void>(resolve => server.once('listening', resolve));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Missing HTTP test address');
    origin = `http://127.0.0.1:${address.port}`;
    await migrateDatabase(makeRuntime(), database);
    runtime = makeRuntime();
    await runtime.auth.$context;
    currentApp = createApp({ publicMode: true, publicOrigin: origin, claude: runtime });
  }, 60_000);

  afterEach(async () => {
    for (const client of clients.splice(0)) await client.close();
    vi.unstubAllEnvs();
  });

  afterAll(async () => {
    if (server) await new Promise<void>((resolve, reject) => { server.closeAllConnections(); server.close(error => error ? reject(error) : resolve()); });
    if (database) await database.end();
    if (admin) { await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`); await admin.end(); }
  });

  class Browser {
    private readonly cookies = new Map<string, string>();
    async send(path: string, options: { method?: string; body?: unknown; raw?: string; form?: URLSearchParams; headers?: HeadersInit; noOrigin?: boolean } = {}) {
      const headers = new Headers(options.headers);
      // Browser navigations request HTML and do not carry Fetch's cors mode.
      if (!headers.has('Accept')) headers.set('Accept', !options.method || options.method === 'GET' ? 'text/html' : 'application/json');
      if (!options.noOrigin && !headers.has('Origin')) headers.set('Origin', origin);
      if (this.cookies.size) headers.set('Cookie', [...this.cookies].map(([key, value]) => `${key}=${value}`).join('; '));
      let body: string | undefined = options.raw;
      if (options.form) { headers.set('Content-Type', 'application/x-www-form-urlencoded'); body = options.form.toString(); }
      else if (options.body !== undefined) { headers.set('Content-Type', 'application/json'); body = JSON.stringify(options.body); }
      const response = await auditedFetch(new URL(path, origin), {
        method: options.method ?? 'GET', headers,
        mode: !options.method || options.method === 'GET' ? 'same-origin' : 'cors',
        ...(body === undefined ? {} : { body }),
      });
      for (const cookie of response.headers.getSetCookie()) {
        const [part = ''] = cookie.split(';');
        const separator = part.indexOf('=');
        if (separator > 0) {
          const name = part.slice(0, separator);
          const value = part.slice(separator + 1);
          if (/Max-Age=0(?:;|$)/i.test(cookie) || !value) this.cookies.delete(name);
          else this.cookies.set(name, value);
        }
      }
      return response;
    }
  }

  async function newClient() {
    const response = await new Browser().send('/api/auth/oauth2/register', {
      method: 'POST', noOrigin: true,
      body: { client_name: 'ChatGPT HTTP integration fixture', redirect_uris: [redirectUri], grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'], token_endpoint_auth_method: 'none' },
    });
    expect(response.status).toBe(201);
    return await response.json() as { client_id: string };
  }

  function authorizePath(clientId: string) {
    return `/api/auth/oauth2/authorize?${new URLSearchParams({
      response_type: 'code', client_id: clientId, redirect_uri: redirectUri,
      scope: AUTH_SCOPES.join(' '), resource: authUrls(origin).resource,
      code_challenge: challenge, code_challenge_method: 'S256', state: `state-${randomUUID()}`,
    })}`;
  }

  function redirect(response: Response) {
    expect(response.status).toBe(302);
    const location = response.headers.get('Location');
    expect(location).toBeTruthy();
    return new URL(location!, origin);
  }

  async function signedQuery(url: URL) {
    const query = await verifySignedOAuthQuery(runtime.auth, url.href);
    expect(query).not.toBeNull();
    return query!.toString();
  }

  async function firstTimeAccount() {
    const browser = new Browser();
    const client = await newClient();
    const signIn = redirect(await browser.send(authorizePath(client.client_id)));
    expect(signIn.pathname).toBe('/sign-in');
    const page = await browser.send(signIn.href);
    expect(page.status).toBe(200);
    expect((await page.text())).toContain('Create account');
    const email = `http-${randomUUID()}@example.test`;
    const signup = await browser.send('/api/auth/sign-up/email', {
      method: 'POST', body: { name: 'HTTP account', email, password: 'test-only-HTTP-password-732314', oauth_query: await signedQuery(signIn) },
    });
    expect(signup.status).toBe(200);
    const result = await signup.json() as { redirect: boolean; url: string; user?: { id: string } };
    expect(result.redirect).toBe(true);
    const setup = new URL(result.url, origin);
    expect(setup.pathname).toBe('/account/claude-key');
    const session = await browser.send('/api/auth/get-session');
    expect(session.status).toBe(200);
    const sessionData = await session.json() as { user: { id: string } };
    return { browser, client, setup, email, userId: sessionData.user.id };
  }

  async function saveKey(browser: Browser, apiKey: string, workspaceId?: string) {
    return browser.send('/api/account/claude-key', { method: 'PUT', body: { apiKey, ...(workspaceId ? { workspaceId } : {}) } });
  }

  async function exchangeCode(clientId: string, code: string) {
    const response = await new Browser().send('/api/auth/oauth2/token', {
      method: 'POST', noOrigin: true, form: new URLSearchParams({ grant_type: 'authorization_code', client_id: clientId, code, redirect_uri: redirectUri, code_verifier: verifier, resource: authUrls(origin).resource }),
    });
    expect(response.status).toBe(200);
    return await response.json() as Tokens;
  }

  async function linkedAccount(label: string, options: Omit<SyntheticCredential, 'label'> = {}) {
    const account = await firstTimeAccount();
    const key = provider.key(label, options);
    const saved = await saveKey(account.browser, key, options.workspaceId);
    expect(saved.status).toBe(200);
    expect(await saved.json()).toMatchObject({ credential: { configured: true, status: 'ready', displaySuffix: key.slice(-4) } });
    const continued = await account.browser.send('/api/auth/oauth2/continue', {
      method: 'POST', body: { postLogin: true, oauth_query: await signedQuery(account.setup) },
    });
    expect(continued.status).toBe(200);
    const consent = new URL((await continued.json() as { url: string }).url, origin);
    expect(consent.pathname).toBe('/consent');
    expect((await account.browser.send(consent.href)).status).toBe(200);
    const accepted = await account.browser.send('/api/auth/oauth2/consent', {
      method: 'POST', body: { accept: true, oauth_query: await signedQuery(consent) },
    });
    expect(accepted.status).toBe(200);
    const callback = new URL((await accepted.json() as { url: string }).url);
    expect(callback.origin + callback.pathname).toBe(redirectUri);
    expect(callback.searchParams.get('iss')).toBe(authUrls(origin).issuer);
    const code = callback.searchParams.get('code');
    expect(code).toBeTruthy();
    return { ...account, key, tokens: await exchangeCode(account.client.client_id, code!) };
  }

  async function connectMcp(token?: string, path = '/claude/mcp') {
    const client = new Client({ name: 'account-http-integration-fixture', version: '1.0.0' });
    const transport = new StreamableHTTPClientTransport(new URL(path, origin), {
      fetch: auditedFetch,
      ...(token ? { requestInit: { headers: { Authorization: `Bearer ${token}` } } } : {}),
    });
    await client.connect(transport);
    clients.push(client);
    return client;
  }

  async function ask(client: Client, text = 'Review this synthetic organizer description.') {
    return client.callTool({ name: 'ask_claude', arguments: { model: model.id, messages: [{ role: 'user', content: text }] } });
  }

  async function refresh(account: Awaited<ReturnType<typeof linkedAccount>>) {
    const response = await new Browser().send('/api/auth/oauth2/token', {
      method: 'POST', noOrigin: true, form: new URLSearchParams({ grant_type: 'refresh_token', client_id: account.client.client_id, refresh_token: account.tokens.refresh_token, resource: authUrls(origin).resource }),
    });
    expect(response.status).toBe(200);
    return await response.json() as Tokens;
  }

  it('discovers the protected endpoint while preserving the unauthenticated public probe', async () => {
    const anonymous = await auditedFetch(`${origin}/claude/mcp`, { method: 'POST' });
    expect(anonymous.status).toBe(401);
    expect(anonymous.headers.get('WWW-Authenticate')).toContain(authUrls(origin).resourceMetadata);
    const resource = await auditedFetch(authUrls(origin).resourceMetadata);
    expect(resource.status).toBe(200);
    expect(await resource.json()).toMatchObject({ resource: `${origin}/claude/mcp`, authorization_servers: [`${origin}/api/auth`] });
    const authorization = await auditedFetch(authUrls(origin).authorizationMetadata);
    expect(authorization.status).toBe(200);
    expect(await authorization.json()).toMatchObject({ issuer: `${origin}/api/auth`, code_challenge_methods_supported: ['S256'] });
    const probe = await connectMcp(undefined, '/mcp');
    expect((await probe.listTools()).tools.map(tool => tool.name)).toContain('inspect_file');
    expect((await probe.callTool({ name: 'ping', arguments: {} })).isError).not.toBe(true);
    expect(provider.requests).toHaveLength(0);
  });

  it('completes anonymous-first signup, key setup, consent, PKCE exchange and MCP requests', async () => {
    const account = await linkedAccount('first-user');
    const beforeInference = provider.requests.filter(request => request.key === account.key);
    expect(beforeInference.map(request => request.path)).toEqual(['/v1/models']);
    const client = await connectMcp(account.tokens.access_token);
    const { tools } = await client.listTools();
    expect(tools.map(tool => tool.name)).toEqual(['get_connection_status', 'list_claude_models', 'ask_claude']);
    expect(await client.callTool({ name: 'get_connection_status', arguments: {} })).toMatchObject({ structuredContent: { connected: true, credential: { configured: true, status: 'ready', displaySuffix: account.key.slice(-4) } } });
    expect(await client.callTool({ name: 'list_claude_models', arguments: {} })).toMatchObject({ structuredContent: { models: [{ id: model.id, maxTokens: model.max_tokens }] } });
    expect(await ask(client)).toMatchObject({ structuredContent: { text: 'Response for first-user', stop_reason: 'end_turn', usage: { inputTokens: 12, outputTokens: 9 } } });
    expect(provider.requests.find(request => request.key === account.key && request.path === '/v1/messages')?.body?.max_tokens).toBe(model.max_tokens);
  });

  it('requires usable key setup even when a signed-in browser calls continue or consent directly', async () => {
    const account = await firstTimeAccount();
    const before = provider.requests.length;
    const page = await account.browser.send(account.setup.href);
    expect(page.status).toBe(200);
    expect(await page.text()).toContain('No Claude API key saved.');
    const continued = await account.browser.send('/api/auth/oauth2/continue', { method: 'POST', body: { postLogin: true, oauth_query: await signedQuery(account.setup) } });
    expect(continued.status).toBe(200);
    expect(new URL((await continued.json() as { url: string }).url, origin).pathname).toBe('/account/claude-key');
    const consent = await account.browser.send('/api/auth/oauth2/consent', { method: 'POST', body: { accept: true, oauth_query: await signedQuery(account.setup) } });
    expect(consent.status).toBe(403);
    expect(await consent.json()).toMatchObject({ code: 'CLAUDE_API_KEY_REQUIRED' });
    expect(provider.requests).toHaveLength(before);
  });

  it('routes parallel authenticated users through their own keys and workspace contexts', async () => {
    const [first, second] = await Promise.all([
      linkedAccount('parallel-A', { workspaceId: 'workspace-HTTP-A' }),
      linkedAccount('parallel-B', { workspaceId: 'workspace-HTTP-B' }),
    ]);
    const [a, b] = await Promise.all([connectMcp(first.tokens.access_token), connectMcp(second.tokens.access_token)]);
    const [aReply, bReply] = await Promise.all([ask(a, 'Question A'), ask(b, 'Question B')]);
    expect(aReply).toMatchObject({ structuredContent: { text: 'Response for parallel-A' } });
    expect(bReply).toMatchObject({ structuredContent: { text: 'Response for parallel-B' } });
    expect(provider.requests.filter(request => request.path === '/v1/messages' && [first.key, second.key].includes(request.key))).toEqual(expect.arrayContaining([
      expect.objectContaining({ key: first.key, workspaceId: 'workspace-HTTP-A', body: expect.objectContaining({ messages: [{ role: 'user', content: 'Question A' }] }) }),
      expect.objectContaining({ key: second.key, workspaceId: 'workspace-HTTP-B', body: expect.objectContaining({ messages: [{ role: 'user', content: 'Question B' }] }) }),
    ]));
    const selected = await first.browser.send(`/api/account?ownerId=${second.userId}`);
    expect(await selected.json()).toMatchObject({ credential: { displaySuffix: first.key.slice(-4), workspaceId: 'workspace-HTTP-A' } });
  });

  it('rejects caller-selected owners and key fields at HTTP and MCP boundaries', async () => {
    const account = await linkedAccount('selector-test');
    const client = await connectMcp(account.tokens.access_token);
    const foreign = provider.key('foreign-key');
    const before = provider.requests.length;
    expect((await account.browser.send('/api/account/claude-key', { method: 'PUT', body: { apiKey: foreign, ownerId: 'another-user' } })).status).toBe(400);
    expect((await account.browser.send('/api/account/claude-key', { method: 'DELETE', body: { ownerId: 'another-user' } })).status).toBe(400);
    const status = await client.callTool({ name: 'get_connection_status', arguments: { ownerId: 'another-user' } });
    expect(status.isError).toBe(true);
    const injected = await client.callTool({ name: 'ask_claude', arguments: { model: model.id, messages: [{ role: 'user', content: 'Question' }], apiKey: foreign, ownerId: 'another-user' } });
    expect(injected.isError).toBe(true);
    expect(JSON.stringify(injected)).not.toContain(foreign);
    expect(provider.requests).toHaveLength(before);
    expect(await ask(client)).toMatchObject({ structuredContent: { text: 'Response for selector-test' } });
  });

  it('requires a session, same-origin requests and JSON for every key mutation', async () => {
    const account = await linkedAccount('csrf-test');
    const foreign = provider.key('csrf-replacement');
    const before = provider.requests.length;
    expect((await new Browser().send('/api/account/claude-key', { method: 'PUT', body: { apiKey: foreign } })).status).toBe(401);
    expect((await account.browser.send('/api/account/claude-key', { method: 'PUT', noOrigin: true, body: { apiKey: foreign } })).status).toBe(403);
    expect((await account.browser.send('/api/account/claude-key', { method: 'PUT', headers: { Origin: 'https://untrusted.example' }, body: { apiKey: foreign } })).status).toBe(403);
    expect((await account.browser.send('/api/account/claude-key', { method: 'PUT', headers: { 'Content-Type': 'text/plain' }, raw: JSON.stringify({ apiKey: foreign }) })).status).toBe(415);
    expect((await account.browser.send('/api/account/claude-key', { method: 'DELETE', headers: { 'Content-Type': 'application/json' } })).status).toBe(415);
    expect((await account.browser.send('/api/account/claude-key', { method: 'PUT', headers: { 'Content-Type': 'application/json' }, raw: `{"apiKey":"${foreign}",` })).status).toBe(400);
    expect(provider.requests).toHaveLength(before);
    expect((await new Browser().send('/api/account', { headers: { Authorization: `Bearer ${account.tokens.access_token}` } })).status).toBe(401);
  });

  it('preserves the old key after a failed replacement, then replaces it atomically', async () => {
    const account = await linkedAccount('original-key');
    const client = await connectMcp(account.tokens.access_token);
    const rejected = provider.key('rejected-key', { rejected: true });
    const failed = await saveKey(account.browser, rejected);
    expect(failed.status).toBe(422);
    expect(await failed.json()).toMatchObject({ error: 'CLAUDE_KEY_INVALID' });
    expect(await ask(client)).toMatchObject({ structuredContent: { text: 'Response for original-key' } });
    const replacement = provider.key('replacement-key');
    expect((await saveKey(account.browser, replacement)).status).toBe(200);
    expect(await ask(client)).toMatchObject({ structuredContent: { text: 'Response for replacement-key' } });
    expect(await client.callTool({ name: 'get_connection_status', arguments: {} })).toMatchObject({ structuredContent: { credential: { displaySuffix: replacement.slice(-4) } } });
  });

  it('deletes stored material, blocks new Claude calls and permits refresh plus key repair', async () => {
    const account = await linkedAccount('delete-test');
    const client = await connectMcp(account.tokens.access_token);
    const deleted = await account.browser.send('/api/account/claude-key', { method: 'DELETE', body: {} });
    expect(deleted.status).toBe(200);
    expect(await deleted.json()).toMatchObject({ credential: { configured: false, status: 'missing' } });
    const row = (await database.query('SELECT * FROM claude_credentials WHERE owner_id = $1', [account.userId])).rows[0];
    expect(row).toMatchObject({ status: 'missing', ciphertext: null, encryption_key_id: null, iv: null, auth_tag: null, display_suffix: null, workspace_id: null });
    const before = provider.requests.length;
    expect(await client.callTool({ name: 'get_connection_status', arguments: {} })).toMatchObject({ structuredContent: { connected: true, credential: { status: 'missing' } } });
    expect(await ask(client)).toMatchObject({ isError: true, structuredContent: { error: 'CLAUDE_KEY_REQUIRED' } });
    expect(provider.requests).toHaveLength(before);
    const refreshed = await refresh(account);
    const repairedClient = await connectMcp(refreshed.access_token);
    expect(await repairedClient.callTool({ name: 'get_connection_status', arguments: {} })).toMatchObject({ structuredContent: { connected: true, credential: { status: 'missing' } } });
    const replacement = provider.key('repaired-key');
    expect((await saveKey(account.browser, replacement)).status).toBe(200);
    expect(await ask(repairedClient)).toMatchObject({ structuredContent: { text: 'Response for repaired-key' } });
  });

  it('keeps provider revocation distinct from MCP authentication and supports repair', async () => {
    const account = await linkedAccount('provider-revoked');
    const client = await connectMcp(account.tokens.access_token);
    provider.credentials.get(account.key)!.rejected = true;
    expect(await client.callTool({ name: 'list_claude_models', arguments: {} })).toMatchObject({ isError: true, structuredContent: { error: 'CLAUDE_KEY_INVALID' } });
    expect(await client.callTool({ name: 'get_connection_status', arguments: {} })).toMatchObject({ structuredContent: { connected: true, credential: { status: 'needs_attention' } } });
    expect((await account.browser.send('/api/account')).status).toBe(200);
    const refreshed = await refresh(account);
    expect((await connectMcp(refreshed.access_token)).getServerVersion()?.name).toBe('claude-mcp');
    const replacement = provider.key('provider-repaired');
    expect((await saveKey(account.browser, replacement)).status).toBe(200);
    expect(await ask(client)).toMatchObject({ structuredContent: { text: 'Response for provider-repaired' } });
  });

  it('restores encrypted credentials, account cookies and OAuth tokens in a fresh runtime', async () => {
    const account = await linkedAccount('persistent-key', { workspaceId: 'workspace-persisted' });
    const before = provider.requests.length;
    runtime = makeRuntime();
    await runtime.auth.$context;
    currentApp = createApp({ publicMode: true, publicOrigin: origin, claude: runtime });
    const page = await account.browser.send('/account/claude-key');
    expect(page.status).toBe(200);
    expect(await page.text()).toContain('workspace-persisted');
    expect(provider.requests).toHaveLength(before);
    const client = await connectMcp(account.tokens.access_token);
    expect(await ask(client)).toMatchObject({ structuredContent: { text: 'Response for persistent-key' } });
    const renewed = await refresh(account);
    expect(renewed.access_token).toBeTruthy();
  });

  it('signs out the browser session and keeps API keys out of logout responses', async () => {
    const account = await linkedAccount('logout-key');
    const logout = await account.browser.send('/api/auth/sign-out', { method: 'POST', body: {} });
    expect(logout.status).toBe(200);
    expect(logout.headers.getSetCookie().some(cookie => /Max-Age=0/i.test(cookie))).toBe(true);
    expect((await account.browser.send('/api/account')).status).toBe(401);
    expect(redirect(await account.browser.send('/account/claude-key')).pathname).toBe('/sign-in');
    expect((await saveKey(account.browser, provider.key('logged-out-replacement'))).status).toBe(401);
  });

  it('redacts unexpected provider echoes and returns only masked credential metadata', async () => {
    const account = await linkedAccount('redaction-key', { echoKey: true });
    const client = await connectMcp(account.tokens.access_token);
    const models = await client.callTool({ name: 'list_claude_models', arguments: {} });
    expect(JSON.stringify(models)).toContain('[REDACTED]');
    expect(JSON.stringify(models)).not.toContain(account.key);
    const answer = await ask(client);
    expect(answer).toMatchObject({ structuredContent: { text: 'Response for redaction-key [REDACTED]' } });
    const page = await account.browser.send('/account/claude-key');
    expect(page.headers.get('Referrer-Policy')).toBe('no-referrer');
    expect(page.headers.get('Content-Security-Policy')).toContain("frame-ancestors 'none'");
    expect(page.headers.get('Cache-Control')).toBe('no-store');
    expect(await page.text()).not.toContain(account.key);
    const stored = JSON.stringify((await database.query('SELECT row_to_json(c) AS credential FROM claude_credentials c')).rows);
    for (const key of provider.credentials.keys()) {
      expect(stored).not.toContain(key);
      expect(responses.join('\n')).not.toContain(key);
    }
  });

  it('reports database unavailability as a service problem without demanding OAuth reconnect', async () => {
    const account = await linkedAccount('database-fault');
    const unavailable = new Pool({ connectionString: process.env.TEST_DATABASE_URL, options: `-c search_path=${schema}` });
    const previous = currentApp;
    try {
      const brokenRuntime = makeRuntime(unavailable);
      await brokenRuntime.auth.$context;
      currentApp = createApp({ publicMode: true, publicOrigin: origin, claude: brokenRuntime });
      await unavailable.end();
      const response = await auditedFetch(`${origin}/claude/mcp`, { method: 'POST', headers: { Authorization: `Bearer ${account.tokens.access_token}`, 'Content-Type': 'application/json' }, body: '{}' });
      expect(response.status).toBe(503);
      expect(response.headers.has('WWW-Authenticate')).toBe(false);
      expect(await response.json()).toMatchObject({ error: 'AUTH_SERVICE_UNAVAILABLE' });
    } finally { currentApp = previous; }
  });
});

describe('incomplete operator configuration', () => {
  const servers: Server[] = [];
  afterEach(async () => {
    vi.unstubAllEnvs();
    for (const server of servers.splice(0)) await new Promise<void>((resolve, reject) => { server.closeAllConnections(); server.close(error => error ? reject(error) : resolve()); });
  });

  it.each(['partial', 'malformed'])('keeps the public probe available when account configuration is %s', async (kind) => {
    for (const name of ['DATABASE_URL', 'BETTER_AUTH_URL', 'BETTER_AUTH_SECRET', 'CREDENTIAL_ENCRYPTION_KEYS', 'CREDENTIAL_ENCRYPTION_KEY_ID']) vi.stubEnv(name, undefined);
    vi.stubEnv('PROBE_PUBLIC_MODE', 'true');
    vi.stubEnv('DATABASE_URL', 'postgresql://postgres:synthetic@127.0.0.1:1/unreachable');
    if (kind === 'malformed') {
      vi.stubEnv('BETTER_AUTH_URL', 'https://synthetic.example');
      vi.stubEnv('BETTER_AUTH_SECRET', authSecret);
      vi.stubEnv('CREDENTIAL_ENCRYPTION_KEY_ID', 'test-v1');
      vi.stubEnv('CREDENTIAL_ENCRYPTION_KEYS', 'not-json');
    }
    vi.resetModules();
    const { default: defaultApp } = await import('../src/app.js');
    const server = defaultApp.listen(0, '127.0.0.1');
    servers.push(server);
    await new Promise<void>(resolve => server.once('listening', resolve));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Missing test address');
    const origin = `http://127.0.0.1:${address.port}`;
    expect(await (await fetch(`${origin}/healthz`)).json()).toMatchObject({ claude_configured: false, claude_configuration_error: true });
    expect((await fetch(`${origin}/claude/mcp`, { method: 'POST' })).status).toBe(503);
    const client = new Client({ name: 'partial-config-fixture', version: '1.0.0' });
    try {
      await client.connect(new StreamableHTTPClientTransport(new URL('/mcp', origin)));
      expect((await client.callTool({ name: 'ping', arguments: {} })).isError).not.toBe(true);
    } finally { await client.close(); }
  });
});

import { randomUUID } from 'node:crypto';
import type { Server } from 'node:http';
import express from 'express';
import { Pool } from 'pg';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { createApp } from '../src/app.js';
import { AUTH_SCOPES, authUrls } from '../src/auth/index.js';
import { createRuntime, migrateDatabase, type ClaudeRuntime } from '../src/runtime.js';
import { ENCRYPTION_KEY } from './credentials-fixtures.js';

const model = { id: 'claude-http-test', type: 'model', display_name: 'Synthetic HTTP model', max_tokens: 77777, max_input_tokens: 200000, lifecycle: 'active' };
const redirectUri = 'https://chatgpt.com/connector_platform_oauth_redirect';
// Published RFC 7636 interoperability vector; never a live credential.
const verifier = 'dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk';
const challenge = 'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM';
function json(value: unknown, status = 200) { return new Response(JSON.stringify(value), { status, headers: { 'Content-Type': 'application/json', 'x-should-retry': 'false' } }); }
function requestUrl(input: Parameters<typeof fetch>[0]) { return typeof input === 'string' ? input : input instanceof URL ? input.href : input.url; }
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
type SyntheticCredential = { label: string; workspaceId?: string; rejected?: boolean; echoKey?: boolean };
class SyntheticAnthropic {
  readonly credentials = new Map<string, SyntheticCredential>();
  readonly requests: { path: string; key: string; workspaceId: string | null; body: Record<string, unknown> | null }[] = [];
  key(label: string, options: Omit<SyntheticCredential, 'label'> = {}) {
    const key = `synthetic-http-${randomUUID()}-${label}`;
    this.credentials.set(key, { label, ...options });
    return key;
  }
  readonly fetch: typeof globalThis.fetch = async (input, init) => {
    const url = new URL(requestUrl(input));
    expect(url.origin).toBe('https://api.anthropic.com');
    expect(init?.redirect).toBe('error');
    const headers = new Headers(init?.headers);
    expect(headers.has('cookie')).toBe(false);
    const key = headers.get('authorization')?.replace(/^Bearer /, '') ?? '';
    const workspaceId = headers.get('anthropic-workspace-id');
    const body = init?.body ? JSON.parse(String(init.body)) as Record<string, unknown> : null;
    for (const known of this.credentials.keys()) expect(JSON.stringify(body)).not.toContain(known);
    this.requests.push({ path: url.pathname, key, workspaceId, body });
    const credential = this.credentials.get(key);
    if (!credential || credential.rejected) return json({ error: { type: 'authentication_error', message: `Rejected ${key}` } }, 401);
    if (credential.workspaceId && workspaceId !== credential.workspaceId) return json({ error: { type: 'invalid_request_error', message: 'This key requires the anthropic-workspace-id header.' } }, 400);
    const data = credential.echoKey ? { ...model, display_name: `${model.display_name} ${key}` } : model;
    if (url.pathname === '/v1/models') return json({ data: [data], has_more: false, first_id: model.id, last_id: model.id });
    if (url.pathname === `/v1/models/${model.id}`) return json(data);
    if (url.pathname === '/v1/messages') return messageStream(`Response for ${credential.label}${credential.echoKey ? ` ${key}` : ''}`);
    throw new Error(`Unexpected synthetic endpoint: ${url.pathname}`);
  };
}
type Tokens = { access_token: string; refresh_token: string; token_type: string; scope: string };

describe.runIf(Boolean(process.env.TEST_DATABASE_URL))('connection-only OAuth and Claude MCP over real HTTP/PostgreSQL', { timeout: 30_000 }, () => {
  const schema = `relay_http_${randomUUID().replaceAll('-', '')}`;
  const provider = new SyntheticAnthropic();
  const responses: string[] = [];
  const clients: Client[] = [];
  let admin: Pool, database: Pool, server: Server, origin: string, runtime: ClaudeRuntime;
  let currentApp: ReturnType<typeof createApp>;
  const auditedFetch: typeof globalThis.fetch = async (input, init) => {
    // Only loopback network calls. Anthropic transport above never performs I/O.
    expect(new URL(requestUrl(input)).origin).toBe(origin);
    const response = await globalThis.fetch(input, { ...init, redirect: 'manual' });
    responses.push(await response.clone().text());
    return response;
  };
  const makeRuntime = (pool = database) => createRuntime({ database: pool, origin, activeKeyId: 'test-v1', encryptionKeys: { 'test-v1': ENCRYPTION_KEY }, fetch: provider.fetch });
  beforeAll(async () => {
    admin = new Pool({ connectionString: process.env.TEST_DATABASE_URL });
    await admin.query(`CREATE SCHEMA ${schema}`);
    database = new Pool({ connectionString: process.env.TEST_DATABASE_URL, options: `-c search_path=${schema}` });
    const dispatch = express();
    dispatch.use((req, res, next) => currentApp(req, res, next));
    server = dispatch.listen(0, '127.0.0.1');
    await new Promise<void>(resolve => server.once('listening', resolve));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('No local server');
    origin = `http://127.0.0.1:${address.port}`;
    runtime = makeRuntime();
    await migrateDatabase(runtime, database);
    // Idempotency, with only synthetic local data.
    await migrateDatabase(runtime, database);
    currentApp = createApp({ publicMode: true, publicOrigin: origin, claude: runtime });
  });
  afterEach(async () => { for (const client of clients.splice(0)) await client.close(); });
  afterAll(async () => {
    if (server) await new Promise<void>((resolve, reject) => { server.closeAllConnections(); server.close(error => error ? reject(error) : resolve()); });
    if (database) await database.end();
    if (admin) { await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`); await admin.end(); }
  });

  class Browser {
    private cookies = new Map<string, string>();
    async send(path: string, options: { method?: string; body?: unknown; raw?: string; form?: URLSearchParams; headers?: HeadersInit; noOrigin?: boolean } = {}) {
      const headers = new Headers(options.headers);
      const method = options.method ?? 'GET';
      if (!headers.has('Accept')) headers.set('Accept', method === 'GET' ? 'text/html' : 'application/json');
      if (!options.noOrigin && !headers.has('Origin')) headers.set('Origin', origin);
      if (this.cookies.size) headers.set('Cookie', [...this.cookies].map(([name, value]) => `${name}=${value}`).join('; '));
      let body = options.raw;
      if (options.form) { headers.set('Content-Type', 'application/x-www-form-urlencoded'); body = options.form.toString(); }
      else if (options.body !== undefined) { headers.set('Content-Type', 'application/json'); body = JSON.stringify(options.body); }
      const response = await auditedFetch(new URL(path, origin), { method, headers, ...(body === undefined ? {} : { body }) });
      for (const cookie of response.headers.getSetCookie()) {
        const part = cookie.split(';')[0] ?? '';
        const index = part.indexOf('=');
        if (index > 0) {
          const name = part.slice(0, index), value = part.slice(index + 1);
          if (/Max-Age=0(?:;|$)/i.test(cookie) || !value) this.cookies.delete(name); else this.cookies.set(name, value);
        }
      }
      return response;
    }
  }
  async function registerClient() {
    const response = await new Browser().send('/api/auth/oauth2/register', { method: 'POST', noOrigin: true, body: { client_name: 'Synthetic ChatGPT test', redirect_uris: [redirectUri], grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'], token_endpoint_auth_method: 'none' } });
    expect(response.status).toBe(201);
    return await response.json() as { client_id: string };
  }
  function authorizePath(clientId: string, overrides: Record<string, string> = {}) {
    return `/api/auth/oauth2/authorize?${new URLSearchParams({ response_type: 'code', client_id: clientId, redirect_uri: redirectUri, scope: AUTH_SCOPES.join(' '), resource: authUrls(origin).resource, code_challenge: challenge, code_challenge_method: 'S256', state: `synthetic-state-${randomUUID()}`, ...overrides })}`;
  }
  async function begin(headers?: HeadersInit, browser = new Browser()) {
    const client = await registerClient();
    const authorize = authorizePath(client.client_id);
    const response = await browser.send(authorize, headers ? { headers } : {});
    expect(response.status).toBe(302);
    const setup = new URL(response.headers.get('Location')!, origin);
    expect(setup.pathname).toBe('/connect');
    const page = await browser.send(setup.href, headers ? { headers } : {});
    expect(page.status).toBe(200);
    expect(page.headers.get('Content-Type')).toContain('text/html');
    const html = await page.text();
    const input = (name: string) => html.match(new RegExp(`<input[^>]*name="${name}"[^>]*value="([^"]+)"`))?.[1];
    const requestId = input('requestId') ?? setup.searchParams.get('request');
    const csrfToken = input('csrfToken');
    expect(requestId).toBeTruthy();
    expect(csrfToken).toBeTruthy();
    return { browser, client, requestId: requestId!, csrfToken: csrfToken!, html, setup, authorize };
  }
  async function enroll(flow: Awaited<ReturnType<typeof begin>>, key: string, workspaceId?: string) {
    return flow.browser.send('/api/connection/enroll', { method: 'POST', body: { requestId: flow.requestId, csrfToken: flow.csrfToken, apiKey: key, ...(workspaceId ? { workspaceId } : {}) } });
  }
  async function tokenRequest(clientId: string, body: Record<string, string>) {
    return new Browser().send('/api/auth/oauth2/token', { method: 'POST', noOrigin: true, form: new URLSearchParams({ client_id: clientId, resource: authUrls(origin).resource, ...body }) });
  }
  async function codeFlow(label: string, options: Omit<SyntheticCredential, 'label'> = {}) {
    const flow = await begin();
    const key = provider.key(label, options);
    const response = await enroll(flow, key, options.workspaceId);
    expect(response.status).toBe(200);
    const body = await response.json() as { redirect: boolean; url: string };
    expect(body.redirect).toBe(true);
    const callback = new URL(body.url);
    expect(callback.origin + callback.pathname).toBe(redirectUri);
    expect(callback.searchParams.get('state')).toBe(new URL(flow.authorize, origin).searchParams.get('state'));
    expect(callback.searchParams.get('iss')).toBe(authUrls(origin).issuer);
    const code = callback.searchParams.get('code');
    expect(code).toBeTruthy();
    return { ...flow, key, code: code! };
  }
  async function linked(label: string, options: Omit<SyntheticCredential, 'label'> = {}) {
    const flow = await codeFlow(label, options);
    const response = await tokenRequest(flow.client.client_id, { grant_type: 'authorization_code', code: flow.code, redirect_uri: redirectUri, code_verifier: verifier });
    expect(response.status).toBe(200);
    return { ...flow, tokens: await response.json() as Tokens };
  }
  async function management(browser: Browser) {
    const response = await browser.send('/api/connection');
    expect(response.status).toBe(200);
    return await response.json() as { csrfToken: string; credential: { status: string; displaySuffix?: string; workspaceId?: string } };
  }
  async function replace(browser: Browser, key: string, workspaceId?: string) {
    const status = await management(browser);
    return browser.send('/api/connection/key', { method: 'PUT', body: { csrfToken: status.csrfToken, apiKey: key, ...(workspaceId ? { workspaceId } : {}) } });
  }
  async function connectMcp(token?: string, path = '/claude/mcp') {
    const client = new Client({ name: 'connection-http-fixture', version: '1.0.0' });
    await client.connect(new StreamableHTTPClientTransport(new URL(path, origin), { fetch: auditedFetch, ...(token ? { requestInit: { headers: { Authorization: `Bearer ${token}` } } } : {}) }));
    clients.push(client);
    return client;
  }
  const ask = (client: Client, content = 'Review this synthetic organizer.') => client.callTool({ name: 'ask_claude', arguments: { model: model.id, messages: [{ role: 'user', content }] } });

  it('advertises OAuth and preserves the public M0 probe without provider calls', async () => {
    const before = provider.requests.length;
    const unauthorized = await auditedFetch(`${origin}/claude/mcp`, { method: 'POST' });
    expect(unauthorized.status).toBe(401);
    expect(unauthorized.headers.get('WWW-Authenticate')).toContain(authUrls(origin).resourceMetadata);
    expect(await (await auditedFetch(authUrls(origin).resourceMetadata)).json()).toMatchObject({ resource: `${origin}/claude/mcp`, authorization_servers: [`${origin}/api/auth`] });
    expect(await (await auditedFetch(authUrls(origin).authorizationMetadata)).json()).toMatchObject({ issuer: `${origin}/api/auth`, code_challenge_methods_supported: ['S256'], token_endpoint_auth_methods_supported: ['none'] });
    const probe = await connectMcp(undefined, '/mcp');
    expect((await probe.listTools()).tools.map(tool => tool.name)).toContain('inspect_file');
    expect((await probe.callTool({ name: 'ping', arguments: {} })).isError).not.toBe(true);
    expect(provider.requests.length).toBe(before);
  });

  it('does not create account/password tables or expose legacy account endpoints', async () => {
    const tables = (await database.query('SELECT tablename FROM pg_tables WHERE schemaname = $1', [schema])).rows.map(row => row.tablename);
    expect(tables).toContain('relay_connections');
    for (const name of ['user', 'account', 'session', 'verification']) expect(tables).not.toContain(name);
    expect((await new Browser().send('/api/auth/sign-up/email', { method: 'POST', body: { email: 'synthetic@example.test', password: 'not-used' } })).status).toBe(404);
    expect((await new Browser().send('/api/auth/sign-in/email', { method: 'POST', body: {} })).status).toBe(404);
  });

  it.each([{}, { Accept: 'application/json', 'Sec-Fetch-Mode': 'cors' }])('returns a real navigation redirect and key-only HTML for authorize headers %j', async headers => {
    const flow = await begin(headers);
    expect(flow.html).toContain('Anthropic API key');
    expect(flow.html).not.toMatch(/name="(?:email|password|username)"/);
    expect(flow.html).toMatch(/<button[^>]*disabled/);
    expect(flow.html).not.toContain('Create account');
  });

  it('rejects an empty or invalid key without committing a connection or allowing continuation', async () => {
    const flow = await begin();
    const before = Number((await database.query('SELECT count(*) FROM relay_connections')).rows[0].count);
    const empty = await enroll(flow, '');
    expect(empty.status).toBeGreaterThanOrEqual(400);
    const rejected = provider.key('rejected-enrollment', { rejected: true });
    const failure = await enroll(flow, rejected);
    expect(failure.status).toBeGreaterThanOrEqual(400);
    expect(await failure.text()).not.toContain(rejected);
    expect(Number((await database.query('SELECT count(*) FROM relay_connections')).rows[0].count)).toBe(before);
    expect((await flow.browser.send('/api/connection')).status).toBe(401);
    expect(provider.requests.filter(request => request.key === rejected).map(request => request.path)).toEqual(['/v1/models']);
  });

  it('binds enrollment to its browser, CSRF token, origin and JSON before any provider request', async () => {
    const flow = await begin();
    const key = provider.key('blocked-enrollment');
    const body = { requestId: flow.requestId, csrfToken: flow.csrfToken, apiKey: key };
    const before = provider.requests.length;
    for (const response of [
      await new Browser().send('/api/connection/enroll', { method: 'POST', body }),
      await flow.browser.send('/api/connection/enroll', { method: 'POST', body: { ...body, csrfToken: 'wrong' } }),
      await flow.browser.send('/api/connection/enroll', { method: 'POST', body, noOrigin: true }),
      await flow.browser.send('/api/connection/enroll', { method: 'POST', body, headers: { Origin: 'https://foreign.example' } }),
      await flow.browser.send('/api/connection/enroll', { method: 'POST', raw: JSON.stringify(body), headers: { 'Content-Type': 'text/plain' } }),
    ]) expect(response.status).toBeGreaterThanOrEqual(400);
    expect(provider.requests.length).toBe(before);
  });

  it('cancels a pending authorization without a key or connection, returning the original state', async () => {
    const flow = await begin();
    const before = provider.requests.length;
    const count = Number((await database.query('SELECT count(*) FROM relay_connections')).rows[0].count);
    const response = await flow.browser.send('/api/connection/cancel', { method: 'POST', body: { requestId: flow.requestId, csrfToken: flow.csrfToken } });
    expect(response.status).toBe(200);
    const callback = new URL((await response.json() as { url: string }).url);
    expect(callback.origin + callback.pathname).toBe(redirectUri);
    expect(callback.searchParams.get('error')).toBe('access_denied');
    expect(callback.searchParams.get('state')).toBe(new URL(flow.authorize, origin).searchParams.get('state'));
    expect(callback.searchParams.has('code')).toBe(false);
    expect((await enroll(flow, provider.key('cancelled'))).status).toBeGreaterThanOrEqual(400);
    expect(provider.requests.length).toBe(before);
    expect(Number((await database.query('SELECT count(*) FROM relay_connections')).rows[0].count)).toBe(count);
  });

  it('completes key-only enrollment, PKCE exchange, MCP discovery, metadata and a synthetic response', async () => {
    const connection = await linked('complete-flow');
    expect(provider.requests.filter(request => request.key === connection.key).map(request => request.path)).toEqual(['/v1/models']);
    expect(JSON.stringify(connection.tokens)).not.toContain(connection.key);
    const client = await connectMcp(connection.tokens.access_token);
    expect((await client.listTools()).tools.map(tool => tool.name)).toEqual([
      'get_connection_status', 'list_claude_models', 'estimate_claude_request', 'ask_claude',
      'generate_cad', 'inspect_cad', 'check_cad_clearance', 'check_cad_motion', 'check_cad_assembly', 'check_cad_print',
      'visualize_cad_assembly', 'start_relay_job', 'get_relay_job', 'cancel_relay_job',
    ]);
    expect(await client.callTool({ name: 'get_connection_status', arguments: {} })).toMatchObject({ structuredContent: { connected: true, credential: { status: 'ready' } } });
    expect(await client.callTool({ name: 'list_claude_models', arguments: {} })).toMatchObject({ structuredContent: { models: [{ id: model.id, maxTokens: model.max_tokens }] } });
    expect(await ask(client)).toMatchObject({ structuredContent: { text: 'Response for complete-flow', usage: { inputTokens: 12, outputTokens: 9 } } });
    expect(provider.requests.find(request => request.key === connection.key && request.path === '/v1/messages')?.body?.max_tokens).toBe(77777);
  });

  const readStatus = async (client: Client) => {
    const result = await client.callTool({ name: 'get_connection_status', arguments: {} });
    expect(result.isError).not.toBe(true);
    return result.structuredContent as {
      oauth: { grantCreatedAt: string; accessExpiresAt: string; lastRefreshedAt: string | null; managementExpiresAt: string };
      credential: { lastRevalidatedAt?: string; lastUsedAt?: string; revalidationDue: boolean; lastProviderError?: { code: string } };
    };
  };

  it('authenticates maintenance and counts dormant keys and expired sessions without deleting them', async () => {
    const a = await linked('report-only');
    const identity = await runtime.auth.store.verifyAccessToken(a.tokens.access_token);
    const id = String(identity.extra?.connectionId);
    const client = await connectMcp(a.tokens.access_token);
    const secret = randomUUID();
    const sweep = (token = '', method = 'GET') => auditedFetch(origin + '/api/maintenance', {
      method, headers: { Authorization: 'Bearer ' + token },
    });
    const previous = currentApp;
    try {
      expect((await sweep(secret)).status).toBe(401);
      currentApp = createApp({ claude: runtime, cronSecret: secret });
      expect((await sweep()).status).toBe(401);
      expect((await sweep(a.tokens.access_token)).status).toBe(401);
      expect((await sweep(secret, 'HEAD')).status).toBe(401);
      await database.query("UPDATE relay_connections SET last_activity_at=now()-interval '40 days' WHERE id=$1", [id]);
      await database.query("UPDATE relay_credentials SET validated_at=now()-interval '40 days' WHERE owner_id=$1", [id]);
      await database.query("UPDATE relay_management_sessions SET expires_at=now()-interval '1 day' WHERE connection_id=$1", [id]);
      const snapshot = () => database.query(`SELECT last_activity_at,validated_at,k.ciphertext IS NOT NULL AS present,
        m.expires_at FROM relay_connections c JOIN relay_credentials k ON k.owner_id=c.id
        JOIN relay_management_sessions m ON m.connection_id=c.id WHERE c.id=$1`, [id]);
      const old = await snapshot();
      const check = await sweep(secret);
      expect(check.status).toBe(200);
      const report = await check.json();
      expect(report).toMatchObject({ mode: 'report', days: 30, counts: { connections: 1 } });
      expect(JSON.stringify(report)).not.toContain(id);
      expect((await snapshot()).rows).toEqual(old.rows);
      const status = await readStatus(client);
      expect(status).toMatchObject({ relay: { lifecycle: { mode: 'report', last_sweep_at: expect.any(String) } } });
      expect((await snapshot()).rows).toEqual(old.rows);
      await client.callTool({ name: 'list_claude_models', arguments: {} });
      expect((await snapshot()).rows[0]!.last_activity_at.getTime()).toBeGreaterThan(old.rows[0]!.last_activity_at.getTime());
      expect(await (await sweep(secret)).json()).toMatchObject({ counts: { connections: 0 } });
      expect((await database.query('SELECT 1 FROM relay_maintenance')).rowCount).toBe(1);
    } finally { currentApp = previous; }
  });

  it('reports a passive, masked snapshot with separate browser and access lifetimes', async () => {
    const connection = await linked('passive');
    const client = await connectMcp(connection.tokens.access_token);
    const before = provider.requests.length;
    const status = await readStatus(client);
    expect(await (await fetch(`${origin}/healthz`)).json()).toMatchObject({ phase: 'M21', version: '0.21.0', claude_configured: true });
    expect(await readStatus(client)).toEqual(status);
    expect(status).toMatchObject({
      connected: true, relay: {
        version: '0.21.0', lifecycle: { mode: 'report', inactivity_days: 30, eligible_at: expect.any(String) },
        execution: { background_jobs: true },
        cad: { ready: true, cube_check: { triangle_count: 12, volume_mm3: 8000 },
          clearance: { ready: true, provider_calls: 0, sample: { gap_mm: 2, collision: true } },
          motion: { ready: true, provider_calls: 0 }, assembly: { ready: true, provider_calls: 0 },
          print: { ready: true, provider_calls: 0 }, visualization: { ready: true, provider_calls: 0 },
          correction: { ready: true, provider_calls: 0, sample: { repaired_bounds: true, unchanged_defect_rejected: true } } },
        capabilities: expect.arrayContaining(['model_listing', 'text', 'explicit_history', 'system', 'max_output_tokens',
          'source_attachments', 'image_attachments', 'multi_file', 'text_file_return', 'independent_review',
          'evidence_requests', 'revision_review', 'execution_receipts', 'openscad_generation', 'validated_binary_stl',
          'targeted_revision', 'cad_clearance', 'cad_motion', 'cad_assembly', 'cad_print', 'cad_visualization', 'cad_correction']),
        tool_requirements: {
          background_jobs: { start: 'start_relay_job', get: 'get_relay_job', cancel: 'cancel_relay_job',
            result_retention_hours: 168, tools: expect.arrayContaining(['ask_claude','generate_cad','inspect_cad']) },
          cad_correction: { tool: 'generate_cad', argument: 'correction',
            fields: expect.arrayContaining(['authorized', 'units', 'part', 'targets', 'companions', 'frame',
              'transforms', 'motion', 'rules', 'required_gap_mm', 'profile', 'wall_probes']),
            target_kinds: expect.arrayContaining(['dimension', 'pair', 'build', 'wall', 'bed_contact', 'overhang']) },
          cad_clearance: { tool: 'check_cad_clearance', units: ['mm'],
            arguments: ['files', 'parts', 'frame', 'units', 'required_gap_mm', 'poses'],
            transform_fields: ['part', 'pivot', 'axis', 'angle_degrees', 'position'] },
          cad_motion: { tool: 'check_cad_motion', units: ['mm'], kinds: ['rotation', 'translation'],
            arguments: expect.arrayContaining(['files', 'parts', 'frame', 'units', 'required_gap_mm', 'transforms', 'motion']),
            transform_fields: ['part', 'pivot', 'axis', 'angle_degrees', 'position'] },
          cad_assembly: { tool: 'check_cad_assembly', units: ['mm'], rule_kinds: ['clearance', 'allow_touch'],
            arguments: expect.arrayContaining(['files', 'parts', 'frame', 'units', 'required_gap_mm', 'transforms', 'motion', 'rules']),
            transform_fields: ['part', 'pivot', 'axis', 'angle_degrees', 'position'] },
          cad_print: { tool: 'check_cad_print', units: ['mm'],
            arguments: expect.arrayContaining(['files', 'parts', 'frame', 'units', 'required_gap_mm', 'transforms',
              'motion', 'rules', 'profile', 'wall_probes']),
            profile_fields: expect.arrayContaining(['printer', 'material', 'build_volume_mm', 'surface_tolerance_mm',
              'min_gap_mm', 'min_wall_mm', 'max_overhang_degrees', 'min_bed_contact_mm2']) },
          cad_visualization: { tool: 'visualize_cad_assembly', views: ['isometric', 'top', 'front', 'right'],
            arguments: expect.arrayContaining(['files', 'parts', 'frame', 'units', 'required_gap_mm', 'transforms',
              'motion', 'rules', 'surface_tolerance_mm', 'view', 'focus', 'animation', 'output_name']) },
          targeted_revision: {
            tool: 'generate_cad', argument: 'targeted_revision',
            fields: ['handoff_json', 'finding_ids', 'protected_dimensions'],
            dimensions: ['bounds', 'center_x', 'center_y', 'diameter', 'through', 'depth', 'min_clear_diameter'],
          },
        },
      },
      management: { windowOpen: true, actions: ['replace_key', 'delete_connection'], requiresSetupBrowser: true, needsAttention: false },
      oauth: { lastRefreshedAt: null }, credential: { validationIntervalMs: 86400000, revalidationDue: false },
    });
    const auth = status.oauth;
    expect(Date.parse(auth.accessExpiresAt) - Date.parse(auth.grantCreatedAt)).toBe(3600000);
    expect(Date.parse(auth.managementExpiresAt) - Date.parse(auth.grantCreatedAt)).toBeGreaterThan(23 * 3600000);
    expect(status.credential.lastUsedAt).toBeUndefined();
    expect(status.credential.lastRevalidatedAt).toBeUndefined();
    const identity = await runtime.auth.store.verifyAccessToken(connection.tokens.access_token);
    for (const secret of [connection.key, connection.tokens.access_token, connection.tokens.refresh_token,
      connection.csrfToken, connection.client.client_id, identity.extra?.connectionId, identity.extra?.grantId]) {
      expect(JSON.stringify(status)).not.toContain(String(secret));
    }
    expect(provider.requests).toHaveLength(before);
  });

  it('distinguishes expired browser management, expired access, rotated refresh and a stale provider key', async () => {
    const connection = await linked('lifetimes');
    const before = provider.requests.length;
    const id = (await runtime.auth.store.verifyAccessToken(connection.tokens.access_token)).extra!.connectionId;
    const initial = await readStatus(await connectMcp(connection.tokens.access_token));
    await database.query("UPDATE relay_management_sessions SET expires_at=now()-interval '1 hour' WHERE connection_id=$1", [id]);
    await database.query("UPDATE relay_oauth_tokens SET expires_at=now()-interval '1 hour' WHERE kind='access' AND grant_id IN (SELECT id FROM relay_oauth_grants WHERE connection_id=$1)", [id]);
    await database.query("UPDATE relay_credentials SET validated_at=now()-interval '25 hours' WHERE owner_id=$1", [id]);
    expect((await connection.browser.send('/api/connection')).status).toBe(401);
    const old = await auditedFetch(origin + '/claude/mcp', { method: 'POST', headers: { Authorization: 'Bearer ' + connection.tokens.access_token } });
    expect(old.status).toBe(401);
    const exchange = await tokenRequest(connection.client.client_id, { grant_type: 'refresh_token', refresh_token: connection.tokens.refresh_token });
    expect(exchange.status).toBe(200);
    const rotated = await exchange.json() as Tokens;
    const client = await connectMcp(rotated.access_token);
    const active = await readStatus(client);
    expect(active.oauth.grantCreatedAt).toBe(initial.oauth.grantCreatedAt);
    expect(active.oauth.lastRefreshedAt).toBeTruthy();
    expect(Date.parse(active.oauth.accessExpiresAt) - Date.parse(active.oauth.lastRefreshedAt!)).toBe(3600000);
    expect(Date.parse(active.oauth.managementExpiresAt)).toBeLessThan(Date.now());
    expect(active).toMatchObject({ management: { windowOpen: false, actions: [] } });
    expect(active.credential.revalidationDue).toBe(true);
    expect(active.credential.lastRevalidatedAt).toBeUndefined();
    expect(provider.requests).toHaveLength(before);
    expect((await client.callTool({ name: 'list_claude_models', arguments: {} })).isError).not.toBe(true);
    expect(provider.requests.slice(before).map(item => item.path)).toEqual(['/v1/models', '/v1/models']);
    const fresh = await readStatus(client);
    expect(fresh.credential.revalidationDue).toBe(false);
    expect(fresh.credential.lastRevalidatedAt).toBeTruthy();
    expect(fresh.credential.lastUsedAt).toBeTruthy();
    await client.callTool({ name: 'list_claude_models', arguments: {} });
    expect((await readStatus(client)).credential.lastRevalidatedAt).toBe(fresh.credential.lastRevalidatedAt);
    expect(provider.requests.length).toBe(before + 3);
  });

  it('keeps only a safe failure category and clears diagnostic fields on explicit deletion', async () => {
    const connection = await linked('diagnostic-delete');
    const client = await connectMcp(connection.tokens.access_token);
    const id = (await runtime.auth.store.verifyAccessToken(connection.tokens.access_token)).extra!.connectionId;
    provider.credentials.get(connection.key)!.rejected = true;
    expect((await ask(client)).isError).toBe(true);
    const blocked = await readStatus(client);
    expect(blocked).toMatchObject({ credential: { lastProviderError: { code: 'CLAUDE_KEY_INVALID' } }, management: { needsAttention: true } });
    expect(JSON.stringify(blocked)).not.toContain(connection.key);
    const { csrfToken } = await management(connection.browser);
    expect((await connection.browser.send('/api/connection', { method: 'DELETE', body: { csrfToken } })).status).toBe(200);
    const deleted = (await database.query('SELECT * FROM relay_credentials WHERE owner_id=$1', [id])).rows[0];
    expect(deleted).toMatchObject({ status: 'missing', last_provider_error: null, last_provider_error_at: null, last_revalidated_at: null });
  });

  it('rejects reused enrollment requests without revalidating or creating another connection', async () => {
    const flow = await codeFlow('enrollment-replay');
    const before = provider.requests.length;
    expect((await enroll(flow, flow.key)).status).toBeGreaterThanOrEqual(400);
    expect(provider.requests.length).toBe(before);
  });

  it('binds authorization codes to PKCE, client, callback and resource, and consumes valid codes once', async () => {
    const flow = await codeFlow('code-binding');
    const other = await registerClient();
    const base = { grant_type: 'authorization_code', code: flow.code, redirect_uri: redirectUri, code_verifier: verifier };
    for (const additions of [
      { code_verifier: 'invalid-verifier-which-is-long-enough-to-be-a-protocol-value' },
      { redirect_uri: 'https://foreign.example/callback' },
      { resource: 'https://foreign.example/mcp' },
    ]) expect((await tokenRequest(flow.client.client_id, { ...base, ...additions })).status).toBe(400);
    expect((await tokenRequest(other.client_id, base)).status).toBe(400);
    expect((await tokenRequest(flow.client.client_id, base)).status).toBe(200);
    expect((await tokenRequest(flow.client.client_id, base)).status).toBe(400);
  });

  it('isolates concurrent connections and their Anthropic workspace contexts', async () => {
    const [first, second] = await Promise.all([linked('parallel-A', { workspaceId: 'workspace-A' }), linked('parallel-B', { workspaceId: 'workspace-B' })]);
    const [a, b] = await Promise.all([connectMcp(first.tokens.access_token), connectMcp(second.tokens.access_token)]);
    const [ra, rb] = await Promise.all([ask(a, 'Question A'), ask(b, 'Question B')]);
    expect(ra).toMatchObject({ structuredContent: { text: 'Response for parallel-A' } });
    expect(rb).toMatchObject({ structuredContent: { text: 'Response for parallel-B' } });
    const own = await first.browser.send('/api/connection?ownerId=foreign&connectionId=foreign');
    expect(await own.json()).toMatchObject({ credential: { displaySuffix: first.key.slice(-4), workspaceId: 'workspace-A' } });
  });

  it('requires a new key for another authorization in the same browser and preserves the prior grant', async () => {
    const original = await linked('same-browser-original');
    const flow = await begin(undefined, original.browser);
    expect(flow.html).toMatch(/<button[^>]*disabled/);
    expect(flow.html).not.toContain(original.key);
    const key = provider.key('same-browser-new');
    const saved = await enroll(flow, key);
    expect(saved.status).toBe(200);
    const callback = new URL((await saved.json() as { url: string }).url);
    const issued = await tokenRequest(flow.client.client_id, { grant_type: 'authorization_code', code: callback.searchParams.get('code')!, redirect_uri: redirectUri, code_verifier: verifier });
    expect(issued.status).toBe(200);
    const tokens = await issued.json() as Tokens;
    expect(await ask(await connectMcp(original.tokens.access_token))).toMatchObject({ structuredContent: { text: 'Response for same-browser-original' } });
    expect(await ask(await connectMcp(tokens.access_token))).toMatchObject({ structuredContent: { text: 'Response for same-browser-new' } });
    expect((await management(original.browser)).credential.displaySuffix).toBe(key.slice(-4));
  });

  it('rejects caller-selected owners or API key tool arguments before provider use', async () => {
    const connection = await linked('owner-selection');
    const status = await management(connection.browser);
    const key = provider.key('forbidden-owner');
    const client = await connectMcp(connection.tokens.access_token);
    const before = provider.requests.length;
    expect((await connection.browser.send('/api/connection/key', { method: 'PUT', body: { csrfToken: status.csrfToken, apiKey: key, ownerId: 'foreign' } })).status).toBe(400);
    expect((await client.callTool({ name: 'get_connection_status', arguments: { ownerId: 'foreign' } })).isError).toBe(true);
    const injected = await client.callTool({ name: 'ask_claude', arguments: { model: model.id, messages: [{ role: 'user', content: 'Question' }], apiKey: key, ownerId: 'foreign' } });
    expect(injected.isError).toBe(true);
    expect(JSON.stringify(injected)).not.toContain(key);
    expect(provider.requests.length).toBe(before);
  });

  it('protects key management with a browser capability, same-origin JSON and CSRF', async () => {
    const connection = await linked('management-csrf');
    const status = await management(connection.browser);
    const body = { csrfToken: status.csrfToken, apiKey: provider.key('management-blocked') };
    const before = provider.requests.length;
    expect((await new Browser().send('/api/connection/key', { method: 'PUT', body })).status).toBe(401);
    expect((await connection.browser.send('/api/connection/key', { method: 'PUT', body, noOrigin: true })).status).toBe(403);
    expect((await connection.browser.send('/api/connection/key', { method: 'PUT', body, headers: { Origin: 'https://foreign.example' } })).status).toBe(403);
    expect((await connection.browser.send('/api/connection/key', { method: 'PUT', body: { ...body, csrfToken: 'wrong' } })).status).toBe(403);
    expect((await connection.browser.send('/api/connection/key', { method: 'PUT', raw: JSON.stringify(body), headers: { 'Content-Type': 'text/plain' } })).status).toBe(415);
    expect((await new Browser().send('/api/connection', { headers: { Authorization: `Bearer ${connection.tokens.access_token}` } })).status).toBe(401);
    expect(provider.requests.length).toBe(before);
  });

  it('preserves the old key on failed replacement and then uses a successful replacement', async () => {
    const connection = await linked('before-replace');
    const client = await connectMcp(connection.tokens.access_token);
    expect((await replace(connection.browser, provider.key('rejected-replace', { rejected: true }))).status).toBeGreaterThanOrEqual(400);
    expect(await ask(client)).toMatchObject({ structuredContent: { text: 'Response for before-replace' } });
    const replacement = provider.key('after-replace');
    expect((await replace(connection.browser, replacement)).status).toBe(200);
    expect(await ask(client)).toMatchObject({ structuredContent: { text: 'Response for after-replace' } });
  });

  it('rotates refresh tokens without calling Anthropic and rejects a replayed refresh token', async () => {
    const connection = await linked('refresh');
    const before = provider.requests.length;
    const request = { grant_type: 'refresh_token', refresh_token: connection.tokens.refresh_token };
    const refreshed = await tokenRequest(connection.client.client_id, request);
    expect(refreshed.status).toBe(200);
    const tokens = await refreshed.json() as Tokens;
    expect(tokens.refresh_token).not.toBe(connection.tokens.refresh_token);
    expect(provider.requests.length).toBe(before);
    expect((await tokenRequest(connection.client.client_id, request)).status).toBe(400);
  });

  it('deletes encrypted material and revokes access, refresh and browser management together', async () => {
    const connection = await linked('delete');
    const status = await management(connection.browser);
    const deleted = await connection.browser.send('/api/connection', { method: 'DELETE', body: { csrfToken: status.csrfToken } });
    expect(deleted.status).toBe(200);
    expect((await connection.browser.send('/api/connection')).status).toBe(401);
    const access = await auditedFetch(`${origin}/claude/mcp`, { method: 'POST', headers: { Authorization: `Bearer ${connection.tokens.access_token}`, 'Content-Type': 'application/json' }, body: '{}' });
    expect(access.status).toBe(401);
    expect((await tokenRequest(connection.client.client_id, { grant_type: 'refresh_token', refresh_token: connection.tokens.refresh_token })).status).toBe(400);
    const rows = (await database.query('SELECT * FROM relay_credentials WHERE display_suffix = $1', [connection.key.slice(-4)])).rows;
    expect(rows).toHaveLength(0);
  });

  it('keeps a provider 401 separate from OAuth and allows key repair', async () => {
    const connection = await linked('provider-revoked');
    const client = await connectMcp(connection.tokens.access_token);
    provider.credentials.get(connection.key)!.rejected = true;
    expect(await client.callTool({ name: 'list_claude_models', arguments: {} })).toMatchObject({ isError: true, structuredContent: { error: 'CLAUDE_KEY_INVALID' } });
    expect(await client.callTool({ name: 'get_connection_status', arguments: {} })).toMatchObject({ structuredContent: { credential: { status: 'needs_attention' } } });
    expect((await tokenRequest(connection.client.client_id, { grant_type: 'refresh_token', refresh_token: connection.tokens.refresh_token })).status).toBe(200);
    expect((await replace(connection.browser, provider.key('provider-repaired'))).status).toBe(200);
    expect(await ask(client)).toMatchObject({ structuredContent: { text: 'Response for provider-repaired' } });
  });

  it('restores connection credentials and tokens across a new runtime without identity accounts', async () => {
    const connection = await linked('restart', { workspaceId: 'persisted-workspace' });
    const before = provider.requests.length;
    runtime = makeRuntime();
    currentApp = createApp({ publicMode: true, publicOrigin: origin, claude: runtime });
    expect((await management(connection.browser)).credential.workspaceId).toBe('persisted-workspace');
    expect(provider.requests.length).toBe(before);
    expect(await ask(await connectMcp(connection.tokens.access_token))).toMatchObject({ structuredContent: { text: 'Response for restart' } });
  });

  it('redacts provider echoes and keeps raw keys out of responses, HTML and database rows', async () => {
    const connection = await linked('echo', { echoKey: true });
    const client = await connectMcp(connection.tokens.access_token);
    const models = await client.callTool({ name: 'list_claude_models', arguments: {} });
    expect(JSON.stringify(models)).toContain('[REDACTED]');
    expect(JSON.stringify(models)).not.toContain(connection.key);
    expect(await ask(client)).toMatchObject({ structuredContent: { text: 'Response for echo [REDACTED]' } });
    const page = await connection.browser.send('/connection');
    expect(page.headers.get('Referrer-Policy')).toBe('no-referrer');
    expect(page.headers.get('Content-Security-Policy')).toContain("frame-ancestors 'none'");
    expect(page.headers.get('Cache-Control')).toBe('no-store');
    expect(await page.text()).not.toContain(connection.key);
    const stored = JSON.stringify((await database.query('SELECT row_to_json(c) FROM relay_credentials c')).rows);
    for (const key of provider.credentials.keys()) { expect(stored).not.toContain(key); expect(responses.join('\n')).not.toContain(key); }
  });

  it('keeps prompt and reply canaries out of every relay table after a request and passive reads', async () => {
    const prompt = 'prompt-' + randomUUID(), label = 'response-' + randomUUID() + '-TEST';
    const connection = await linked(label);
    const client = await connectMcp(connection.tokens.access_token);
    const reply = await ask(client, prompt);
    expect(reply.structuredContent).toMatchObject({ text: 'Response for ' + label });
    const snapshot = JSON.stringify(await readStatus(client));
    expect(snapshot).not.toContain(prompt);
    expect(snapshot).not.toContain(label);
    const tables = (await database.query("SELECT tablename FROM pg_tables WHERE schemaname = current_schema() ORDER BY tablename")).rows;
    expect(tables.length).toBeGreaterThanOrEqual(8);
    for (const { tablename } of tables) {
      expect(tablename).toMatch(/^relay_[a-z_]+$/);
      const hits = await database.query(`SELECT count(*) FROM "${tablename}" r
        WHERE strpos(row_to_json(r)::text, $1) > 0 OR strpos(row_to_json(r)::text, $2) > 0`, [prompt, label]);
      expect(Number(hits.rows[0].count)).toBe(0);
    }
  });

  it('reports database outage as 503 rather than an OAuth reconnect challenge', async () => {
    const connection = await linked('db-outage');
    const unavailable = new Pool({ connectionString: process.env.TEST_DATABASE_URL, options: `-c search_path=${schema}` });
    const previous = currentApp;
    try {
      currentApp = createApp({ publicMode: true, publicOrigin: origin, claude: makeRuntime(unavailable) });
      await unavailable.end();
      const response = await auditedFetch(`${origin}/claude/mcp`, { method: 'POST', headers: { Authorization: `Bearer ${connection.tokens.access_token}`, 'Content-Type': 'application/json' }, body: '{}' });
      expect(response.status).toBe(503);
      expect(response.headers.has('WWW-Authenticate')).toBe(false);
    } finally { currentApp = previous; }
  });
});

describe('incomplete operator configuration', () => {
  const servers: Server[] = [];
  afterEach(async () => {
    vi.unstubAllEnvs();
    for (const server of servers.splice(0)) await new Promise<void>((resolve, reject) => { server.closeAllConnections(); server.close(error => error ? reject(error) : resolve()); });
  });
  it.each(['partial', 'malformed'])('preserves the M0 probe with %s relay configuration', async kind => {
    for (const name of ['DATABASE_URL', 'CLAUDE_PUBLIC_ORIGIN', 'BETTER_AUTH_URL', 'BETTER_AUTH_SECRET', 'CREDENTIAL_ENCRYPTION_KEYS', 'CREDENTIAL_ENCRYPTION_KEY_ID']) vi.stubEnv(name, undefined);
    vi.stubEnv('PROBE_PUBLIC_MODE', 'true');
    vi.stubEnv('DATABASE_URL', 'postgresql://postgres:synthetic@127.0.0.1:1/unreachable');
    if (kind === 'malformed') {
      vi.stubEnv('BETTER_AUTH_URL', 'https://synthetic.example');
      vi.stubEnv('CREDENTIAL_ENCRYPTION_KEY_ID', 'test-v1');
      vi.stubEnv('CREDENTIAL_ENCRYPTION_KEYS', 'not-json');
    }
    vi.resetModules();
    const { default: app } = await import('../src/app.js');
    const server = app.listen(0, '127.0.0.1'); servers.push(server);
    await new Promise<void>(resolve => server.once('listening', resolve));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('No local server');
    const origin = `http://127.0.0.1:${address.port}`;
    expect(await (await fetch(`${origin}/healthz`)).json()).toMatchObject({ phase: 'M0', claude_configured: false, claude_configuration_error: true });
    expect((await fetch(`${origin}/claude/mcp`, { method: 'POST' })).status).toBe(503);
    const client = new Client({ name: 'partial-config-fixture', version: '1.0.0' });
    try { await client.connect(new StreamableHTTPClientTransport(new URL('/mcp', origin))); expect((await client.callTool({ name: 'ping', arguments: {} })).isError).not.toBe(true); }
    finally { await client.close(); }
  });
});

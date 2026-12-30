import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { Pool } from 'pg';
import { chromium, type BrowserContext } from 'playwright';
import type { Express } from 'express';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { createApp } from '../src/app.js';
import { createRuntime, migrateDatabase } from '../src/runtime.js';
import { AUTH_SCOPES } from '../src/auth/index.js';

if (!process.env.TEST_DATABASE_URL) throw new Error('TEST_DATABASE_URL must identify a disposable PostgreSQL database.');
const schema = `relay_browser_${randomUUID().replaceAll('-', '')}`;
const admin = new Pool({ connectionString: process.env.TEST_DATABASE_URL });
let database: Pool | undefined, app: Express | undefined;
const server = createServer((req, res) => { if (app) app(req, res); else { res.statusCode = 503; res.end(); } });
const browser = await chromium.launch({ headless: true, ...(process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE ? { executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE } : {}) });
const checks: string[] = [];
const clients: Client[] = [];
const keyA = 'synthetic-browser-credential-never-real-AAAA';
const keyB = 'synthetic-browser-credential-never-real-BBBB';
const rejectedKey = 'synthetic-browser-rejected-credential';
const providerCalls: { path: string; key: string | null; workspace: string | null }[] = [];
const model = { id: 'claude-browser-test', type: 'model', display_name: 'Synthetic browser test', max_tokens: 4321, max_input_tokens: 200000, lifecycle: 'active' };
const verifier = 'dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk';
const challenge = 'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM';
function structured(result: unknown): Record<string, unknown> { return (result as { structuredContent?: Record<string, unknown> }).structuredContent ?? {}; }
try {
  await admin.query(`CREATE SCHEMA ${schema}`);
  database = new Pool({ connectionString: process.env.TEST_DATABASE_URL, options: `-c search_path=${schema}` });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert(address && typeof address !== 'string');
  const origin = `http://127.0.0.1:${address.port}`;
  const runtime = createRuntime({
    database, origin, activeKeyId: 'test-only', encryptionKeys: { 'test-only': randomBytes(32).toString('base64') },
    fetch: (async (input, init) => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
      const headers = new Headers(init?.headers);
      assert.equal(url.origin, 'https://api.anthropic.com');
      assert.equal(url.pathname, '/v1/models');
      assert.equal(init?.method, 'GET');
      providerCalls.push({ path: url.pathname, key: headers.get('authorization'), workspace: headers.get('anthropic-workspace-id') });
      const bad = headers.get('authorization') === `Bearer ${rejectedKey}`;
      return new Response(JSON.stringify(bad ? { error: { type: 'authentication_error', message: 'Rejected synthetic key.' } } : { data: [model], has_more: false, first_id: model.id, last_id: model.id }), {
        status: bad ? 401 : 200, headers: { 'Content-Type': 'application/json', 'x-should-retry': 'false' },
      });
    }) as typeof fetch,
  });
  await migrateDatabase(runtime, database);
  app = createApp({ publicMode: true, publicOrigin: origin, claude: runtime });
  app.get('/test-callback', (_req, res) => res.type('html').send('<h1>Connected</h1>'));
  const redirectUri = `${origin}/test-callback`;
  const pageErrors: string[] = [], leakedKeyUrls: string[] = [], outsideRequests: string[] = [];
  const allKeys = [keyA, keyB, rejectedKey];
  async function context(headers?: Record<string, string>) {
    const result = await browser.newContext(headers ? { extraHTTPHeaders: headers } : {});
    await result.route('**/*', route => {
      const url = new URL(route.request().url());
      if (url.origin !== origin) { outsideRequests.push(url.origin); return route.abort(); }
      return route.continue();
    });
    result.on('page', page => {
      page.on('pageerror', error => pageErrors.push(error.message));
      page.on('request', request => { if (allKeys.some(key => request.url().includes(key))) leakedKeyUrls.push('key-in-url'); });
    });
    return result;
  }
  async function register() {
    const response = await fetch(`${origin}/api/auth/oauth2/register`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ client_name: 'Synthetic ChatGPT browser test', redirect_uris: [redirectUri], grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'], token_endpoint_auth_method: 'none' }) });
    assert.equal(response.status, 201);
    return (await response.json() as { client_id: string }).client_id;
  }
  const authorization = (clientId: string) => `${origin}/api/auth/oauth2/authorize?${new URLSearchParams({ response_type: 'code', client_id: clientId, redirect_uri: redirectUri, resource: `${origin}/claude/mcp`, scope: AUTH_SCOPES.join(' '), state: randomUUID(), code_challenge: challenge, code_challenge_method: 'S256' })}`;
  async function exchange(clientId: string, code: string) {
    const response = await fetch(`${origin}/api/auth/oauth2/token`, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ grant_type: 'authorization_code', client_id: clientId, code, redirect_uri: redirectUri, resource: `${origin}/claude/mcp`, code_verifier: verifier }) });
    assert.equal(response.status, 200);
    const tokens = await response.json() as { access_token: string; refresh_token: string };
    assert(tokens.access_token && tokens.refresh_token);
    for (const key of allKeys) assert(!JSON.stringify(tokens).includes(key));
    return tokens;
  }
  async function connect(token: string) {
    const client = new Client({ name: 'browser-regression', version: '1.0.0' });
    await client.connect(new StreamableHTTPClientTransport(new URL('/claude/mcp', origin), { requestInit: { headers: { Authorization: `Bearer ${token}` } } }));
    clients.push(client);
    return client;
  }
  async function assertKeyOnlySetup(ctx: BrowserContext, clientId: string) {
    const page = await ctx.newPage();
    const response = await page.goto(authorization(clientId));
    await page.waitForURL('**/connect?**');
    assert.equal(response?.status(), 200);
    assert((response?.headers()['content-type'] ?? '').includes('text/html'));
    await page.getByLabel('Anthropic API key', { exact: true }).waitFor();
    assert(await page.getByRole('button', { name: 'Validate key and connect', exact: true }).isDisabled());
    assert.equal(await page.locator('input[name="email"], input[name="password"], input[name="username"]').count(), 0);
    assert(!await page.content().then(html => html.includes('Create account')));
    return page;
  }

  const firstContext = await context();
  // A stale synthetic legacy cookie cannot restore an account or alter navigation.
  await firstContext.addCookies([{ name: 'better-auth.session_token', value: 'synthetic-stale-cookie', url: origin }]);
  const firstClient = await register();
  const page = await assertKeyOnlySetup(firstContext, firstClient);
  checks.push('Top-level authorize navigation reaches HTML key setup with submission disabled and no account fields');

  const jsonContext = await context({ Accept: 'application/json' });
  const jsonPage = await assertKeyOnlySetup(jsonContext, await register());
  checks.push('Top-level navigation requesting JSON still redirects to a real HTML setup page');
  const beforeCancel = providerCalls.length;
  await jsonPage.getByRole('button', { name: 'Cancel', exact: true }).click();
  await jsonPage.waitForURL('**/test-callback?**');
  assert.equal(new URL(jsonPage.url()).searchParams.get('error'), 'access_denied');
  assert.equal(providerCalls.length, beforeCancel);
  assert.equal((await database.query('SELECT count(*) FROM relay_connections')).rows[0].count, '0');
  await jsonContext.close();
  checks.push('Cancel returns an OAuth access_denied response without a provider call or persisted connection');

  const keyInput = page.getByLabel('Anthropic API key', { exact: true });
  await keyInput.fill(rejectedKey);
  await page.getByRole('button', { name: 'Validate key and connect', exact: true }).click();
  await page.locator('#message.error').waitFor();
  assert.equal(await keyInput.inputValue(), '');
  assert(await page.getByRole('button', { name: 'Validate key and connect', exact: true }).isDisabled());
  assert(page.url().includes('/connect?'));
  assert(!await page.content().then(html => html.includes(rejectedKey)));
  assert.equal((await database.query('SELECT count(*) FROM relay_connections')).rows[0].count, '0');
  checks.push('Rejected synthetic key is cleared, remains blocked, and leaves no persisted connection');

  await keyInput.fill(keyA);
  await page.getByLabel('Anthropic workspace ID', { exact: false }).fill('workspace-browser-A');
  await page.getByRole('button', { name: 'Validate key and connect', exact: true }).click();
  await page.waitForURL('**/test-callback?**');
  const codeA = new URL(page.url()).searchParams.get('code'); assert(codeA);
  const tokensA = await exchange(firstClient, codeA);
  checks.push('A valid synthetic key finishes consent and returns a PKCE authorization code without password setup');

  const mcpA = await connect(tokensA.access_token);
  assert.deepEqual((await mcpA.listTools()).tools.map(tool => tool.name), [
    'get_connection_status', 'list_claude_models', 'estimate_claude_request', 'ask_claude',
    'generate_cad', 'inspect_cad', 'check_cad_clearance', 'check_cad_motion', 'check_cad_assembly', 'check_cad_print',
    'visualize_cad_assembly', 'start_relay_job', 'get_relay_job', 'cancel_relay_job',
  ]);
  const statusA = await mcpA.callTool({ name: 'get_connection_status', arguments: {} });
  assert.equal((structured(statusA).credential as { status?: string })?.status, 'ready');
  const { cad, lifecycle, tool_requirements } = structured(statusA).relay as {
    lifecycle: { mode: string; inactivity_days: number };
    tool_requirements: { background_jobs: { accepting: boolean; result_retention_hours: number } };
    cad: Record<'clearance' | 'motion' | 'assembly' | 'print' | 'visualization', { ready: boolean }>;
  };
  assert.equal(lifecycle.mode, 'report');
  assert.equal(lifecycle.inactivity_days, 30);
  assert.equal(tool_requirements.background_jobs.accepting, true);
  assert.equal(tool_requirements.background_jobs.result_retention_hours, 168);
  assert.equal(cad.clearance.ready, true);
  assert.equal(cad.motion.ready, true);
  assert.equal(cad.assembly.ready, true);
  assert.equal(cad.print.ready, true);
  assert.equal(cad.visualization.ready, true);
  const models = await mcpA.callTool({ name: 'list_claude_models', arguments: {} });
  assert.equal((structured(models).models as { id: string }[])?.[0]?.id, model.id);
  checks.push('Browser-issued OAuth tokens initialize MCP and authorize status and synthetic model metadata');

  await page.goto(`${origin}/connection`);
  await page.locator('#key-status').filter({ hasText: 'AAAA' }).waitFor();
  assert.equal(await keyInput.inputValue(), '');
  assert(!await page.content().then(html => html.includes(keyA)));
  const disclosure = await page.locator('body').innerText();
  assert(disclosure.includes('keep encrypted results for seven days'));
  assert(disclosure.includes('It never deletes a saved key or session.'));
  checks.push('Connection settings match the report-only policy and seven-day job expiry in MCP');
  await mkdir('.test-artifacts', { recursive: true });
  await page.screenshot({ path: '.test-artifacts/connection-desktop.png', fullPage: true });
  await page.setViewportSize({ width: 390, height: 844 });
  assert(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth));
  const beforeActivity = providerCalls.length;
  await page.getByText('Connection activity', { exact: true }).click();
  assert((await page.locator('#activity').textContent())?.includes('Last successful provider request'));
  assert.equal(await page.locator('#management-expiry').getAttribute('datetime'),
    (structured(statusA).oauth as { managementExpiresAt: string }).managementExpiresAt);
  assert.equal(providerCalls.length, beforeActivity);
  assert(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth));
  checks.push('Activity and browser expiry match the passive MCP diagnostics on a narrow viewport');
  await page.screenshot({ path: '.test-artifacts/connection-mobile.png', fullPage: true });
  checks.push('Connection settings show only masked key status and fit a mobile viewport');

  await keyInput.fill(rejectedKey);
  await page.getByRole('button', { name: 'Validate and replace key', exact: true }).click();
  await page.locator('#message.error').waitFor();
  assert.equal(await keyInput.inputValue(), '');
  assert((await page.locator('#key-status').textContent())?.includes('AAAA'));
  checks.push('Failed replacement preserves the saved key and clears the rejected input');

  await keyInput.fill(keyB);
  await page.getByLabel('Anthropic workspace ID', { exact: false }).fill('workspace-browser-B');
  await page.getByRole('button', { name: 'Validate and replace key', exact: true }).click();
  await page.locator('#key-status').filter({ hasText: 'BBBB' }).waitFor();
  assert((await page.locator('#activity').textContent())?.includes('No successful requests since this key was saved.'));
  await page.reload();
  await page.locator('#key-status').filter({ hasText: 'BBBB' }).waitFor();
  checks.push('Successful key replacement persists across browser reload');

  const secondContext = await context();
  const secondClient = await register();
  const secondPage = await assertKeyOnlySetup(secondContext, secondClient);
  await secondPage.getByLabel('Anthropic API key', { exact: true }).fill(keyA);
  await secondPage.getByRole('button', { name: 'Validate key and connect', exact: true }).click();
  await secondPage.waitForURL('**/test-callback?**');
  const codeB = new URL(secondPage.url()).searchParams.get('code'); assert(codeB);
  const tokensB = await exchange(secondClient, codeB);
  const mcpB = await connect(tokensB.access_token);
  const statusB = await mcpB.callTool({ name: 'get_connection_status', arguments: {} });
  assert.equal((structured(statusB).credential as { displaySuffix?: string })?.displaySuffix, 'AAAA');
  assert.equal((structured(await mcpA.callTool({ name: 'get_connection_status', arguments: {} })).credential as { displaySuffix?: string })?.displaySuffix, 'BBBB');
  checks.push('Separate browser connections retain independent keys and MCP identities');

  page.once('dialog', dialog => void dialog.accept());
  await page.getByRole('button', { name: 'Delete connection and key', exact: true }).click();
  await page.waitForURL('**/connection?deleted=1');
  await page.getByText('Connection deleted', { exact: false }).waitFor();
  const denied = await fetch(`${origin}/claude/mcp`, { method: 'POST', headers: { Authorization: `Bearer ${tokensA.access_token}`, 'Content-Type': 'application/json' }, body: '{}' });
  assert.equal(denied.status, 401);
  const refresh = await fetch(`${origin}/api/auth/oauth2/token`, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ grant_type: 'refresh_token', client_id: firstClient, refresh_token: tokensA.refresh_token, resource: `${origin}/claude/mcp` }) });
  assert.equal(refresh.status, 400);
  assert.equal((structured(await mcpB.callTool({ name: 'get_connection_status', arguments: {} })).credential as { status?: string })?.status, 'ready');
  checks.push('Deleting one connection revokes its access and refresh tokens while the other remains usable');

  const beforeReconnect = providerCalls.length;
  await page.goto(authorization(await register()));
  await page.waitForURL('**/connect?**');
  assert(await page.getByRole('button', { name: 'Validate key and connect', exact: true }).isDisabled());
  assert.equal(await keyInput.inputValue(), '');
  assert.equal(providerCalls.length, beforeReconnect);
  checks.push('Reconnect starts a fresh key-only enrollment and never recovers a deleted connection');

  assert(providerCalls.some(call => call.key === `Bearer ${keyA}` && call.workspace === 'workspace-browser-A'));
  assert(providerCalls.some(call => call.key === `Bearer ${keyB}` && call.workspace === 'workspace-browser-B'));
  assert(providerCalls.every(call => call.path === '/v1/models'));
  assert.deepEqual(pageErrors, []);
  assert.deepEqual(leakedKeyUrls, []);
  assert.deepEqual(outsideRequests, []);
  checks.push('No page JavaScript errors, key-bearing URLs, external browser requests, or live provider calls');
  const report = { browser: await browser.version(), passed: checks.length, checks, provider: 'injected synthetic Models API', liveAnthropicCalls: 0, schema: 'isolated PostgreSQL test schema' };
  await writeFile('.test-artifacts/browser-results.json', JSON.stringify(report, null, 2) + '\n');
  console.log(JSON.stringify(report, null, 2));
  await firstContext.close();
  await secondContext.close();
} finally {
  for (const client of clients) await client.close();
  await browser.close();
  server.closeAllConnections();
  if (server.listening) await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  if (database) await database.end();
  await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
  await admin.end();
}

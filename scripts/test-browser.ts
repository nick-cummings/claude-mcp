import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdir } from 'node:fs/promises';
import { createServer } from 'node:http';
import { Pool } from 'pg';
import { chromium } from 'playwright';
import type { Express } from 'express';
import { createApp } from '../src/app.js';
import { createRuntime, migrateDatabase } from '../src/runtime.js';
import { AUTH_SCOPES } from '../src/auth/index.js';

if (!process.env.TEST_DATABASE_URL) throw new Error('TEST_DATABASE_URL must point to a disposable PostgreSQL database.');
const schema = `browser_test_${randomUUID().replaceAll('-', '')}`;
const admin = new Pool({ connectionString: process.env.TEST_DATABASE_URL });
let database: Pool | undefined;
let app: Express | undefined;
const server = createServer((req, res) => { if (app) app(req, res); else { res.statusCode = 503; res.end(); } });
const browser = await chromium.launch({
  headless: true,
  ...(process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE ? { executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE } : {}),
});
const checks: string[] = [];
const keyA = 'synthetic-browser-credential-not-real-AAAA';
const keyB = 'synthetic-browser-credential-not-real-BBBB';
const rejectedKey = 'synthetic-browser-rejected-credential';
const validationCalls: { path: string; key: string | null; workspace: string | null }[] = [];
try {
  await admin.query(`CREATE SCHEMA ${schema}`);
  database = new Pool({ connectionString: process.env.TEST_DATABASE_URL, options: `-c search_path=${schema}` });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert(address && typeof address !== 'string');
  const origin = `http://127.0.0.1:${address.port}`;
  const options = {
    database, origin,
    authSecret: randomBytes(48).toString('base64'), activeKeyId: 'test-only',
    encryptionKeys: { 'test-only': randomBytes(32).toString('base64') },
    fetch: (async (input, init) => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
      const headers = new Headers(init?.headers);
      assert.equal(url.origin, 'https://api.anthropic.com');
      assert.equal(url.pathname, '/v1/models');
      assert.equal(init?.method, 'GET');
      validationCalls.push({ path: url.pathname, key: headers.get('authorization'), workspace: headers.get('anthropic-workspace-id') });
      const bad = headers.get('authorization') === `Bearer ${rejectedKey}`;
      return new Response(JSON.stringify(bad ? { error: { type: 'authentication_error', message: 'Invalid synthetic key.' } } : { data: [], has_more: false, first_id: null, last_id: null }), {
        status: bad ? 401 : 200, headers: { 'Content-Type': 'application/json', 'x-should-retry': 'false' },
      });
    }) as typeof fetch,
  };
  await migrateDatabase(createRuntime(options), database);
  app = createApp({ publicMode: true, publicOrigin: origin, claude: createRuntime(options) });
  app.get('/test-callback', (_req, res) => res.type('html').send('<h1>Connected</h1>'));
  const redirectUri = `${origin}/test-callback`;
  const registration = await fetch(`${origin}/api/auth/oauth2/register`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ client_name: 'ChatGPT browser test', redirect_uris: [redirectUri], grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'], token_endpoint_auth_method: 'none' }),
  });
  assert.equal(registration.status, 201);
  const { client_id: clientId } = await registration.json() as { client_id: string };
  const authorize = new URL('/api/auth/oauth2/authorize', origin);
  authorize.search = new URLSearchParams({ response_type: 'code', client_id: clientId, redirect_uri: redirectUri, resource: `${origin}/claude/mcp`, scope: AUTH_SCOPES.join(' '), state: randomUUID(), code_challenge: 'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM', code_challenge_method: 'S256' }).toString();
  const context = await browser.newContext();
  const page = await context.newPage();
  const pageErrors: string[] = [];
  page.on('pageerror', error => pageErrors.push(error.message));
  const leakedKeyUrls: string[] = [];
  page.on('request', request => { if ([keyA, keyB, rejectedKey].some(key => request.url().includes(key))) leakedKeyUrls.push('key-in-url'); });
  await page.goto(authorize.href);
  await page.waitForURL('**/sign-in?**');
  const email = `browser-${randomUUID()}@example.test`;
  const password = 'synthetic-browser-password-856321';
  await page.getByLabel('Email', { exact: true }).fill(email);
  await page.getByLabel('Password', { exact: true }).fill(password);
  await page.getByRole('button', { name: 'Create account', exact: true }).click();
  await page.waitForURL('**/account/claude-key?**');
  assert(await page.getByRole('button', { name: 'Continue connection with saved key' }).isDisabled());
  checks.push('Anonymous OAuth sign-up arrives at required key setup');

  const keyInput = page.getByLabel('Claude API key', { exact: true });
  await keyInput.fill(rejectedKey);
  await page.getByRole('button', { name: 'Validate and save key' }).click();
  await page.locator('#message.error').waitFor();
  assert.equal(await keyInput.inputValue(), '');
  assert(await page.getByRole('button', { name: 'Continue connection with saved key' }).isDisabled());
  assert(!await page.content().then(html => html.includes(rejectedKey)));
  checks.push('Rejected key is cleared and cannot complete connection');

  await keyInput.fill(keyA);
  await page.getByLabel('Anthropic workspace ID', { exact: false }).fill('workspace-browser-A');
  await page.getByRole('button', { name: 'Validate and save key' }).click();
  await page.waitForURL('**/consent?**');
  assert((await page.textContent('main'))?.includes('ChatGPT browser test'));
  assert((await page.textContent('main'))?.includes(new URL(origin).host));
  assert(!await page.content().then(html => html.includes(keyA)));
  await mkdir('.test-artifacts', { recursive: true });
  await page.screenshot({ path: '.test-artifacts/consent-desktop.png', fullPage: true });
  checks.push('Validated key continues to consent with callback destination shown');
  await page.getByRole('button', { name: 'Approve connection', exact: true }).click();
  await page.waitForURL('**/test-callback?**');
  const code = new URL(page.url()).searchParams.get('code');
  assert(code);
  const tokenResponse = await fetch(`${origin}/api/auth/oauth2/token`, {
    method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'authorization_code', client_id: clientId, code, redirect_uri: redirectUri, resource: `${origin}/claude/mcp`, code_verifier: 'dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk' }),
  });
  assert.equal(tokenResponse.status, 200);
  const tokens = await tokenResponse.json() as { access_token: string; refresh_token: string };
  assert(tokens.access_token && tokens.refresh_token);
  assert(!JSON.stringify(tokens).includes(keyA));
  checks.push('Browser consent yields a usable PKCE authorization code and separate tokens');

  await page.goto(`${origin}/account/claude-key`);
  await page.locator('#key-status').filter({ hasText: 'ending in AAAA' }).waitFor();
  assert.equal(await keyInput.inputValue(), '');
  await page.setViewportSize({ width: 390, height: 844 });
  assert(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth));
  await page.screenshot({ path: '.test-artifacts/account-mobile.png', fullPage: true });
  checks.push('Saved status is masked, secret input is empty, and mobile page fits viewport');

  await keyInput.fill(rejectedKey);
  await page.getByRole('button', { name: 'Validate and save key' }).click();
  await page.locator('#message.error').waitFor();
  assert((await page.locator('#key-status').textContent())?.includes('AAAA'));
  checks.push('Failed replacement preserves saved key in the actual UI');

  page.once('dialog', dialog => void dialog.accept());
  await page.getByRole('button', { name: 'Delete saved key', exact: true }).click();
  await page.locator('#key-status').filter({ hasText: 'No Claude API key saved.' }).waitFor();
  await page.reload();
  assert((await page.locator('#key-status').textContent())?.includes('No Claude API key saved.'));
  checks.push('Deletion persists after browser reload');

  await keyInput.fill(keyB);
  await page.getByLabel('Anthropic workspace ID', { exact: false }).fill('workspace-browser-B');
  await page.getByRole('button', { name: 'Validate and save key' }).click();
  await page.locator('#key-status').filter({ hasText: 'ending in BBBB' }).waitFor();
  await page.getByRole('button', { name: 'Sign out', exact: true }).click();
  await page.waitForURL('**/sign-in');
  await page.getByLabel('Email', { exact: true }).fill(email);
  await page.getByLabel('Password', { exact: true }).fill(password);
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await page.waitForURL('**/account/claude-key');
  await page.locator('#key-status').filter({ hasText: 'ending in BBBB' }).waitFor();
  checks.push('Sign-out and sign-in reuse the same account and replacement key');
  assert.equal(validationCalls.length, 4);
  assert(validationCalls.some(call => call.key === `Bearer ${keyA}` && call.workspace === 'workspace-browser-A'));
  assert(validationCalls.some(call => call.key === `Bearer ${keyB}` && call.workspace === 'workspace-browser-B'));
  assert.deepEqual(pageErrors, []);
  assert.deepEqual(leakedKeyUrls, []);
  checks.push('No JavaScript errors, key-bearing URLs, or inference calls during setup');
  await context.close();
  console.log(JSON.stringify({ browser: 'Chromium', passed: checks.length, checks, provider: 'injected synthetic Models API', liveAnthropicCalls: 0 }, null, 2));
} finally {
  await browser.close();
  server.closeAllConnections();
  if (server.listening) await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  if (database) await database.end();
  await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
  await admin.end();
}

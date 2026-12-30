import { timingSafeEqual } from 'node:crypto';
import express, { type Express, type Request, type Response } from 'express';
import { z } from 'zod';
import { ENROLLMENT_COOKIE, MANAGEMENT_COOKIE, MANAGEMENT_TTL_SECONDS } from '../auth/index.js';
import { CredentialError } from '../credentials/index.js';
import { ProviderError } from '../claude/provider.js';
import type { ClaudeRuntime } from '../runtime.js';
import { connectPage, errorPage, managementPage } from './pages.js';

const candidate = { apiKey: z.string().trim().min(1), workspaceId: z.string().optional() };
const enrollmentInput = z.object({ requestId: z.string().uuid(), csrfToken: z.string().min(1), ...candidate }).strict();
const cancelInput = z.object({ requestId: z.string().uuid(), csrfToken: z.string().min(1) }).strict();
const keyInput = z.object({ csrfToken: z.string().min(1), ...candidate }).strict();
const deleteInput = z.object({ csrfToken: z.string().min(1) }).strict();

export function readCookie(req: Request, name: string): string | undefined {
  const matches = (req.get('cookie') ?? '').split(';').map(part => part.trim()).filter(part => part.startsWith(`${name}=`));
  if (matches.length !== 1) return undefined;
  try { return decodeURIComponent(matches[0]!.slice(name.length + 1)); } catch { return undefined; }
}
function equalProof(actual: string, expected: string): boolean {
  const a = Buffer.from(actual), b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

/** Only sanitized application-owned errors cross the key API. */
export function credentialApiError(error: unknown): { status: number; body: { error: string; message: string } } {
  if (error instanceof CredentialError) return { status: error.status, body: { error: error.code, message: error.message } };
  if (error instanceof ProviderError) return {
    status: error.status === 429 ? 429 : error.status >= 500 ? 503 : 422,
    body: { error: error.code, message: error.message },
  };
  return { status: 503, body: { error: 'CONNECTION_SERVICE_UNAVAILABLE', message: 'The connection could not be saved or loaded. Please try again.' } };
}

export function mountAccountRoutes(app: Express, runtime: ClaudeRuntime): void {
  const { auth, vault, origin } = runtime;
  const cookieOptions = { httpOnly: true, secure: origin.startsWith('https:'), sameSite: 'lax' as const, path: '/' };
  const session = (req: Request) => auth.store.getManagementSession(readCookie(req, MANAGEMENT_COOKIE) ?? '');
  const fail = (res: Response, error: unknown) => { const safe = credentialApiError(error); res.status(safe.status).json(safe.body); };

  app.get('/connect', async (req, res) => {
    try {
      const requestId = typeof req.query.request === 'string' ? req.query.request : '';
      const enrollment = await auth.store.getEnrollment(requestId, readCookie(req, ENROLLMENT_COOKIE) ?? '');
      if (!enrollment) { errorPage(res.status(400), 'Restart this connection', 'Start Authenticate again from ChatGPT. This connection request is missing, expired, or belongs to a different browser.'); return; }
      connectPage(res, { ...enrollment, policy: runtime.maintenance.policy });
    } catch { errorPage(res.status(503), 'Connection temporarily unavailable', 'The connection service could not be reached. Please try again.'); }
  });
  app.get('/connection', async (req, res) => {
    try {
      const current = await session(req);
      if (!current) {
        errorPage(res, req.query.deleted === '1' ? 'Connection deleted' : 'Connect from ChatGPT', req.query.deleted === '1'
          ? 'The stored API key was removed and this connection was revoked. Start Authenticate from ChatGPT to create a new connection.'
          : 'Add Claude MCP in ChatGPT and choose Authenticate to enter your Anthropic API key. There is no account to sign in to. If your previous browser session expired, reconnect and enter your key again.');
        return;
      }
      managementPage(res, { policy: runtime.maintenance.policy, expiresAt: current.expiresAt, status: await vault.status(current.connectionId), csrfToken: current.csrfToken });
    } catch { errorPage(res.status(503), 'Settings temporarily unavailable', 'Your connection settings could not be loaded. Please try again.'); }
  });
  // Old bookmarks have a safe destination, but old account/auth APIs are gone.
  app.get('/account/claude-key', (_req, res) => res.redirect(302, '/connection'));
  app.get(['/sign-in', '/consent', '/auth/error'], (_req, res) => errorPage(res.status(410), 'Start a new connection', 'Password sign-in has been removed. Start Authenticate from ChatGPT to connect with an Anthropic API key.'));

  app.use('/api/connection', (req, res, next) => {
    if (!['GET', 'HEAD'].includes(req.method)) {
      if (req.get('origin') !== origin) { res.status(403).json({ error: 'ORIGIN_NOT_ALLOWED', message: 'Submit this change from the connection page.' }); return; }
      if (!req.is('application/json')) { res.status(415).json({ error: 'JSON_REQUIRED', message: 'A JSON request is required.' }); return; }
    }
    next();
  }, express.json({ limit: 4_500_000 }));

  app.post('/api/connection/enroll', async (req, res) => {
    try {
      const input = enrollmentInput.safeParse(req.body);
      if (!input.success) { res.status(400).json({ error: 'INVALID_CONNECTION_INPUT', message: 'Provide your API key using the connection form.' }); return; }
      const binding = readCookie(req, ENROLLMENT_COOKIE) ?? '';
      const pending = await auth.store.getEnrollment(input.data.requestId, binding);
      if (!pending || !equalProof(input.data.csrfToken, pending.csrfToken)) { res.status(403).json({ error: 'INVALID_CONNECTION_REQUEST', message: 'Restart Authenticate from ChatGPT to continue.' }); return; }
      const completed = await auth.store.completeEnrollment(input.data.requestId, binding, async (connectionId, transaction) => {
        await runtime.vaultForDatabase(transaction).save(connectionId, {
          apiKey: input.data.apiKey, ...(input.data.workspaceId ? { workspaceId: input.data.workspaceId } : {}),
        });
      });
      res.cookie(MANAGEMENT_COOKIE, completed.managementToken, { ...cookieOptions, maxAge: MANAGEMENT_TTL_SECONDS * 1000 });
      res.clearCookie(ENROLLMENT_COOKIE, cookieOptions);
      res.json({ redirect: true, url: completed.redirectUrl });
    } catch (error) { fail(res, error); }
  });
  app.post('/api/connection/cancel', async (req, res) => {
    try {
      const input = cancelInput.safeParse(req.body);
      if (!input.success) { res.status(400).json({ error: 'INVALID_CONNECTION_INPUT', message: 'Use the connection form to cancel.' }); return; }
      const binding = readCookie(req, ENROLLMENT_COOKIE) ?? '';
      const pending = await auth.store.getEnrollment(input.data.requestId, binding);
      if (!pending || !equalProof(input.data.csrfToken, pending.csrfToken)) { res.status(403).json({ error: 'INVALID_CONNECTION_REQUEST', message: 'This connection request is no longer available.' }); return; }
      const url = await auth.store.cancelEnrollment(input.data.requestId, binding);
      res.clearCookie(ENROLLMENT_COOKIE, cookieOptions);
      res.json({ redirect: true, url });
    } catch (error) { fail(res, error); }
  });
  app.get('/api/connection', async (req, res) => {
    try {
      const current = await session(req);
      if (!current) { res.status(401).json({ error: 'CONNECTION_SESSION_REQUIRED', message: 'Reconnect from ChatGPT to manage a connection in this browser.' }); return; }
      res.json({ credential: await vault.status(current.connectionId), csrfToken: current.csrfToken });
    } catch (error) { fail(res, error); }
  });
  app.put('/api/connection/key', async (req, res) => {
    try {
      const current = await session(req);
      if (!current) { res.status(401).json({ error: 'CONNECTION_SESSION_REQUIRED', message: 'Reconnect from ChatGPT to manage a connection in this browser.' }); return; }
      const input = keyInput.safeParse(req.body);
      if (!input.success) { res.status(400).json({ error: 'INVALID_CONNECTION_INPUT', message: 'Provide a replacement key using the connection form.' }); return; }
      if (!equalProof(input.data.csrfToken, current.csrfToken)) { res.status(403).json({ error: 'INVALID_CONNECTION_REQUEST', message: 'Reload the connection settings page and try again.' }); return; }
      res.json({ credential: await runtime.saveConnectionKey(current.connectionId, {
        apiKey: input.data.apiKey, ...(input.data.workspaceId ? { workspaceId: input.data.workspaceId } : {}),
      }) });
    } catch (error) { fail(res, error); }
  });
  app.delete('/api/connection', async (req, res) => {
    try {
      const current = await session(req);
      if (!current) { res.status(401).json({ error: 'CONNECTION_SESSION_REQUIRED', message: 'Reconnect from ChatGPT to manage a connection in this browser.' }); return; }
      const input = deleteInput.safeParse(req.body);
      if (!input.success || !equalProof(input.data.csrfToken, current.csrfToken)) { res.status(403).json({ error: 'INVALID_CONNECTION_REQUEST', message: 'Delete this connection from its settings page.' }); return; }
      await auth.store.revokeConnection(current.connectionId);
      res.clearCookie(MANAGEMENT_COOKIE, cookieOptions);
      res.json({ deleted: true });
    } catch (error) { fail(res, error); }
  });
}

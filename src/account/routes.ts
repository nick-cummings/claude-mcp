import express, { type Express, type Request, type Response } from 'express';
import { fromNodeHeaders } from 'better-auth/node';
import { z } from 'zod';
import { authUrls, verifySignedOAuthQuery, type Auth } from '../auth/index.js';
import { CredentialError, type CredentialVault } from '../credentials/index.js';
import { ProviderError } from '../claude/provider.js';
import { consentPage, errorPage, keyPage, signInPage } from './pages.js';

const keyInput = z.object({ apiKey: z.string().min(1), workspaceId: z.string().optional() }).strict();

/** Only these sanitized, application-owned errors can cross the credential API. */
export function credentialApiError(error: unknown): { status: number; body: { error: string; message: string } } {
  if (error instanceof CredentialError) {
    return {
      status: error.status,
      body: { error: error.code, message: error.message },
    };
  }
  if (error instanceof ProviderError) {
    // A provider 401 does not invalidate the browser session or MCP connection.
    return { status: error.status === 429 ? 429 : error.status >= 500 ? 503 : 422, body: { error: error.code, message: error.message } };
  }
  return { status: 503, body: { error: 'CREDENTIAL_SERVICE_UNAVAILABLE', message: 'The key could not be saved or loaded. Please try again. Your key has not been included in this error.' } };
}

export function mountAccountRoutes(app: Express, options: { auth: Auth; vault: CredentialVault; origin: string }): void {
  const { auth, vault } = options;
  const urls = authUrls(options.origin);

  async function session(req: Request, res: Response) {
    const result = await auth.api.getSession({
      headers: fromNodeHeaders(req.headers),
      query: { disableCookieCache: true },
      returnHeaders: true,
    });
    for (const cookie of result.headers.getSetCookie()) res.append('Set-Cookie', cookie);
    return result.response;
  }

  async function pendingQuery(req: Request): Promise<string | null> {
    const url = new URL(req.originalUrl, urls.origin);
    if (![...url.searchParams.keys()].some(key => key === 'sig' || key === 'ba_param' || key === 'client_id')) return null;
    const query = await verifySignedOAuthQuery(auth, url.href);
    if (!query) throw new Error('INVALID_OAUTH_QUERY');
    return query.toString();
  }

  app.get('/sign-in', async (req, res) => {
    try { signInPage(res, await pendingQuery(req)); }
    catch { errorPage(res.status(400), 'Restart this connection', 'The connection request was changed or is no longer valid. Start Connect again from ChatGPT.'); }
  });

  app.get('/account/claude-key', async (req, res) => {
    try {
      const oauthQuery = await pendingQuery(req);
      const current = await session(req, res);
      if (!current) { res.redirect(`/sign-in${oauthQuery ? `?${oauthQuery}` : ''}`); return; }
      keyPage(res, { name: current.user.name, status: await vault.status(current.user.id), oauthQuery });
    } catch (error) {
      const invalid = error instanceof Error && error.message === 'INVALID_OAUTH_QUERY';
      errorPage(res.status(invalid ? 400 : 503), invalid ? 'Restart this connection' : 'Account temporarily unavailable', invalid ? 'Start Connect again from ChatGPT to continue with a valid connection request.' : 'Your account could not be loaded. Please try again.');
    }
  });

  app.get('/consent', async (req, res) => {
    try {
      const oauthQuery = await pendingQuery(req);
      if (!oauthQuery) throw new Error('INVALID_OAUTH_QUERY');
      const current = await session(req, res);
      if (!current) { res.redirect(`/sign-in?${oauthQuery}`); return; }
      if (!await vault.hasUsableKey(current.user.id)) { res.redirect(`/account/claude-key?${oauthQuery}`); return; }
      const params = new URLSearchParams(oauthQuery);
      const client = await auth.api.getOAuthClientPublic({ headers: fromNodeHeaders(req.headers), query: { client_id: params.get('client_id') ?? '' } });
      const callback = new URL(params.get('redirect_uri') ?? '');
      consentPage(res, {
        clientName: client.client_name ?? 'Unnamed application',
        callback: callback.host || callback.href,
        scope: params.get('scope') ?? '', oauthQuery,
      });
    } catch { errorPage(res.status(400), 'Restart this connection', 'This authorization request could not be verified. Start Connect again from ChatGPT.'); }
  });

  app.get('/auth/error', (_req, res) => errorPage(res.status(400), 'Connection could not be completed', 'Open account settings to check your saved key, then start Connect again from ChatGPT.'));

  app.use('/api/account', (req, res, next) => {
    // State-changing requests must originate on our own account page. In
    // particular, never treat a model-supplied owner ID as an identity selector.
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      if (req.get('origin') !== urls.origin) { res.status(403).json({ error: 'ORIGIN_NOT_ALLOWED', message: 'Submit this change from the account page.' }); return; }
      if (!req.is('application/json')) { res.status(415).json({ error: 'JSON_REQUIRED', message: 'A JSON request is required.' }); return; }
    }
    next();
  }, express.json());

  app.get('/api/account', async (req, res) => {
    try {
      const current = await session(req, res);
      if (!current) { res.status(401).json({ error: 'SIGN_IN_REQUIRED', message: 'Sign in to manage your key.' }); return; }
      res.json({ account: { name: current.user.name }, credential: await vault.status(current.user.id) });
    } catch (error) { const safe = credentialApiError(error); res.status(safe.status).json(safe.body); }
  });

  app.put('/api/account/claude-key', async (req, res) => {
    try {
      const current = await session(req, res);
      if (!current) { res.status(401).json({ error: 'SIGN_IN_REQUIRED', message: 'Sign in to manage your key.' }); return; }
      const input = keyInput.safeParse(req.body);
      if (!input.success) { res.status(400).json({ error: 'INVALID_CREDENTIAL_INPUT', message: 'Provide an API key and, when needed, an Anthropic workspace ID.' }); return; }
      res.json({ credential: await vault.save(current.user.id, { apiKey: input.data.apiKey, ...(input.data.workspaceId ? { workspaceId: input.data.workspaceId } : {}) }) });
    } catch (error) { const safe = credentialApiError(error); res.status(safe.status).json(safe.body); }
  });

  app.delete('/api/account/claude-key', async (req, res) => {
    try {
      const current = await session(req, res);
      if (!current) { res.status(401).json({ error: 'SIGN_IN_REQUIRED', message: 'Sign in to manage your key.' }); return; }
      // Reject selectors even though the owner always comes from the session.
      if (req.body && Object.keys(req.body).length) { res.status(400).json({ error: 'INVALID_CREDENTIAL_INPUT', message: 'Delete operates on the signed-in account only.' }); return; }
      await vault.delete(current.user.id);
      res.json({ credential: await vault.status(current.user.id) });
    } catch (error) { const safe = credentialApiError(error); res.status(safe.status).json(safe.body); }
  });
}

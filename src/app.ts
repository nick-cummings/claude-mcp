import { timingSafeEqual } from 'node:crypto';
import express, { type ErrorRequestHandler } from 'express';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { createProbeServer } from './probe.js';
import { fixtureNames, getFixture } from './fixtures.js';
import type { Downloader } from './download.js';
import { toNodeHandler, fromNodeHeaders } from 'better-auth/node';
import { authUrls, createMcpAccessVerifier, getProtectedResourceMetadata } from './auth/index.js';
import { mountAccountRoutes } from './account/routes.js';
import { errorPage } from './account/pages.js';
import { createClaudeServer } from './claude/server.js';
import { runtimeFromEnvironment, type ClaudeRuntime } from './runtime.js';

export type AppOptions = {
  bearerToken?: string; publicOrigin?: string; publicMode?: boolean;
  downloader?: Downloader;
  claude?: ClaudeRuntime;
  claudeConfigurationError?: boolean;
};

function equalToken(actual: string | undefined, expected: string | undefined): boolean {
  if (!actual || !expected || expected.length < 24) return false;
  const a = Buffer.from(actual), b = Buffer.from(`Bearer ${expected}`);
  return a.length === b.length && timingSafeEqual(a, b);
}

export function createApp(options: AppOptions = {}) {
  const app = express();
  app.disable('x-powered-by');
  let publicOrigin: string | undefined;
  if (options.publicOrigin) {
    const url = new URL(options.publicOrigin);
    if (url.username || url.password || url.pathname !== '/' || url.search || url.hash || (url.protocol !== 'https:' && !(url.protocol === 'http:' && ['localhost', '127.0.0.1'].includes(url.hostname)))) throw new Error('PROBE_PUBLIC_ORIGIN must be an HTTPS origin, or localhost for development.');
    publicOrigin = url.origin;
  }
  const publicMode = options.publicMode === true;

  app.use((_req, res, next) => { res.setHeader('X-Content-Type-Options', 'nosniff'); res.setHeader('Cache-Control', 'no-store'); next(); });
  app.get('/', (_req, res) => res.json({ name: 'claude-mcp', phase: options.claude ? 'M1' : 'M0', description: 'Claude collaboration with per-user credentials and an independent file-transfer probe.', endpoint: '/mcp', claude_endpoint: '/claude/mcp', account_url: '/account/claude-key', claude_configured: Boolean(options.claude), fixtures: fixtureNames, public_mode: publicMode }));
  app.get('/healthz', (_req, res) => res.json({ status: 'ok', phase: options.claude ? 'M1' : 'M0', claude_configured: Boolean(options.claude), claude_configuration_error: options.claudeConfigurationError ?? false }));

  if (options.claude) {
    const runtime = options.claude;
    const urls = authUrls(runtime.origin);
    const authHandler = toNodeHandler(runtime.auth);
    // Keep the auth handler before any body parser. The library owns OAuth,
    // sign-in, session cookies, and the public authorization metadata routes.
    app.all('/api/auth/*splat', authHandler);
    app.get(['/.well-known/oauth-authorization-server/api/auth', '/.well-known/openid-configuration/api/auth'], authHandler);
    app.get(['/.well-known/oauth-protected-resource/claude/mcp', '/.well-known/oauth-protected-resource'], async (_req, res) => {
      res.json(await getProtectedResourceMetadata(runtime.auth));
    });
    mountAccountRoutes(app, runtime);
    const verifyAccess = createMcpAccessVerifier(runtime.auth);
    app.use('/claude/mcp', async (req, res, next) => {
      const origin = req.get('origin');
      if (origin && ![urls.origin, 'https://chatgpt.com', 'https://chat.openai.com'].includes(origin)) { res.status(403).json({ error: 'ORIGIN_NOT_ALLOWED' }); return; }
      try {
        const identity = await verifyAccess(new Request(new URL(req.originalUrl, urls.origin), { method: req.method, headers: fromNodeHeaders(req.headers) }));
        res.locals.claudeOwnerId = identity.userId;
        next();
      } catch (error) {
        // Do not serialize arbitrary SDK exceptions or token values. Preserve
        // only standards challenge headers and a safe auth error category.
        const candidate = typeof error === 'object' && error !== null ? error as { statusCode?: number; headers?: HeadersInit } : {};
        if (candidate.statusCode !== 401 && candidate.statusCode !== 403) { res.status(503).json({ error: 'AUTH_SERVICE_UNAVAILABLE', message: 'Connection verification is temporarily unavailable. Please retry.' }); return; }
        const status = candidate.statusCode;
        const headers = new Headers(candidate.headers);
        for (const name of ['www-authenticate', 'dpop-nonce']) { const value = headers.get(name); if (value) res.setHeader(name, value); }
        if (!res.hasHeader('WWW-Authenticate')) res.setHeader('WWW-Authenticate', `Bearer resource_metadata="${urls.resourceMetadata}", scope="claude:interact"`);
        res.status(status).json({ error: status === 403 ? 'INSUFFICIENT_SCOPE' : 'AUTHENTICATION_REQUIRED', message: 'Connect Claude MCP with OAuth to use this endpoint.' });
      }
    });
    // Match Vercel's documented 4.5 MB request-body ceiling. File bytes use
    // download references in the independent probe, not JSON/base64 here.
    app.use('/claude/mcp', express.json({ limit: 4_500_000 }));
    app.post('/claude/mcp', async (req, res) => {
      const server = createClaudeServer({ ownerId: res.locals.claudeOwnerId as string, ...runtime });
      const transport = new StreamableHTTPServerTransport({ enableJsonResponse: true });
      res.on('close', () => { void transport.close(); void server.close(); });
      try { await server.connect(transport); await transport.handleRequest(req, res, req.body); }
      catch { if (!res.headersSent) res.status(500).json({ jsonrpc: '2.0', id: null, error: { code: -32603, message: 'Claude request could not be completed.' } }); }
    });
    app.all('/claude/mcp', (_req, res) => { res.setHeader('Allow', 'POST'); res.status(405).json({ error: 'METHOD_NOT_ALLOWED' }); });
  } else {
    app.all('/claude/mcp', (_req, res) => res.status(503).json({ error: 'CLAUDE_SETUP_REQUIRED', message: 'The service operator must configure authentication and secure credential storage before this endpoint can be connected.' }));
    app.get(['/sign-in', '/consent', '/account/claude-key'], (_req, res) => errorPage(res.status(503), 'Account setup is not available yet', 'The service operator needs to connect the account database and configure secure credential storage. The existing file-test plugin remains available.'));
  }
  app.get('/fixtures/:name', (req, res) => {
    const fixture = getFixture(req.params.name);
    if (!fixture) { res.status(404).json({ error: 'FIXTURE_NOT_FOUND' }); return; }
    res.type(fixture.mimeType).setHeader('Content-Disposition', `attachment; filename="${fixture.name}"`);
    res.send(fixture.data);
  });

  app.use('/mcp', (req, res, next) => {
    const origin = req.get('origin');
    if (origin && origin !== publicOrigin && !['https://chatgpt.com', 'https://chat.openai.com'].includes(origin)) { res.status(403).json({ error: 'ORIGIN_NOT_ALLOWED' }); return; }
    if (equalToken(req.get('authorization'), options.bearerToken) || publicMode) { next(); return; }
    res.setHeader('WWW-Authenticate', 'Bearer realm="claude-mcp-file-probe"');
    res.status(401).json({ error: 'AUTHENTICATION_REQUIRED', message: 'Provide the configured bearer token, or enable public mode with PROBE_PUBLIC_MODE=true.' });
  });
  app.use('/mcp', express.json({ limit: '128kb' }));
  app.post('/mcp', async (req, res) => {
    const server = createProbeServer({
      ...(publicOrigin ? { publicOrigin } : {}),
      publicMode,
      ...(options.downloader ? { downloader: options.downloader } : {}),
    });
    const transport = new StreamableHTTPServerTransport({ enableJsonResponse: true });
    res.on('close', () => { void transport.close(); void server.close(); });
    try {
      await server.connect(transport);
      await transport.handleRequest(req, res, req.body);
    } catch {
      if (!res.headersSent) res.status(500).json({ jsonrpc: '2.0', id: null, error: { code: -32603, message: 'Internal probe error.' } });
    }
  });
  app.all('/mcp', (_req, res) => { res.setHeader('Allow', 'POST'); res.status(405).json({ error: 'METHOD_NOT_ALLOWED', message: 'This stateless MCP endpoint accepts POST requests.' }); });
  const errorHandler: ErrorRequestHandler = (error: unknown, _req, res, _next) => {
    const status = typeof error === 'object' && error !== null && 'status' in error && error.status === 413 ? 413 : 400;
    if (!res.headersSent) res.status(status).json({ error: status === 413 ? 'REQUEST_TOO_LARGE' : 'INVALID_REQUEST' });
  };
  app.use(errorHandler);
  return app;
}

let configured: ReturnType<typeof runtimeFromEnvironment>;
let claudeConfigurationError = false;
try { configured = runtimeFromEnvironment(); }
catch { claudeConfigurationError = true; /* Keep the independent probe usable; expose only a safe health flag. */ }
export default createApp({
  ...(process.env.PROBE_BEARER_TOKEN ? { bearerToken: process.env.PROBE_BEARER_TOKEN } : {}),
  ...(process.env.PROBE_PUBLIC_ORIGIN ? { publicOrigin: process.env.PROBE_PUBLIC_ORIGIN } : {}),
  publicMode: process.env.PROBE_PUBLIC_MODE === 'true',
  ...(configured ? { claude: configured.runtime } : {}),
  claudeConfigurationError,
});

import { timingSafeEqual } from 'node:crypto';
import express, { type ErrorRequestHandler } from 'express';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { withoutOptionalPreview } from './claude/results.js';
import { createProbeServer } from './probe.js';
import { fixtureNames, getFixture } from './fixtures.js';
import type { Downloader } from './download.js';
import { authUrls, createMcpAccessVerifier, getProtectedResourceMetadata, type AuthenticatedConnection } from './auth/index.js';
import { mountAccountRoutes } from './account/routes.js';
import { errorPage } from './account/pages.js';
import { createClaudeServer, MAX_MCP_RESPONSE_BYTES, RELAY_VERSION } from './claude/server.js';
import { PRODUCTION_DEADLINE_MS, type RequestScope } from './claude/execution.js';
import { runtimeFromEnvironment, type ClaudeRuntime } from './runtime.js';

export type AppOptions = {
  cronSecret?: string;
  bearerToken?: string; publicOrigin?: string; publicMode?: boolean;
  downloader?: Downloader;
  claude?: ClaudeRuntime;
  claudeConfigurationError?: boolean;
  requestTimeoutMs?: number;
  onInterruption?: RequestScope['onInterruption'];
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
  const phase = options.claude ? 'M21' : 'M0';

  app.use((_req, res, next) => { res.setHeader('X-Content-Type-Options', 'nosniff'); res.setHeader('Cache-Control', 'no-store'); next(); });
  app.get('/', (_req, res) => res.json({ name: 'claude-mcp', phase, description: 'Claude file and text relay with encrypted API keys and an independent file-transfer probe.', endpoint: '/mcp', claude_endpoint: '/claude/mcp', connection_url: '/connection', claude_configured: Boolean(options.claude), fixtures: fixtureNames, public_mode: publicMode }));
  app.get('/healthz', (_req, res) => res.json({ status: 'ok', phase, version: RELAY_VERSION, claude_configured: Boolean(options.claude), claude_configuration_error: options.claudeConfigurationError ?? false }));

  if (options.claude) {
    const runtime = options.claude;
    const urls = authUrls(runtime.origin);
    app.get('/api/maintenance', async (req, res) => {
      if (req.method !== 'GET' || !equalToken(req.get('authorization'), options.cronSecret)) {
        res.status(401).json({ error: 'AUTHENTICATION_REQUIRED' });
        return;
      }
      try { res.json(await runtime.maintenance.run()); }
      catch { res.status(503).json({ error: 'MAINTENANCE_FAILED' }); }
    });
    // SDK endpoint handlers own OAuth validation; no password or user-account routes.
    app.use(runtime.auth.router);
    app.get(['/.well-known/oauth-protected-resource/claude/mcp', '/.well-known/oauth-protected-resource'], async (_req, res) => {
      res.json(await getProtectedResourceMetadata(runtime.auth));
    });
    mountAccountRoutes(app, runtime);
    const verifyAccess = createMcpAccessVerifier(runtime.auth);
    app.use('/claude/mcp', async (req, res, next) => {
      // Include authentication and input parsing in the hosting budget.
      // A completed request body does not mean the caller disconnected.
      const client = new AbortController();
      req.once('error', () => client.abort());
      req.once('aborted', () => client.abort());
      res.once('close', () => { if (!res.writableFinished) client.abort(); });
      res.locals.scope = {
        signal: client.signal, started: performance.now(),
        ...(options.onInterruption ? { onInterruption: options.onInterruption } : {}),
        ...(options.requestTimeoutMs !== undefined ? { timeoutMs: options.requestTimeoutMs } : {}),
      } satisfies RequestScope;
      const origin = req.get('origin');
      if (origin && ![urls.origin, 'https://chatgpt.com', 'https://chat.openai.com'].includes(origin)) { res.status(403).json({ error: 'ORIGIN_NOT_ALLOWED' }); return; }
      try {
        const identity = await verifyAccess(new Request(new URL(req.originalUrl, urls.origin), { method: req.method, headers: new Headers(Object.entries(req.headers).flatMap(([name, value]) => value === undefined ? [] : Array.isArray(value) ? value.map(item => [name, item] as [string, string]) : [[name, value] as [string, string]])) }));
        if (client.signal.aborted) return;
        res.locals.identity = identity;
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
    // download references, not JSON/base64 in incoming tool arguments.
    app.use('/claude/mcp', express.json({ limit: 4_500_000 }));
    app.post('/claude/mcp', async (req, res) => {
      const { connectionId, grantId, grantStatus }: AuthenticatedConnection = res.locals.identity;
      const scope: RequestScope = res.locals.scope;
      if (scope.signal.aborted) return;
      const server = createClaudeServer({ ownerId: connectionId, grantId, grantStatus, ...runtime, request: scope,
        lifecycle: runtime.maintenance.forOwner(connectionId),
        ...(options.downloader ? { downloader: options.downloader } : {}),
      });
      const transport = new WebStandardStreamableHTTPServerTransport({ enableJsonResponse: true });
      // In JSON mode the SDK may drop its response resolver on transport
      // close. Let the HTTP handler settle even when no response can be sent.
      const disconnected = new Promise<undefined>(resolve => {
        scope.signal.addEventListener('abort', () => resolve(undefined), { once: true });
      });
      try {
        await server.connect(transport);
        const headers = new Headers(Object.entries(req.headers).flatMap(([name, value]) => value === undefined ? [] : Array.isArray(value) ? value.map(item => [name, item] as [string, string]) : [[name, value] as [string, string]]));
        if (scope.signal.aborted) return;
        const request = new Request(new URL(req.originalUrl, urls.origin), { method: req.method, headers, signal: scope.signal });
        const response = await Promise.race([transport.handleRequest(request, { parsedBody: req.body }), disconnected]);
        if (!response || scope.signal.aborted) return;
        let body = Buffer.from(await response.arrayBuffer());
        // The SDK can aggregate a JSON-RPC batch. Measure its complete HTTP
        // response, including JSON escaping and every embedded resource.
        if (body.length > MAX_MCP_RESPONSE_BYTES) {
          type Reply = { id: string | number | null; result?: CallToolResult };
          const replies = JSON.parse(body.toString('utf8')) as Reply | Reply[];
          if (Array.isArray(replies)) {
            // A preview can fit in its own reply but overflow the combined batch.
            for (const entry of replies) {
              if (entry.result?.structuredContent) entry.result = withoutOptionalPreview(entry.result);
            }
            body = Buffer.from(JSON.stringify(replies));
          }
          const tooLarge = (reply: Reply) => ({ jsonrpc: '2.0', id: reply.id, error: { code: -32603, message: 'The combined MCP reply exceeds Vercel’s 4.5 MB response limit. Some calls may already have incurred charges. Do not repeat automatically.' } });
          if (body.length > MAX_MCP_RESPONSE_BYTES) {
            body = Buffer.from(JSON.stringify(Array.isArray(replies) ? replies.map(tooLarge) : tooLarge(replies)), 'utf8');
          }
          if (body.length > MAX_MCP_RESPONSE_BYTES) throw new Error('MCP error response exceeds host limit.');
        }
        response.headers.forEach((value, name) => res.setHeader(name, value));
        res.status(response.status).send(body);
      }
      catch { if (!scope.signal.aborted && !res.headersSent) res.status(500).json({ jsonrpc: '2.0', id: null, error: { code: -32603, message: 'Claude request could not be completed.' } }); }
      finally { await server.close(); }
    });
    app.all('/claude/mcp', (_req, res) => { res.setHeader('Allow', 'POST'); res.status(405).json({ error: 'METHOD_NOT_ALLOWED' }); });
  } else {
    app.all('/claude/mcp', (_req, res) => res.status(503).json({ error: 'CLAUDE_SETUP_REQUIRED', message: 'The service operator must configure connection authorization and secure credential storage before this endpoint can be connected.' }));
    app.get(['/connect', '/connection', '/account/claude-key'], (_req, res) => errorPage(res.status(503), 'Connection setup is not available yet', 'The service operator needs to configure the database and encrypted key storage. The existing file-test plugin remains available.'));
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
  ...(process.env.CRON_SECRET ? { cronSecret: process.env.CRON_SECRET } : {}),
  ...(process.env.PROBE_BEARER_TOKEN ? { bearerToken: process.env.PROBE_BEARER_TOKEN } : {}),
  ...(process.env.PROBE_PUBLIC_ORIGIN ? { publicOrigin: process.env.PROBE_PUBLIC_ORIGIN } : {}),
  publicMode: process.env.PROBE_PUBLIC_MODE === 'true',
  ...(configured ? { claude: configured.runtime } : {}),
  ...(process.env.VERCEL === '1' ? {
    requestTimeoutMs: PRODUCTION_DEADLINE_MS,
    onInterruption: event => console.info(JSON.stringify(event)),
  } : {}),
  claudeConfigurationError,
});

import { timingSafeEqual } from 'node:crypto';
import express, { type ErrorRequestHandler } from 'express';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { createProbeServer } from './probe.js';
import { fixtureNames, getFixture } from './fixtures.js';
import type { Downloader } from './download.js';

export type AppOptions = {
  bearerToken?: string; publicOrigin?: string; publicTestUntil?: string;
  anthropicKeyConfigured?: boolean; downloader?: Downloader; now?: () => number;
};
const MAX_PUBLIC_DURATION_MS = 7 * 24 * 60 * 60 * 1000;

function equalToken(actual: string | undefined, expected: string | undefined): boolean {
  if (!actual || !expected || expected.length < 24) return false;
  const a = Buffer.from(actual), b = Buffer.from(`Bearer ${expected}`);
  return a.length === b.length && timingSafeEqual(a, b);
}

export function createApp(options: AppOptions = {}) {
  const app = express();
  app.disable('x-powered-by');
  const now = options.now ?? Date.now;
  let publicOrigin: string | undefined;
  if (options.publicOrigin) {
    const url = new URL(options.publicOrigin);
    if (url.username || url.password || url.pathname !== '/' || url.search || url.hash || (url.protocol !== 'https:' && !(url.protocol === 'http:' && ['localhost', '127.0.0.1'].includes(url.hostname)))) throw new Error('PROBE_PUBLIC_ORIGIN must be an HTTPS origin, or localhost for development.');
    publicOrigin = url.origin;
  }
  const expiresAt = options.publicTestUntil ? Date.parse(options.publicTestUntil) : NaN;
  const validPublicConfiguration = Number.isFinite(expiresAt) && expiresAt <= now() + MAX_PUBLIC_DURATION_MS && !options.anthropicKeyConfigured;
  const publicMode = () => validPublicConfiguration && expiresAt > now();

  app.use((_req, res, next) => { res.setHeader('X-Content-Type-Options', 'nosniff'); res.setHeader('Cache-Control', 'no-store'); next(); });
  app.get('/', (_req, res) => res.json({ name: 'claude-mcp-file-probe', phase: 'M0', description: 'Synthetic file-transfer compatibility probe. No Claude API calls.', endpoint: '/mcp', fixtures: fixtureNames, public_test_until: publicMode() ? new Date(expiresAt).toISOString() : null }));
  app.get('/healthz', (_req, res) => res.json({ status: 'ok', phase: 'M0' }));
  app.get('/fixtures/:name', (req, res) => {
    const fixture = getFixture(req.params.name);
    if (!fixture) { res.status(404).json({ error: 'FIXTURE_NOT_FOUND' }); return; }
    res.type(fixture.mimeType).setHeader('Content-Disposition', `attachment; filename="${fixture.name}"`);
    res.send(fixture.data);
  });

  app.use('/mcp', (req, res, next) => {
    if (options.publicTestUntil && options.anthropicKeyConfigured) { res.status(503).json({ error: 'UNSAFE_PROBE_CONFIGURATION', message: 'Public test mode cannot coexist with an Anthropic API key.' }); return; }
    const origin = req.get('origin');
    if (origin && origin !== publicOrigin && !['https://chatgpt.com', 'https://chat.openai.com'].includes(origin)) { res.status(403).json({ error: 'ORIGIN_NOT_ALLOWED' }); return; }
    if (equalToken(req.get('authorization'), options.bearerToken)) { res.locals.syntheticOnly = false; next(); return; }
    if (publicMode()) { res.locals.syntheticOnly = true; next(); return; }
    res.setHeader('WWW-Authenticate', 'Bearer realm="claude-mcp-file-probe"');
    res.status(401).json({ error: 'AUTHENTICATION_REQUIRED', message: 'Provide the configured bearer token. The synthetic public test window is disabled or expired.' });
  });
  app.use('/mcp', express.json({ limit: '128kb' }));
  app.post('/mcp', async (req, res) => {
    const server = createProbeServer({
      syntheticOnly: Boolean(res.locals.syntheticOnly),
      ...(publicOrigin ? { publicOrigin } : {}),
      ...(publicMode() ? { publicTestUntil: new Date(expiresAt).toISOString() } : {}),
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

export default createApp({
  ...(process.env.PROBE_BEARER_TOKEN ? { bearerToken: process.env.PROBE_BEARER_TOKEN } : {}),
  ...(process.env.PROBE_PUBLIC_ORIGIN ? { publicOrigin: process.env.PROBE_PUBLIC_ORIGIN } : {}),
  ...(process.env.PROBE_PUBLIC_TEST_UNTIL ? { publicTestUntil: process.env.PROBE_PUBLIC_TEST_UNTIL } : {}),
  anthropicKeyConfigured: Boolean(process.env.ANTHROPIC_API_KEY),
});

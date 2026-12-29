import { timingSafeEqual } from 'node:crypto';
import express, { type ErrorRequestHandler } from 'express';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { createProbeServer } from './probe.js';
import { fixtureNames, getFixture } from './fixtures.js';
import type { Downloader } from './download.js';

export type AppOptions = {
  bearerToken?: string; publicOrigin?: string; publicMode?: boolean;
  downloader?: Downloader;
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
  app.get('/', (_req, res) => res.json({ name: 'claude-mcp-file-probe', phase: 'M0', description: 'File-transfer compatibility probe. No Claude API calls.', endpoint: '/mcp', fixtures: fixtureNames, public_mode: publicMode }));
  app.get('/healthz', (_req, res) => res.json({ status: 'ok', phase: 'M0' }));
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

export default createApp({
  ...(process.env.PROBE_BEARER_TOKEN ? { bearerToken: process.env.PROBE_BEARER_TOKEN } : {}),
  ...(process.env.PROBE_PUBLIC_ORIGIN ? { publicOrigin: process.env.PROBE_PUBLIC_ORIGIN } : {}),
  publicMode: process.env.PROBE_PUBLIC_MODE === 'true',
});

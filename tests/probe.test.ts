import { createHash } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { createApp, type AppOptions } from '../src/app.js';
import { inspectFiles } from '../src/probe.js';
import { getFixture, fixtureNames, SYNTHETIC_MARKER } from '../src/fixtures.js';
import { MAX_BATCH_BYTES, MAX_FILE_BYTES } from '../src/download.js';

const bearerToken = 'test-only-bearer-token-32-characters';
const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close(); vi.restoreAllMocks(); vi.unstubAllEnvs(); });

async function start(options: AppOptions = { bearerToken }) {
  return startApp(createApp(options));
}

async function startApp(app: ReturnType<typeof createApp>) {
  const server = app.listen(0, '127.0.0.1');
  await new Promise<void>(resolve => server.once('listening', resolve));
  cleanup.push(() => new Promise<void>((resolve, reject) => { server.closeAllConnections(); server.close(error => error ? reject(error) : resolve()); }));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Missing bound address');
  return `http://127.0.0.1:${address.port}`;
}

async function connect(origin: string, token?: string) {
  const client = new Client({ name: 'probe-test-client', version: '0.0.1' });
  const transport = new StreamableHTTPClientTransport(new URL('/mcp', origin), token ? { requestInit: { headers: { Authorization: `Bearer ${token}` } } } : {});
  await client.connect(transport);
  cleanup.push(() => client.close());
  return client;
}

describe('MCP protocol and authentication', () => {
  it('requires a token when public mode is absent or disabled', async () => {
    for (const options of [{}, { publicMode: false }]) {
      const origin = await start(options);
      const response = await fetch(`${origin}/mcp`, { method: 'POST' });
      expect(response.status).toBe(401);
      expect(await response.json()).toMatchObject({ error: 'AUTHENTICATION_REQUIRED' });
    }
  });
  it('rejects a wrong token and an untrusted Origin', async () => {
    const origin = await start();
    expect((await fetch(`${origin}/mcp`, { method: 'POST', headers: { Authorization: 'Bearer incorrect' } })).status).toBe(401);
    expect((await fetch(`${origin}/mcp`, { method: 'POST', headers: { Authorization: `Bearer ${bearerToken}`, Origin: 'https://evil.example' } })).status).toBe(403);
  });
  it('initializes, advertises the exact native file schema, and calls ping', async () => {
    const client = await connect(await start({ bearerToken, publicMode: false }), bearerToken);
    const { tools } = await client.listTools();
    expect(tools.map(tool => tool.name)).toEqual(['ping', 'inspect_file', 'inspect_files', 'return_test_file']);
    const single = tools.find(tool => tool.name === 'inspect_file')!;
    const batch = tools.find(tool => tool.name === 'inspect_files')!;
    expect(single._meta?.['openai/fileParams']).toEqual(['file']);
    expect(batch._meta?.['openai/fileParams']).toEqual(['files']);
    const singleSchema = single.inputSchema.properties?.file as { properties: Record<string, unknown>; required: string[] };
    expect(Object.keys(singleSchema.properties).sort()).toEqual(['download_url', 'file_id', 'file_name', 'mime_type']);
    expect(singleSchema.required.sort()).toEqual(['download_url', 'file_id']);
    const response = await client.callTool({ name: 'ping', arguments: {} });
    expect(response.structuredContent).toMatchObject({ ok: true, public_mode: false });
  });
  it('allows persistent public mode with no expiration field', async () => {
    const origin = await start({ publicMode: true });
    const client = await connect(origin);
    const response = await client.callTool({ name: 'ping', arguments: {} });
    expect(response.structuredContent).toMatchObject({ ok: true, public_mode: true });
    expect(response.structuredContent).not.toHaveProperty('public_test_until');
    expect(response.structuredContent).not.toHaveProperty('synthetic_only');
    const metadata = await (await fetch(origin)).json();
    expect(metadata).toMatchObject({ public_mode: true });
    expect(metadata).not.toHaveProperty('public_test_until');
  });
  it('keeps public access after elapsed time and process restart', async () => {
    const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.parse('2026-12-24T12:00:00Z'));
    const origin = await start({ publicMode: true });
    const client = await connect(origin);
    clock.mockReturnValue(Date.parse('2040-01-01T00:00:00Z'));
    expect((await client.callTool({ name: 'ping', arguments: {} })).structuredContent).toMatchObject({ ok: true, public_mode: true });
    const restartedClient = await connect(await start({ publicMode: true }));
    expect((await restartedClient.callTool({ name: 'ping', arguments: {} })).structuredContent).toMatchObject({ ok: true, public_mode: true });
  });
  it('does not disable public probe access when an unused Anthropic credential is present', async () => {
    vi.stubEnv('PROBE_PUBLIC_MODE', 'true');
    vi.stubEnv('ANTHROPIC_API_KEY', 'unused-test-placeholder');
    vi.resetModules();
    const { default: app } = await import('../src/app.js');
    const client = await connect(await startApp(app));
    expect((await client.callTool({ name: 'ping', arguments: {} })).structuredContent).toMatchObject({ ok: true, public_mode: true });
  });
  it('accepts ordinary source and binary STL files in public mode without special markers', async () => {
    const source = Buffer.from('cube([20, 20, 20]);\n');
    const stl = Buffer.from(getFixture('cube.stl')!.data);
    stl.fill(0, 0, 80);
    const client = await connect(await start({ publicMode: true, downloader: async url => url.endsWith('.scad') ? source : stl }));
    for (const [name, bytes, detectedType] of [['plain.scad', source, 'other'], ['plain.stl', stl, 'binary-stl']] as const) {
      const result = await client.callTool({ name: 'inspect_file', arguments: { file: { file_id: name, file_name: name, download_url: `https://files.oaiusercontent.com/${name}` } } });
      expect(result.isError).not.toBe(true);
      expect(result.structuredContent).toMatchObject({ receipt: { bytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex'), synthetic_marker_present: false, detected_type: detectedType } });
    }
  });
  it('returns standard image and downloadable-resource blocks', async () => {
    const client = await connect(await start({ bearerToken, publicOrigin: 'https://probe.example' }), bearerToken);
    const response = await client.callTool({ name: 'return_test_file', arguments: { name: 'marker.png' } });
    expect(response.content).toEqual(expect.arrayContaining([
      expect.objectContaining({ type: 'resource_link', uri: 'https://probe.example/fixtures/marker.png', mimeType: 'image/png' }),
      expect.objectContaining({ type: 'image', mimeType: 'image/png' }),
    ]));
    expect(response.structuredContent).toMatchObject({ bytes: getFixture('marker.png')!.data.length });
  });
  it('returns sanitized failures and does not persist or echo the uploaded file', async () => {
    const secret = 'private/signed/url/secret';
    const client = await connect(await start({ bearerToken, downloader: async () => { throw new Error(secret); } }), bearerToken);
    const response = await client.callTool({ name: 'inspect_file', arguments: { file: { file_id: 'synthetic-test-id', download_url: `https://files.oaiusercontent.com/${secret}` } } });
    expect(response.isError).toBe(true);
    expect(JSON.stringify(response)).not.toContain(secret);
  });
  it('validates missing file fields and oversized batches before download', async () => {
    let calls = 0;
    const client = await connect(await start({ bearerToken, downloader: async () => { calls++; return Buffer.alloc(0); } }), bearerToken);
    const malformed = await client.callTool({ name: 'inspect_file', arguments: { file: { file_id: 'test' } } });
    expect(malformed.isError).toBe(true);
    const tooMany = await client.callTool({ name: 'inspect_files', arguments: { files: Array.from({ length: 6 }, () => ({ file_id: 'test', download_url: 'https://files.oaiusercontent.com/file' })) } });
    expect(tooMany.isError).toBe(true);
    expect(calls).toBe(0);
  });
  it('serves synthetic fixture bytes exactly', async () => {
    const origin = await start();
    const expected = getFixture('cube.stl')!;
    const response = await fetch(`${origin}/fixtures/cube.stl`);
    const received = Buffer.from(await response.arrayBuffer());
    expect(response.status).toBe(200);
    expect(received.equals(expected.data)).toBe(true);
    expect(received.length).toBe(684);
    expect((await fetch(`${origin}/fixtures/missing.stl`)).status).toBe(404);
  });
});

describe('independent byte receipts', () => {
  it('hashes fetched bytes and identifies binary STL without trusting claimed metadata', async () => {
    const fixture = getFixture('cube.stl')!;
    const results = await inspectFiles([{ file_id: 'test', file_name: 'misleading.txt', mime_type: 'text/plain', download_url: 'https://files.oaiusercontent.com/test' }], { downloader: async () => fixture.data });
    expect(results[0]).toMatchObject({ bytes: 684, sha256: createHash('sha256').update(fixture.data).digest('hex'), detected_type: 'binary-stl', triangles: 12 });
    expect(results[0]).not.toHaveProperty('download_url');
  });
  it('reports the fixture marker as diagnostic metadata', async () => {
    const fixture = getFixture('probe.txt')!;
    const receipts = await inspectFiles([{ file_id: 'test', download_url: 'https://files.oaiusercontent.com/test' }], { downloader: async () => fixture.data });
    expect(receipts[0]).toMatchObject({ synthetic_marker_present: true, bytes: fixture.data.length });
  });
  it('enforces combined size and passes remaining allowance to downloader', async () => {
    const limits: number[] = [];
    const files = Array.from({ length: 3 }, (_, i) => ({ file_id: `test-${i}`, download_url: 'https://files.oaiusercontent.com/test' }));
    const data = Buffer.alloc(20 * 1024 * 1024);
    data.write(SYNTHETIC_MARKER);
    await expect(inspectFiles(files, { downloader: async (_url, options) => { limits.push(options.maxBytes); return data; } })).rejects.toMatchObject({ code: 'FILE_TOO_LARGE' });
    expect(limits).toEqual([MAX_FILE_BYTES, MAX_FILE_BYTES, MAX_BATCH_BYTES - 40 * 1024 * 1024]);
  });
  it('generates marked fixtures of the promised dimensions', () => {
    for (const name of fixtureNames) expect(getFixture(name)!.data.subarray(0, 1024).includes(Buffer.from(SYNTHETIC_MARKER))).toBe(true);
    expect(getFixture('payload-1m.bin')!.data.length).toBe(1024 * 1024);
    expect(getFixture('payload-5m.bin')!.data.length).toBe(5 * 1024 * 1024);
    expect(getFixture('payload-20m.bin')!.data.length).toBe(20 * 1024 * 1024);
  });
});

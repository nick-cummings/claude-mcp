import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { fixtureNames, getFixture } from '../src/fixtures.js';

// This is a direct SDK test. It does NOT exercise ChatGPT's native file picker,
// file authorization, generated-file handoff, or returned attachment handling.
const endpoint = process.env.PROBE_URL;
if (!endpoint) throw new Error('Set PROBE_URL to the deployed /mcp URL.');
const url = new URL(endpoint);
if (url.protocol !== 'https:' && !['127.0.0.1', 'localhost'].includes(url.hostname)) {
  throw new Error('Remote smoke tests require HTTPS.');
}
const reportPath = process.env.PROBE_REPORT_PATH;
const token = process.env.PROBE_BEARER_TOKEN;
const hash = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');
const client = new Client({ name: 'claude-mcp-direct-sdk-smoke', version: '0.0.1' });
const transport = new StreamableHTTPClientTransport(url, token ? { requestInit: { headers: { Authorization: `Bearer ${token}` } } } : {});
type Check = { name: string; outcome: 'PASS' | 'FAIL'; detail: unknown };
const checks: Check[] = [];

function object(value: unknown): Record<string, unknown> {
  assert.ok(value && typeof value === 'object' && !Array.isArray(value));
  return value as Record<string, unknown>;
}
async function check(name: string, fn: () => Promise<unknown>): Promise<void> {
  try {
    checks.push({ name, outcome: 'PASS', detail: await fn() });
    console.log(`PASS ${name}`);
  } catch (error) {
    // Do not print raw provider error messages or signed URLs.
    checks.push({ name, outcome: 'FAIL', detail: error instanceof assert.AssertionError ? 'Assertion failed; inspect the documented expected behavior.' : 'Request or response validation failed.' });
    console.error(`FAIL ${name}`);
    process.exitCode = 1;
  }
}
async function call(name: string, args: Record<string, unknown> = {}) {
  const result = await client.callTool({ name, arguments: args });
  assert.notEqual(result.isError, true, `Tool ${name} returned an error`);
  return result;
}

try {
  await client.connect(transport);
  await check('MCP initialize and discover file metadata', async () => {
    const { tools } = await client.listTools();
    for (const [name, field] of [['inspect_file', 'file'], ['inspect_files', 'files']] as const) {
      const tool = tools.find(item => item.name === name);
      assert.ok(tool);
      assert.deepEqual(tool._meta?.['openai/fileParams'], [field]);
      const properties = object(tool.inputSchema.properties);
      let schema = object(properties[field]);
      if (field === 'files') schema = object(schema.items);
      // Zod emits these schemas inline in the current SDK. Detect changes rather
      // than silently claiming a different descriptor was inspected.
      assert.deepEqual(Object.keys(object(schema.properties)).sort(), ['download_url', 'file_id', 'file_name', 'mime_type']);
      assert.deepEqual((schema.required as string[]).slice().sort(), ['download_url', 'file_id']);
    }
    return { tool_names: tools.map(item => item.name) };
  });
  await check('ping', async () => {
    const metadata = object((await call('ping')).structuredContent);
    assert.equal(metadata.ok, true);
    assert.equal(typeof metadata.public_mode, 'boolean');
    assert.equal(Object.hasOwn(metadata, 'public_test_until'), false);
    assert.equal(Object.hasOwn(metadata, 'synthetic_only'), false);
    return metadata;
  });

  for (const name of fixtureNames) {
    await check(`return and inspect ${name}`, async () => {
      const returned = await call('return_test_file', { name });
      const metadata = object(returned.structuredContent);
      const local = getFixture(name)!;
      const expected = hash(local.data);
      assert.equal(metadata.sha256, expected);
      assert.equal(metadata.bytes, local.data.length);
      const download = metadata.download_url;
      assert.equal(typeof download, 'string');
      const downloadUrl = new URL(download as string);
      assert.equal(downloadUrl.origin, url.origin);
      const response = await fetch(downloadUrl, { redirect: 'error' });
      assert.equal(response.status, 200);
      const received = new Uint8Array(await response.arrayBuffer());
      assert.equal(received.length, local.data.length);
      assert.equal(hash(received), expected);
      const result = await call('inspect_file', { file: {
        file_id: `sdk-fixture-${name}`, download_url: downloadUrl.href,
        file_name: name, mime_type: local.mimeType,
      } });
      const receipt = object(object(result.structuredContent).receipt);
      assert.equal(receipt.sha256, expected);
      assert.equal(receipt.bytes, received.length);
      if (name === 'marker.png') {
        const contents = returned.content as Array<Record<string, unknown>>;
        const image = contents.find(item => item.type === 'image');
        assert.ok(image && typeof image.data === 'string');
        assert.equal(hash(Buffer.from(image.data, 'base64')), expected);
      }
      return { name, bytes: received.length, sha256: expected, receipt };
    });
  }

  await check('source STL PNG batch', async () => {
    const names = ['cube.scad', 'cube.stl', 'marker.png'];
    const files = names.map(name => ({ file_id: `sdk-batch-${name}`, download_url: `${url.origin}/fixtures/${name}`, file_name: name }));
    const metadata = object((await call('inspect_files', { files })).structuredContent);
    const receipts = metadata.receipts;
    assert.ok(Array.isArray(receipts));
    assert.equal(receipts.length, 3);
    receipts.forEach((receipt, index) => {
      const local = getFixture(names[index]!)!;
      assert.equal(object(receipt).sha256, hash(local.data));
      assert.equal(object(receipt).bytes, local.data.length);
    });
    return metadata;
  });
  await check('unapproved destination rejected', async () => {
    const result = await client.callTool({ name: 'inspect_file', arguments: { file: { file_id: 'sdk-negative', download_url: 'https://example.com/not-a-fixture' } } });
    assert.equal(result.isError, true);
    return { rejected: true };
  });
  await check('sandbox URI rejected', async () => {
    const result = await client.callTool({ name: 'inspect_file', arguments: { file: { file_id: 'sdk-negative', download_url: 'sandbox:/tmp/probe.stl' } } });
    assert.equal(result.isError, true);
    return { rejected: true };
  });
} catch {
  checks.push({ name: 'connect to MCP endpoint', outcome: 'FAIL', detail: 'Could not initialize the connection. Check the public production domain, endpoint, and authentication.' });
  console.error('FAIL connect to MCP endpoint');
  process.exitCode = 1;
} finally {
  await client.close().catch(() => undefined);
  const report = {
    run_at_utc: new Date().toISOString(), endpoint: `${url.origin}${url.pathname}`,
    invocation_path: 'direct-sdk', native_chatgpt_file_transfer: 'NOT_TESTED',
    source_commit: process.env.PROBE_SOURCE_COMMIT ?? 'not-supplied',
    passed: checks.filter(check => check.outcome === 'PASS').length,
    failed: checks.filter(check => check.outcome === 'FAIL').length, checks,
  };
  if (reportPath) await writeFile(reportPath, `${JSON.stringify(report, null, 2)}\n`);
  console.log(`${report.passed} passed; ${report.failed} failed. Native ChatGPT transfer remains untested.`);
}

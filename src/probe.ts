import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { CallToolResult, ContentBlock } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import { downloadFile, MAX_BATCH_BYTES, MAX_FILE_BYTES, ProbeError, type Downloader } from './download.js';
import { fixtureNames, getFixture, sha256, SYNTHETIC_MARKER } from './fixtures.js';

export const fileSchema = z.object({
  download_url: z.string().max(16_384),
  file_id: z.string().min(1).max(512),
  mime_type: z.string().max(200).optional(),
  file_name: z.string().max(512).optional(),
}).strict();

const receiptSchema = z.object({
  file_id: z.string(), file_name: z.string().optional(),
  bytes: z.number().int().nonnegative(), sha256: z.string(),
  synthetic_marker_present: z.boolean(),
  detected_type: z.enum(['binary-stl', 'png', 'other']),
  triangles: z.number().int().nonnegative().optional(),
});
export type Receipt = z.infer<typeof receiptSchema>;
export type ProbeOptions = { publicOrigin?: string; syntheticOnly: boolean; publicTestUntil?: string; downloader?: Downloader };

function errorResult(error: unknown): CallToolResult {
  const safe = error instanceof ProbeError ? error : new ProbeError('INTERNAL_ERROR', 'The probe failed. File contents, credentials and signed URLs have not been included in this error.');
  return { isError: true, content: [{ type: 'text', text: JSON.stringify({ error: safe.code, message: safe.message }) }] };
}

function result(data: Record<string, unknown>, extra: ContentBlock[] = []): CallToolResult {
  return { content: [{ type: 'text', text: JSON.stringify(data) }, ...extra], structuredContent: data };
}

export async function inspectFiles(files: z.infer<typeof fileSchema>[], options: ProbeOptions): Promise<Receipt[]> {
  const receipts: Receipt[] = [];
  let remaining = MAX_BATCH_BYTES;
  for (const file of files) {
    const bytes = await (options.downloader ?? downloadFile)(file.download_url, {
      ...(options.publicOrigin ? { publicOrigin: options.publicOrigin } : {}),
      maxBytes: Math.min(MAX_FILE_BYTES, remaining),
    });
    if (bytes.length > MAX_FILE_BYTES || bytes.length > remaining) throw new ProbeError('FILE_TOO_LARGE', 'File or batch exceeds its byte allowance.');
    remaining -= bytes.length;
    const synthetic = bytes.subarray(0, 1024).includes(Buffer.from(SYNTHETIC_MARKER));
    if (options.syntheticOnly && !synthetic) throw new ProbeError('SYNTHETIC_FILE_REQUIRED', `This temporary public probe accepts only synthetic test files containing ${SYNTHETIC_MARKER} in their first 1,024 bytes.`);
    const triangleCount = bytes.length >= 84 ? bytes.readUInt32LE(80) : undefined;
    const isBinaryStl = triangleCount !== undefined && bytes.length === 84 + 50 * triangleCount;
    const isPng = bytes.subarray(0, 8).equals(Buffer.from([137,80,78,71,13,10,26,10]));
    receipts.push({
      file_id: file.file_id,
      ...(file.file_name ? { file_name: file.file_name.replace(/[\u0000-\u001f\u007f]/g, '') } : {}),
      bytes: bytes.length, sha256: sha256(bytes), synthetic_marker_present: synthetic,
      detected_type: isBinaryStl ? 'binary-stl' : isPng ? 'png' : 'other',
      ...(isBinaryStl ? { triangles: triangleCount } : {}),
    });
  }
  return receipts;
}

export function createProbeServer(options: ProbeOptions): McpServer {
  const server = new McpServer({ name: 'claude-mcp-file-probe', version: '0.0.1' }, { instructions: 'This M0 probe tests actual file transport only. It makes no Claude calls. Use synthetic files. Native ChatGPT file transfer must be distinguished from direct HTTP/SDK tests. Never invent file IDs or pass local sandbox paths as download URLs.' });
  const safeAnnotations = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };
  server.registerTool('ping', {
    title: 'Check file probe connection', description: 'Check connectivity and limits. No model API calls, file uploads or persistent storage.',
    inputSchema: {},
    outputSchema: { ok: z.boolean(), version: z.string(), synthetic_only: z.boolean(), public_test_until: z.string().nullable(), max_file_bytes: z.number(), max_batch_bytes: z.number(), fixtures: z.array(z.string()) },
    annotations: safeAnnotations,
  }, async () => result({ ok: true, version: '0.0.1', synthetic_only: options.syntheticOnly, public_test_until: options.publicTestUntil ?? null, max_file_bytes: MAX_FILE_BYTES, max_batch_bytes: MAX_BATCH_BYTES, fixtures: [...fixtureNames] }));
  server.registerTool('inspect_file', {
    title: 'Inspect transferred file bytes', description: `Download one authorized file and return its actual byte count and SHA-256. Temporary public mode accepts only synthetic files with ${SYNTHETIC_MARKER} in the first 1,024 bytes. Contents are never returned or stored.`,
    inputSchema: { file: fileSchema }, outputSchema: { receipt: receiptSchema },
    annotations: { ...safeAnnotations, openWorldHint: true }, _meta: { 'openai/fileParams': ['file'] },
  }, async ({ file }) => { try { return result({ receipt: (await inspectFiles([file], options))[0] }); } catch (error) { return errorResult(error); } });
  server.registerTool('inspect_files', {
    title: 'Inspect a batch of transferred files', description: 'Inspect up to five synthetic files, limited to 25 MiB each and 50 MiB combined. Hashes are calculated from downloaded bytes. No file persistence.',
    inputSchema: { files: z.array(fileSchema).min(1).max(5) }, outputSchema: { receipts: z.array(receiptSchema) },
    annotations: { ...safeAnnotations, openWorldHint: true }, _meta: { 'openai/fileParams': ['files'] },
  }, async ({ files }) => { try { return result({ receipts: await inspectFiles(files, options) }); } catch (error) { return errorResult(error); } });
  server.registerTool('return_test_file', {
    title: 'Return a synthetic test artifact', description: 'Return a built-in synthetic fixture using a standard MCP resource link, metadata and (for PNG) inline image content. This does not prove that the host imports files as reusable attachments.',
    inputSchema: { name: z.enum(fixtureNames) },
    outputSchema: { name: z.string(), mime_type: z.string(), bytes: z.number(), sha256: z.string(), download_url: z.string(), description: z.string() },
    annotations: safeAnnotations,
  }, async ({ name }) => {
    if (!options.publicOrigin) return errorResult(new ProbeError('ORIGIN_NOT_CONFIGURED', 'Configure PROBE_PUBLIC_ORIGIN before requesting downloadable artifacts.'));
    const fixture = getFixture(name)!;
    const downloadUrl = `${options.publicOrigin}/fixtures/${name}`;
    const content: ContentBlock[] = [{ type: 'resource_link', uri: downloadUrl, name, mimeType: fixture.mimeType, size: fixture.data.length, description: fixture.description }];
    if (fixture.mimeType === 'image/png') content.push({ type: 'image', data: fixture.data.toString('base64'), mimeType: 'image/png' });
    return result({ name, mime_type: fixture.mimeType, bytes: fixture.data.length, sha256: sha256(fixture.data), download_url: downloadUrl, description: fixture.description }, content);
  });
  return server;
}

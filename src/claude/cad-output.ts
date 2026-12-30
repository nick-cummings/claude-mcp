import { randomUUID } from 'node:crypto';
import type { CallToolResult, ContentBlock } from '@modelcontextprotocol/sdk/types.js';
import { sha256 } from '../fixtures.js';
import { result } from './results.js';

export function pack(output: string | Buffer, name: string, mimeType: 'text/plain' | 'model/stl' | 'image/png' | 'image/gif') {
  const bytes = typeof output === 'string' ? Buffer.from(output) : output;
  const uri = 'claude-output:///' + randomUUID() + '/' + encodeURIComponent(name);
  const resource = typeof output === 'string' ? { uri, mimeType, text: output } : { uri, mimeType, blob: bytes.toString('base64') };
  return {
    metadata: { file_name: name, mime_type: mimeType, bytes: bytes.length, sha256: sha256(bytes), uri },
    block: { type: 'resource', resource } satisfies ContentBlock,
  };
}

// Generation and inspection share the same bounded mesh and raster working
// set. No queued jobs, retained documents or duplicate inference attempts.
let busy = false;
export async function withCadSlot(work: () => Promise<CallToolResult>): Promise<CallToolResult> {
  if (busy) return { isError: true, ...result({
    status: 'failed', error: 'CAD_BUSY', message: 'This instance is already processing a CAD request. No inference started.',
  }) };
  busy = true;
  try { return await work(); }
  finally { busy = false; }
}

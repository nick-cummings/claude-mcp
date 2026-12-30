import type { CallToolResult, ContentBlock } from '@modelcontextprotocol/sdk/types.js';

export const MAX_MCP_RESPONSE_BYTES = 4_500_000;

export class RelayOutputError extends Error {
  readonly code = 'CLAUDE_RESPONSE_TOO_LARGE';
  constructor() { super('The generated MCP reply exceeds Vercel’s 4.5 MB response limit. Request a smaller answer or output-token budget. No file was stored.'); }
}

export function result(data: Record<string, unknown>, extra: ContentBlock[] = []): CallToolResult {
  return { content: [{ type: 'text', text: JSON.stringify(data) }, ...extra], structuredContent: data };
}

export function bounded(reply: CallToolResult, id: string | number) {
  // Include both representations and any requested file in the host response limit.
  if (Buffer.byteLength(JSON.stringify({ jsonrpc: '2.0', id, result: reply }), 'utf8') > MAX_MCP_RESPONSE_BYTES) throw new RelayOutputError();
  return reply;
}

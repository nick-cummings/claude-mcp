import type { CallToolResult, ContentBlock } from '@modelcontextprotocol/sdk/types.js';

export const MAX_MCP_RESPONSE_BYTES = 4_500_000;

export class RelayOutputError extends Error {
  readonly code = 'CLAUDE_RESPONSE_TOO_LARGE';
  constructor() { super('The generated MCP reply exceeds Vercel’s 4.5 MB response limit. Request a smaller answer or output-token budget. No file was stored.'); }
}

export function result(data: Record<string, unknown>, extra: ContentBlock[] = []): CallToolResult {
  return { content: [{ type: 'text', text: JSON.stringify(data) }, ...extra], structuredContent: data };
}

// Only relay-authored, explicitly optional CAD previews can be removed.
// Rebuild BOTH manifests and the embedded resources together. Never inspect
// the model's text or untrusted file contents to decide what can be dropped.
export function withoutOptionalPreview(reply: CallToolResult): CallToolResult {
  const data = reply.structuredContent;
  const preview = data?.preview;
  if (data?.status !== 'validated' || !preview || typeof preview !== 'object' ||
    !('policy' in preview) || preview.policy !== 'best_effort' ||
    !('status' in preview) || preview.status !== 'included' || !Array.isArray(data.artifacts)) return reply;
  const image = reply.content.at(-1);
  const last = data.artifacts.at(-1);
  if (image?.type !== 'resource' || image.resource.mimeType !== 'image/png' ||
    last?.mime_type !== 'image/png' || last.uri !== image.resource.uri) return reply;
  return result({
    ...data, artifacts: data.artifacts.slice(0, -1),
    preview: { policy: 'best_effort', status: 'omitted', reason: 'CAD_OUTPUT_TOO_LARGE' },
  }, reply.content.slice(1, -1));
}

export function bounded(reply: CallToolResult, id: string | number) {
  // Count the actual request ID, final receipts, both representations and all resources.
  const fits = (result: CallToolResult) =>
    Buffer.byteLength(JSON.stringify({ jsonrpc: '2.0', id, result }), 'utf8') <= MAX_MCP_RESPONSE_BYTES;
  if (fits(reply)) return reply;
  // A derived snapshot must not push an otherwise deliverable paid answer
  // or its exact requested resource over the platform limit.
  const review = reply.structuredContent?.review;
  if (review && typeof review === 'object' && 'handoff' in review) {
    const { handoff: _handoff, ...rest } = review;
    const smaller = result({ ...reply.structuredContent, review: { ...rest, handoff_omitted: 'response_size' } }, reply.content.slice(1));
    if (fits(smaller)) return smaller;
  }
  const reduced = withoutOptionalPreview(reply);
  if (reduced !== reply && fits(reduced)) return reduced;
  throw new RelayOutputError();
}

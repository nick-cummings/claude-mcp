import Anthropic from '@anthropic-ai/sdk';
import type { ModelInfo } from '@anthropic-ai/sdk/resources/models';
import type { ImageBlockParam, TextBlockParam } from '@anthropic-ai/sdk/resources/messages';
import { normalizeCredential, type CredentialCandidate, type CredentialVault } from '../credentials/index.js';
import { ProviderError } from './errors.js';
import type { Execution } from './execution.js';
import { reviewFormat, reviewSystem, revisionFormat } from './review.js';
import { revisionInstructions } from './revision.js';
import { cacheMinimum, estimateCost, type Cache as CachePolicy, type Usage } from './pricing.js';
export { ProviderError, type ProviderErrorCode } from './errors.js';

const ANTHROPIC_ORIGIN = 'https://api.anthropic.com';
// The first-party API documents 128 MB without defining MB in bytes. Use its
// conservative decimal interpretation, not an empirically measured edge limit.
// https://platform.claude.com/docs/en/api/overview#request-size-limits
export const MAX_MESSAGES_REQUEST_BYTES = 128_000_000;

function object(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' ? value as Record<string, unknown> : {};
}

function safeError(error: unknown, phase: 'metadata' | 'model' | 'message'): ProviderError {
  if (error instanceof ProviderError) return error;
  const source = object(error);
  const envelope = object(source.error);
  const details = object(envelope.error ?? envelope);
  const structured = object(details.details);
  const code = String(structured.error_code ?? source.errorCode ?? '');
  // Error text is inspected only to classify the provider's documented legacy
  // workspace/billing errors. It is never copied into messages or error causes.
  const diagnostic = typeof details.message === 'string' ? details.message : '';
  const status = typeof source.status === 'number' ? source.status : undefined;
  if (error instanceof Anthropic.APIConnectionTimeoutError || status === 408 || status === 504) return new ProviderError('CLAUDE_TIMEOUT');
  if (status === 401) return new ProviderError('CLAUDE_KEY_INVALID');
  if (status === 413) return new ProviderError('CLAUDE_REQUEST_TOO_LARGE');
  if (status === 402 || /spend_limit|spending_limit|credit_balance|spend_cap/u.test(code)
      || ((status === 400 || status === 429) && /credit balance|spend(?:ing)? limit|spend cap/iu.test(diagnostic))) {
    return new ProviderError('CLAUDE_BILLING_ERROR');
  }
  if (status === 400 && /not scoped to a workspace|must include the anthropic-workspace-id|workspace.*required/iu.test(diagnostic)) {
    return new ProviderError('CLAUDE_WORKSPACE_REQUIRED');
  }
  if ((status === 400 || status === 404) && /anthropic-workspace-id|workspace.+not found/iu.test(diagnostic)) {
    return new ProviderError('CLAUDE_WORKSPACE_INVALID');
  }
  if (status === 403 || code === 'organization_on_hold' || code === 'claude_code_key_creator_not_member') {
    return new ProviderError('CLAUDE_PERMISSION_DENIED');
  }
  if (status === 429) return new ProviderError('CLAUDE_RATE_LIMITED');
  if (status === 404 && phase !== 'metadata') return new ProviderError('CLAUDE_MODEL_UNAVAILABLE');
  if (status !== undefined && status >= 500) return new ProviderError('CLAUDE_UNAVAILABLE');
  if (status !== undefined) return new ProviderError('CLAUDE_REQUEST_INVALID');
  return new ProviderError('CLAUDE_NETWORK_ERROR');
}

export type ProviderTransport = { fetch?: typeof globalThis.fetch };

function createClient(credential: CredentialCandidate & { version?: string }, transport: ProviderTransport, call?: Execution): Anthropic {
  const fetchImpl = transport.fetch ?? globalThis.fetch;
  return new Anthropic({
    apiKey: credential.apiKey,
    baseURL: ANTHROPIC_ORIGIN,
    webhookKey: null,
    logLevel: 'off',
    openTelemetry: false,
    // The transport's final headers are explicit per connection. In particular,
    // ANTHROPIC_CUSTOM_HEADERS must not override the saved credential/workspace.
    fetch: async (input, init) => {
      const requestUrl = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (new URL(requestUrl).origin !== ANTHROPIC_ORIGIN) throw new ProviderError('CLAUDE_REQUEST_INVALID');
      const headers = new Headers(init?.headers);
      headers.delete('x-api-key');
      headers.set('authorization', `Bearer ${credential.apiKey}`);
      headers.delete('origin');
      headers.delete('cookie');
      if (credential.workspaceId) headers.set('anthropic-workspace-id', credential.workspaceId);
      else headers.delete('anthropic-workspace-id');
      // Never forward an API key through a redirected provider request.
      call?.check();
      if (new URL(requestUrl).pathname === '/v1/messages') {
        if (call?.job) {
          if (!credential.version) throw new ProviderError('CLAUDE_REQUEST_INVALID');
          await call.job.dispatch(credential.version);
        }
        call?.dispatch();
      } else if (call?.job) {
        // Token counting also transmits user data. Check the lease and key
        // version on each SDK attempt without recording a paid dispatch.
        if (!credential.version) throw new ProviderError('CLAUDE_REQUEST_INVALID');
        await call.job.authorize(credential.version);
        call.check();
      }
      return fetchImpl(input, { ...init, headers, redirect: 'error' });
    },
  });
}

export async function validateAnthropicCredential(candidate: CredentialCandidate, transport: ProviderTransport = {}): Promise<void> {
  const normalized = normalizeCredential(candidate);
  try {
    const page = await createClient(normalized, transport).models.list({ limit: 1 });
    if (!Array.isArray(page.data)) throw new ProviderError('CLAUDE_RESPONSE_INVALID');
    // An empty list is a successful authentication. It does not guarantee access
    // to a particular model or available billing credit.
  } catch (error) { throw safeError(error, 'metadata'); }
}

export type ClaudeModel = {
  id: string;
  displayName: string;
  maxTokens: number | null;
  maxInputTokens: number | null;
  lifecycle: string;
  capabilities: { imageInput: boolean | null; structuredOutputs: boolean | null; minimumCacheTokens: number | null };
};

export type ClaudeContentBlock = TextBlockParam | ImageBlockParam;
export type ClaudeMessageContent = string | ClaudeContentBlock[];

export type ClaudeMessageInput = {
  model: string;
  messages: Array<{ role: 'user' | 'assistant'; content: ClaudeMessageContent }>;
  maxTokens?: number;
  system?: string;
  reviewMode?: 'independent_review' | 'revision_review';
  cache?: CachePolicy;
};

export type ClaudeMessageResult = {
  id: string;
  model: string;
  text: string;
  stopReason: string | null;
  usage: Usage;
};

function redact(value: string, key: string): string { return value.replaceAll(key, '[REDACTED]'); }

function jsonStringBytes(value: string): number {
  let bytes = 2;
  // Count JSON escaping/UTF-8 exactly without allocating a second giant body.
  // Keep surrogate pairs together so chunking matches JSON.stringify(value).
  for (let start = 0; start < value.length;) {
    let end = Math.min(start + 16_384, value.length);
    const last = value.charCodeAt(end - 1), next = value.charCodeAt(end);
    if (last >= 0xd800 && last <= 0xdbff && next >= 0xdc00 && next <= 0xdfff) end--;
    bytes += Buffer.byteLength(JSON.stringify(value.slice(start, end)), 'utf8') - 2;
    start = end;
  }
  return bytes;
}

/** Measure the normalized SDK JSON body, including stream:true. A smaller
 * bound can exercise exact boundaries in unit tests; production uses 128 MB. */
export function assertMessagesRequestSize(body: Record<string, unknown>, maxBytes = MAX_MESSAGES_REQUEST_BYTES): number {
  let contents = 0;
  const structure = JSON.stringify(body, (_key, value: unknown) => {
    if (typeof value !== 'string') return value;
    contents += jsonStringBytes(value) - 2;
    if (contents > maxBytes) throw new ProviderError('CLAUDE_REQUEST_TOO_LARGE');
    return '';
  });
  const bytes = contents + Buffer.byteLength(structure, 'utf8');
  if (bytes > maxBytes) throw new ProviderError('CLAUDE_REQUEST_TOO_LARGE');
  return bytes;
}

function messageContent(content: unknown): ClaudeMessageContent {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content) || content.length === 0) throw new ProviderError('CLAUDE_REQUEST_INVALID');
  return content.map((block): ClaudeContentBlock => {
    const value = object(block);
    if (value.type === 'text' && typeof value.text === 'string') return { type: 'text', text: value.text };
    const source = object(value.source);
    if (value.type !== 'image' || source.type !== 'base64' || typeof source.media_type !== 'string'
      || !['image/png', 'image/jpeg', 'image/gif', 'image/webp'].includes(source.media_type)
      || typeof source.data !== 'string' || !source.data
      || source.data.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/u.test(source.data)
      || Buffer.from(source.data, 'base64').toString('base64') !== source.data) {
      throw new ProviderError('CLAUDE_REQUEST_INVALID');
    }
    // Attachment preparation downloads and inspects bytes before this boundary.
    // Only the prepared content goes to Anthropic; file IDs, signed URLs and
    // other transport metadata are not copied from caller-supplied objects.
    return { type: 'image', source: { type: 'base64', data: source.data,
      media_type: source.media_type as 'image/png' | 'image/jpeg' | 'image/gif' | 'image/webp' } };
  });
}

function modelSummary(model: ModelInfo, key: string): ClaudeModel {
  return {
    id: redact(model.id, key), displayName: redact(model.display_name, key),
    maxTokens: model.max_tokens ?? null, maxInputTokens: model.max_input_tokens ?? null,
    lifecycle: model.lifecycle ?? 'active',
    capabilities: {
      imageInput: model.capabilities?.image_input?.supported ?? null,
      structuredOutputs: model.capabilities?.structured_outputs?.supported ?? null,
      minimumCacheTokens: cacheMinimum(model.id),
    },
  };
}

// Both paths send the same normalized prompt. Add one trusted cache marker
// after removing arbitrary block properties, including caller-injected controls.
function prepare(input: ClaudeMessageInput) {
  if (!input || typeof input.model !== 'string' || !input.model || !Array.isArray(input.messages) || input.messages.length === 0
    || (input.system !== undefined && typeof input.system !== 'string')) {
    throw new ProviderError('CLAUDE_REQUEST_INVALID');
  }
  if (input.maxTokens !== undefined && (!Number.isSafeInteger(input.maxTokens) || input.maxTokens < 0)) throw new ProviderError('CLAUDE_REQUEST_INVALID');
  const { model, cache = 'off' } = input;
  const revision = input.reviewMode === 'revision_review';
  const system = revision ? reviewSystem + ' ' + revisionInstructions : input.reviewMode ? reviewSystem : input.system;
  const messages = input.messages.map(message => {
    if (!message || !['user', 'assistant'].includes(message.role)) throw new ProviderError('CLAUDE_REQUEST_INVALID');
    return { role: message.role, content: messageContent(message.content) };
  });
  let prefix: typeof messages | undefined;
  if (cache !== 'off') {
    const last = messages.at(-1)!;
    if (last.role !== 'user' || (cache !== '5m' && cache !== '1h')) throw new ProviderError('CLAUDE_REQUEST_INVALID');
    // The relay appends the changing question after the context and file blocks.
    // With only a question, cache the entire repeated request.
    const blocks: ClaudeContentBlock[] = typeof last.content === 'string' ? [{ type: 'text', text: last.content }] : last.content;
    const boundary = Math.max(0, blocks.length - 2);
    blocks[boundary]!.cache_control = { type: 'ephemeral', ttl: cache };
    last.content = blocks;
    if (blocks.length > 1) prefix = [...messages.slice(0, -1), { role: 'user', content: blocks.slice(0, boundary + 1) }];
  }
  const body = {
    model, messages, ...(system ? { system } : {}),
    ...(input.reviewMode ? { output_config: { format: revision ? revisionFormat : reviewFormat } } : {}),
  };
  return { body, prefix };
}

export class ClaudeProvider {
  readonly #vault: CredentialVault;
  readonly #transport: ProviderTransport;

  constructor(options: { vault: CredentialVault } & ProviderTransport) {
    this.#vault = options.vault;
    this.#transport = options.fetch ? { fetch: options.fetch } : {};
  }

  async listModels(ownerId: string, call?: Execution): Promise<ClaudeModel[]> {
    call?.enter('credentials');
    return this.#vault.withCredential(ownerId, async credential => {
      try {
        const models: ClaudeModel[] = [];
        call?.enter('model_lookup');
        const client = createClient(credential, this.#transport, call);
        for await (const model of client.models.list({}, call ? { signal: call.signal } : {})) models.push(modelSummary(model, credential.apiKey));
        return models;
      } catch (error) { call?.check(); throw safeError(error, 'metadata'); }
    });
  }

  async #withRequest<T>(ownerId: string, input: ClaudeMessageInput,
    call: Execution | undefined, send: (client: Anthropic, prompt: ReturnType<typeof prepare>, maxTokens: number, safeText: (text: string) => string) => Promise<T>): Promise<T> {
    call?.check();
    const prompt = prepare(input);
    const { body } = prompt;
    const { model, maxTokens: requestedMaxTokens } = input;
    // Reject known oversize input before reading/decrypting a key or validating
    // it. With an omitted budget, only max_tokens remains unknown at this point.
    assertMessagesRequestSize({ ...body, ...(requestedMaxTokens === undefined ? {} : { max_tokens: requestedMaxTokens }), stream: true });
    call?.enter('credentials');
    return this.#vault.withCredential(ownerId, async credential => {
      let phase: 'model' | 'message' = 'model';
      try {
        call?.check();
        const client = createClient(credential, this.#transport, call);
        // A caller can choose the output allowance. With no choice, use the
        // provider's published model maximum instead of imposing a hidden cap.
        if (requestedMaxTokens === undefined) call?.enter('model_lookup');
        const maxTokens = requestedMaxTokens ?? (await client.models.retrieve(model, {}, call ? { signal: call.signal } : {})).max_tokens;
        if (maxTokens === null || maxTokens === undefined) throw new ProviderError('MAX_TOKENS_REQUIRED');
        const request = { ...body, max_tokens: maxTokens };
        // The resolved model maximum can add bytes near the limit. Check the
        // exact final body before inference without changing content or budget.
        assertMessagesRequestSize({ ...request, stream: true });
        phase = 'message';
        return await send(client, prompt, maxTokens, value => redact(value, credential.apiKey));
      } catch (error) { call?.check(); throw safeError(error, phase); }
    });
  }

  async estimate(ownerId: string, input: ClaudeMessageInput, call?: Execution) {
    return this.#withRequest(ownerId, input, call, async (client, { body, prefix }, maxTokens) => {
      const count = async (messages: typeof body.messages) => {
        call?.enter('token_count');
        const { input_tokens } = await client.messages.countTokens({ ...body, messages }, call ? { signal: call.signal } : {});
        if (!Number.isSafeInteger(input_tokens) || input_tokens < 0) throw new ProviderError('CLAUDE_RESPONSE_INVALID');
        return input_tokens;
      };
      const total = await count(body.messages);
      const cache = input.cache ?? 'off';
      const prefixTokens = prefix ? Math.min(total, await count(prefix)) : total;
      return estimateCost(body.model, total, maxTokens, cache, cache === 'off' ? 0 : prefixTokens);
    });
  }

  async message(ownerId: string, input: ClaudeMessageInput, call?: Execution): Promise<ClaudeMessageResult> {
    // Resume postprocessing from a durable final reply, never by replaying
    // a Messages request. The worker supplies the same immutable input.
    if (call?.job?.saved) return call.job.saved;
    return this.#withRequest(ownerId, input, call, async (client, { body }, maxTokens, safeText) => {
      const request = { ...body, max_tokens: maxTokens };
      // A transport failure can follow a billable dispatch. Never replay it.
      call?.enter('inference');
      const message = await client.messages.stream(request, {
        maxRetries: 0, ...(call ? { signal: call.signal } : {}),
      }).finalMessage();
      call?.check();
      const text = message.content.filter(block => block.type === 'text').map(block => block.text).join('\n');
      const reply = {
        id: safeText(message.id), model: safeText(message.model),
        // Only visible text is returned. Thinking/signature blocks are neither
        // exposed to the caller nor stored as conversation messages.
        text: safeText(text), stopReason: message.stop_reason,
        usage: {
          inputTokens: message.usage.input_tokens, outputTokens: message.usage.output_tokens,
          cacheCreationInputTokens: message.usage.cache_creation_input_tokens ?? 0,
          cacheReadInputTokens: message.usage.cache_read_input_tokens ?? 0,
          ...(message.usage.cache_creation ? { cacheCreation: {
            fiveMinutes: message.usage.cache_creation.ephemeral_5m_input_tokens,
            oneHour: message.usage.cache_creation.ephemeral_1h_input_tokens,
          } } : {}),
        },
      };
      call?.received(reply);
      if (call?.job) await call.job.checkpoint(reply);
      return reply;
    });
  }
}

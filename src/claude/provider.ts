import Anthropic from '@anthropic-ai/sdk';
import type { ModelInfo } from '@anthropic-ai/sdk/resources/models';
import { normalizeCredential, type CredentialCandidate, type CredentialVault } from '../credentials/index.js';

const ANTHROPIC_ORIGIN = 'https://api.anthropic.com';

export type ProviderErrorCode =
  | 'CLAUDE_KEY_INVALID'
  | 'CLAUDE_WORKSPACE_REQUIRED'
  | 'CLAUDE_WORKSPACE_INVALID'
  | 'CLAUDE_PERMISSION_DENIED'
  | 'CLAUDE_BILLING_ERROR'
  | 'CLAUDE_RATE_LIMITED'
  | 'CLAUDE_MODEL_UNAVAILABLE'
  | 'CLAUDE_REQUEST_INVALID'
  | 'CLAUDE_UNAVAILABLE'
  | 'CLAUDE_NETWORK_ERROR'
  | 'CLAUDE_RESPONSE_INVALID'
  | 'MAX_TOKENS_REQUIRED';

const messages: Record<ProviderErrorCode, string> = {
  CLAUDE_KEY_INVALID: 'Anthropic rejected the API key. Check whether it was revoked or expired, then replace it in connection settings.',
  CLAUDE_WORKSPACE_REQUIRED: 'This key requires a workspace. Add the Anthropic workspace ID in connection settings.',
  CLAUDE_WORKSPACE_INVALID: 'Anthropic could not use the selected workspace. Check its ID and the key owner’s access.',
  CLAUDE_PERMISSION_DENIED: 'Anthropic denied this operation. Check the key owner’s organization, workspace, and model permissions.',
  CLAUDE_BILLING_ERROR: 'Anthropic reports a billing or spending-limit issue. Check your Claude Console billing settings.',
  CLAUDE_RATE_LIMITED: 'Anthropic temporarily rate-limited this request. Retry after your provider allowance is available.',
  CLAUDE_MODEL_UNAVAILABLE: 'Anthropic could not find or allow the requested model. Use list_claude_models to check available models.',
  CLAUDE_REQUEST_INVALID: 'Anthropic rejected the request. Check the model, input, and generation settings.',
  CLAUDE_UNAVAILABLE: 'Anthropic is temporarily unavailable. Please retry later.',
  CLAUDE_NETWORK_ERROR: 'The service could not complete the connection to Anthropic. Please retry later.',
  CLAUDE_RESPONSE_INVALID: 'Anthropic returned an unexpected response. Please retry later.',
  MAX_TOKENS_REQUIRED: 'Anthropic did not publish this model’s output-token maximum. Specify max_output_tokens for this request.',
};

/** No raw provider exception, headers, response body, or cause is retained. */
export class ProviderError extends Error {
  readonly code: ProviderErrorCode;
  readonly status: number;
  readonly invalidCredential: boolean;

  constructor(code: ProviderErrorCode) {
    super(messages[code]);
    this.name = 'ProviderError';
    this.code = code;
    this.invalidCredential = code === 'CLAUDE_KEY_INVALID';
    this.status = code === 'CLAUDE_RATE_LIMITED' ? 429
      : code === 'CLAUDE_UNAVAILABLE' || code === 'CLAUDE_NETWORK_ERROR' || code === 'CLAUDE_RESPONSE_INVALID' ? 502
      : code === 'CLAUDE_BILLING_ERROR' ? 402 : 400;
  }
}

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
  if (status === 401) return new ProviderError('CLAUDE_KEY_INVALID');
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

function createClient(credential: CredentialCandidate, transport: ProviderTransport): Anthropic {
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
};

export type ClaudeMessageInput = {
  model: string;
  messages: Array<{ role: 'user' | 'assistant'; content: string }>;
  maxTokens?: number;
  system?: string;
};

export type ClaudeMessageResult = {
  id: string;
  model: string;
  text: string;
  stopReason: string | null;
  usage: {
    inputTokens: number;
    outputTokens: number;
    cacheCreationInputTokens: number;
    cacheReadInputTokens: number;
  };
};

function redact(value: string, key: string): string { return value.replaceAll(key, '[REDACTED]'); }

function modelSummary(model: ModelInfo, key: string): ClaudeModel {
  return {
    id: redact(model.id, key), displayName: redact(model.display_name, key),
    maxTokens: model.max_tokens ?? null, maxInputTokens: model.max_input_tokens ?? null,
    lifecycle: model.lifecycle ?? 'active',
  };
}

export class ClaudeProvider {
  readonly #vault: CredentialVault;
  readonly #transport: ProviderTransport;

  constructor(options: { vault: CredentialVault } & ProviderTransport) {
    this.#vault = options.vault;
    this.#transport = options.fetch ? { fetch: options.fetch } : {};
  }

  async listModels(ownerId: string): Promise<ClaudeModel[]> {
    return this.#vault.withCredential(ownerId, async credential => {
      try {
        const models: ClaudeModel[] = [];
        for await (const model of createClient(credential, this.#transport).models.list()) models.push(modelSummary(model, credential.apiKey));
        return models;
      } catch (error) { throw safeError(error, 'metadata'); }
    });
  }

  async message(ownerId: string, input: ClaudeMessageInput): Promise<ClaudeMessageResult> {
    if (!input.model || input.messages.length === 0 || input.messages.some(message => !['user', 'assistant'].includes(message.role) || typeof message.content !== 'string')) {
      throw new ProviderError('CLAUDE_REQUEST_INVALID');
    }
    if (input.maxTokens !== undefined && (!Number.isSafeInteger(input.maxTokens) || input.maxTokens < 0)) throw new ProviderError('CLAUDE_REQUEST_INVALID');
    return this.#vault.withCredential(ownerId, async credential => {
      let phase: 'model' | 'message' = 'model';
      try {
        const client = createClient(credential, this.#transport);
        // A caller can choose the output allowance. With no choice, use the
        // provider's published model maximum instead of imposing a hidden cap.
        const maxTokens = input.maxTokens ?? (await client.models.retrieve(input.model)).max_tokens;
        if (maxTokens === null || maxTokens === undefined) throw new ProviderError('MAX_TOKENS_REQUIRED');
        phase = 'message';
        const message = await client.messages.stream({
          model: input.model, max_tokens: maxTokens, messages: input.messages,
          ...(input.system ? { system: input.system } : {}),
        }).finalMessage();
        const text = message.content.filter(block => block.type === 'text').map(block => block.text).join('\n');
        return {
          id: redact(message.id, credential.apiKey), model: redact(message.model, credential.apiKey),
          // Only visible text is returned. Thinking/signature blocks are neither
          // exposed to the caller nor stored as conversation messages.
          text: redact(text, credential.apiKey), stopReason: message.stop_reason,
          usage: {
            inputTokens: message.usage.input_tokens, outputTokens: message.usage.output_tokens,
            cacheCreationInputTokens: message.usage.cache_creation_input_tokens ?? 0,
            cacheReadInputTokens: message.usage.cache_read_input_tokens ?? 0,
          },
        };
      } catch (error) { throw safeError(error, phase); }
    });
  }
}

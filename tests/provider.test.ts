import { afterEach, describe, expect, it, vi } from 'vitest';
import { ClaudeProvider, validateAnthropicCredential, assertMessagesRequestSize, MAX_MESSAGES_REQUEST_BYTES, type ClaudeContentBlock, type ClaudeMessageContent } from '../src/claude/provider.js';
import { CredentialVault } from '../src/credentials/index.js';
import { getFixture } from '../src/fixtures.js';
import { KEY_A, KEY_B, deferred, vaultFixture } from './credentials-fixtures.js';

function json(value: unknown, status = 200) {
  return new Response(JSON.stringify(value), { status, headers: { 'content-type': 'application/json', 'x-should-retry': 'false' } });
}

function models(data: unknown[] = [], hasMore = false) {
  return json({ data, has_more: hasMore, first_id: (data[0] as { id?: string } | undefined)?.id ?? null, last_id: (data.at(-1) as { id?: string } | undefined)?.id ?? null });
}

const model = { id: 'claude-test', type: 'model', display_name: 'Test model', max_tokens: 77777, max_input_tokens: 200000, lifecycle: 'active' };

function messageStream(text: string, includeThinking = false) {
  const events: Record<string, unknown>[] = [
    { type: 'message_start', message: { id: 'msg-test', type: 'message', role: 'assistant', content: [], model: 'claude-test', stop_reason: null, stop_sequence: null, usage: { input_tokens: 12, output_tokens: 0, cache_creation_input_tokens: 3, cache_read_input_tokens: 4 } } },
  ];
  if (includeThinking) events.push(
    { type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '', signature: '' } },
    { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'synthetic non-visible block' } },
    { type: 'content_block_delta', index: 0, delta: { type: 'signature_delta', signature: 'synthetic-signature' } },
    { type: 'content_block_stop', index: 0 },
  );
  const index = includeThinking ? 1 : 0;
  events.push(
    { type: 'content_block_start', index, content_block: { type: 'text', text: '' } },
    { type: 'content_block_delta', index, delta: { type: 'text_delta', text } },
    { type: 'content_block_stop', index },
    { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 9 } },
    { type: 'message_stop' },
  );
  return new Response(events.map(event => `event: ${String(event.type)}\ndata: ${JSON.stringify(event)}\n\n`).join(''), { headers: { 'content-type': 'text/event-stream' } });
}

function requestUrl(input: Parameters<typeof fetch>[0]) { return typeof input === 'string' ? input : input instanceof URL ? input.href : input.url; }

afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks(); });

describe('Anthropic credential validation', () => {
  it('calls only the Models API with explicit credentials, fixed origin and no redirect following', async () => {
    vi.stubEnv('ANTHROPIC_API_KEY', KEY_B);
    vi.stubEnv('ANTHROPIC_AUTH_TOKEN', 'another-ambient-token');
    vi.stubEnv('ANTHROPIC_BASE_URL', 'https://untrusted.invalid');
    vi.stubEnv('ANTHROPIC_CUSTOM_HEADERS', `Authorization: Bearer ${KEY_B}\nx-api-key: ${KEY_B}\nanthropic-workspace-id: wrong-workspace\nOrigin: https://untrusted.invalid\nCookie: ambient-cookie`);
    vi.stubEnv('ANTHROPIC_LOG', 'debug');
    const output = vi.spyOn(console, 'debug').mockImplementation(() => {});
    const fetch = vi.fn<typeof globalThis.fetch>(async (input, init) => {
      const url = new URL(requestUrl(input));
      expect(url.origin).toBe('https://api.anthropic.com');
      expect(url.pathname).toBe('/v1/models');
      expect(url.searchParams.get('limit')).toBe('1');
      expect(init?.method).toBe('GET');
      expect(init?.redirect).toBe('error');
      const headers = new Headers(init?.headers);
      expect(headers.get('authorization')).toBe(`Bearer ${KEY_A}`);
      expect(headers.has('x-api-key')).toBe(false);
      expect(headers.get('anthropic-workspace-id')).toBe('workspace-A');
      expect(headers.has('origin')).toBe(false);
      expect(headers.has('cookie')).toBe(false);
      expect(init?.body).toBeUndefined();
      return models();
    });
    await expect(validateAnthropicCredential({ apiKey: KEY_A, workspaceId: 'workspace-A' }, { fetch })).resolves.toBeUndefined();
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(output).not.toHaveBeenCalled();
  });

  it('omits workspace selection for workspace-scoped keys even when ambient headers specify one', async () => {
    vi.stubEnv('ANTHROPIC_CUSTOM_HEADERS', 'Anthropic-Workspace-Id: wrong-workspace');
    await validateAnthropicCredential({ apiKey: KEY_A }, { fetch: async (_input, init) => {
      expect(new Headers(init?.headers).has('anthropic-workspace-id')).toBe(false);
      return models();
    } });
  });

  it.each([
    [401, 'authentication_error', `Expired credential ${KEY_A}`, 'CLAUDE_KEY_INVALID'],
    [400, 'invalid_request_error', 'This API key is not scoped to a workspace, so this request must include the anthropic-workspace-id header.', 'CLAUDE_WORKSPACE_REQUIRED'],
    [400, 'invalid_request_error', 'anthropic-workspace-id header must be a valid workspace ID.', 'CLAUDE_WORKSPACE_INVALID'],
    [404, 'not_found_error', 'Workspace `some-uuid` not found.', 'CLAUDE_WORKSPACE_INVALID'],
    [403, 'permission_error', `Denied ${KEY_A}`, 'CLAUDE_PERMISSION_DENIED'],
    [413, 'request_too_large', `Oversized ${KEY_A}`, 'CLAUDE_REQUEST_TOO_LARGE'],
    [402, 'billing_error', `No credits ${KEY_A}`, 'CLAUDE_BILLING_ERROR'],
    [400, 'invalid_request_error', 'Your credit balance is too low.', 'CLAUDE_BILLING_ERROR'],
    [429, 'rate_limit_error', 'Monthly spend cap reached.', 'CLAUDE_BILLING_ERROR'],
    [429, 'rate_limit_error', 'Too many requests.', 'CLAUDE_RATE_LIMITED'],
    [500, 'api_error', `Provider exception contains ${KEY_A}`, 'CLAUDE_UNAVAILABLE'],
    [400, 'invalid_request_error', `Other problem contains ${KEY_A}`, 'CLAUDE_REQUEST_INVALID'],
  ])('classifies HTTP %i safely as %s', async (status, type, diagnostic, expectedCode) => {
    try {
      await validateAnthropicCredential({ apiKey: KEY_A }, { fetch: async () => json({ type: 'error', error: { type, message: diagnostic }, request_id: `includes-${KEY_A}` }, status) });
      throw new Error('Expected provider error.');
    } catch (error) {
      expect(error).toMatchObject({ code: expectedCode });
      expect(`${JSON.stringify(error)} ${String(error)}`).not.toContain(KEY_A);
      expect(error).not.toHaveProperty('cause');
    }
  });

  it('classifies structured organization/credit errors without exposing details', async () => {
    const response = { type: 'error', error: { type: 'invalid_request_error', message: 'Organization disabled.', details: { error_code: 'organization_on_hold', secret: KEY_A } } };
    await expect(validateAnthropicCredential({ apiKey: KEY_A }, { fetch: async () => json(response, 400) })).rejects.toMatchObject({ code: 'CLAUDE_PERMISSION_DENIED' });
  });

  it('does not turn invalid input into network traffic', async () => {
    const fetch = vi.fn<typeof globalThis.fetch>();
    await expect(validateAnthropicCredential({ apiKey: '' }, { fetch })).rejects.toMatchObject({ code: 'CLAUDE_KEY_FORMAT_INVALID' });
    expect(fetch).not.toHaveBeenCalled();
  });

  it('sanitizes a low-level network exception containing a key', async () => {
    // The SDK's normal retry policy remains active. This test makes each attempt
    // fail before network dispatch and checks only the final safe error.
    await expect(validateAnthropicCredential({ apiKey: KEY_A }, { fetch: async () => { throw new Error(`Network exception ${KEY_A}`); } })).rejects.toMatchObject({ code: 'CLAUDE_NETWORK_ERROR' });
  });
});

describe('per-connection Claude calls', () => {
  it('runs simultaneous streaming requests with each owner’s own key and workspace', async () => {
    const { vault } = vaultFixture();
    await Promise.all([vault.save('A', { apiKey: KEY_A, workspaceId: 'workspace-A' }), vault.save('B', { apiKey: KEY_B, workspaceId: 'workspace-B' })]);
    const gate = deferred();
    const seen: Array<{ key: string | null; workspace: string | null }> = [];
    const provider = new ClaudeProvider({ vault, fetch: async (_input, init) => {
      const headers = new Headers(init?.headers);
      const key = headers.get('authorization');
      seen.push({ key, workspace: headers.get('anthropic-workspace-id') });
      if (key === `Bearer ${KEY_A}`) await gate.promise;
      else gate.resolve();
      expect(String(init?.body)).not.toContain(KEY_A);
      expect(String(init?.body)).not.toContain(KEY_B);
      return messageStream(key === `Bearer ${KEY_A}` ? 'Owner A answer' : 'Owner B answer');
    } });
    const [a, b] = await Promise.all([
      provider.message('A', { model: model.id, messages: [{ role: 'user', content: 'Question A' }], maxTokens: 50000 }),
      provider.message('B', { model: model.id, messages: [{ role: 'user', content: 'Question B' }], maxTokens: 50000 }),
    ]);
    expect(a.text).toBe('Owner A answer');
    expect(b.text).toBe('Owner B answer');
    expect(seen).toEqual(expect.arrayContaining([{ key: `Bearer ${KEY_A}`, workspace: 'workspace-A' }, { key: `Bearer ${KEY_B}`, workspace: 'workspace-B' }]));
  });

  it('uses the provider maximum when omitted, preserves conversation turns, and returns only visible text and usage', async () => {
    const { vault } = vaultFixture();
    await vault.save('A', { apiKey: KEY_A });
    const requests: string[] = [];
    const provider = new ClaudeProvider({ vault, fetch: async (input, init) => {
      const url = new URL(requestUrl(input));
      requests.push(url.pathname);
      if (url.pathname.startsWith('/v1/models/')) return json(model);
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      expect(body.max_tokens).toBe(77777);
      expect(body.messages).toEqual([{ role: 'user', content: 'First' }, { role: 'assistant', content: 'Reply' }, { role: 'user', content: 'Follow-up' }]);
      expect(body.system).toBe('Be clear.');
      expect(body.stream).toBe(true);
      return messageStream('Visible answer', true);
    } });
    const result = await provider.message('A', { model: model.id, messages: [{ role: 'user', content: 'First' }, { role: 'assistant', content: 'Reply' }, { role: 'user', content: 'Follow-up' }], system: 'Be clear.' });
    expect(requests).toEqual(['/v1/models/claude-test', '/v1/messages']);
    expect(result).toEqual({ id: 'msg-test', model: 'claude-test', text: 'Visible answer', stopReason: 'end_turn', usage: { inputTokens: 12, outputTokens: 9, cacheCreationInputTokens: 3, cacheReadInputTokens: 4 } });
    expect(JSON.stringify(result)).not.toContain('synthetic non-visible block');
    expect(JSON.stringify(result)).not.toContain('synthetic-signature');
  });

  it('does not clamp caller-specified output settings or perform a model lookup when supplied', async () => {
    const { vault } = vaultFixture();
    await vault.save('A', { apiKey: KEY_A });
    const fetch = vi.fn<typeof globalThis.fetch>(async (_input, init) => {
      expect((JSON.parse(String(init?.body)) as { max_tokens: number }).max_tokens).toBe(500000);
      return messageStream('Done');
    });
    await new ClaudeProvider({ vault, fetch }).message('A', { model: model.id, messages: [{ role: 'user', content: 'Hello' }], maxTokens: 500000 });
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('asks for max_tokens if model metadata does not publish a maximum', async () => {
    const { vault } = vaultFixture();
    await vault.save('A', { apiKey: KEY_A });
    const fetch = vi.fn<typeof globalThis.fetch>(async () => json({ ...model, max_tokens: null }));
    await expect(new ClaudeProvider({ vault, fetch }).message('A', { model: model.id, messages: [{ role: 'user', content: 'Hello' }] })).rejects.toMatchObject({ code: 'MAX_TOKENS_REQUIRED' });
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('paginates available models and returns safe capability metadata', async () => {
    const { vault } = vaultFixture();
    await vault.save('A', { apiKey: KEY_A });
    const fetch = vi.fn<typeof globalThis.fetch>(async input => {
      const url = new URL(requestUrl(input));
      return url.searchParams.has('after_id') ? models([{ ...model, id: 'second' }]) : models([model], true);
    });
    expect(await new ClaudeProvider({ vault, fetch }).listModels('A')).toEqual([
      { id: 'claude-test', displayName: 'Test model', maxTokens: 77777, maxInputTokens: 200000, lifecycle: 'active', capabilities: { imageInput: null, structuredOutputs: null, minimumCacheTokens: null } },
      { id: 'second', displayName: 'Test model', maxTokens: 77777, maxInputTokens: 200000, lifecycle: 'active', capabilities: { imageInput: null, structuredOutputs: null, minimumCacheTokens: null } },
    ]);
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it('never uses an operator credential for an owner with no saved key', async () => {
    vi.stubEnv('ANTHROPIC_API_KEY', KEY_B);
    const { vault } = vaultFixture();
    const fetch = vi.fn<typeof globalThis.fetch>();
    const provider = new ClaudeProvider({ vault, fetch });
    await expect(provider.message('A', { model: model.id, messages: [{ role: 'user', content: 'Hello' }], maxTokens: 100 })).rejects.toMatchObject({ code: 'CLAUDE_KEY_REQUIRED' });
    await expect(provider.listModels('A')).rejects.toMatchObject({ code: 'CLAUDE_KEY_REQUIRED' });
    expect(fetch).not.toHaveBeenCalled();
  });

  it('marks rejected saved credentials for repair while preserving the caller’s OAuth session', async () => {
    const { vault } = vaultFixture();
    await vault.save('A', { apiKey: KEY_A });
    const provider = new ClaudeProvider({ vault, fetch: async () => json({ type: 'error', error: { type: 'authentication_error', message: `Expired ${KEY_A}` } }, 401) });
    await expect(provider.listModels('A')).rejects.toMatchObject({ code: 'CLAUDE_KEY_INVALID', status: 400 });
    expect(await vault.status('A')).toMatchObject({ status: 'needs_attention' });
  });

  it('does not echo an API key even if a provider response unexpectedly contains it', async () => {
    const { vault } = vaultFixture();
    await vault.save('A', { apiKey: KEY_A });
    const provider = new ClaudeProvider({ vault, fetch: async () => messageStream(`Visible ${KEY_A}`) });
    const result = await provider.message('A', { model: model.id, messages: [{ role: 'user', content: 'Hello' }], maxTokens: 100 });
    expect(result.text).toBe('Visible [REDACTED]');
    expect(JSON.stringify(result)).not.toContain(KEY_A);
  });

  it('validates a replacement through the real SDK metadata path before making it available', async () => {
    const { repository, cipher } = vaultFixture();
    const called: string[] = [];
    const fetch: typeof globalThis.fetch = async (_input, init) => {
      const authorization = new Headers(init?.headers).get('authorization')!;
      called.push(authorization);
      return authorization === `Bearer ${KEY_A}` ? models() : json({ error: { type: 'authentication_error', message: 'Invalid key.' } }, 401);
    };
    const vault = new CredentialVault({ repository, cipher, validate: candidate => validateAnthropicCredential(candidate, { fetch }) });
    await vault.save('A', { apiKey: KEY_A });
    await expect(vault.save('A', { apiKey: KEY_B })).rejects.toMatchObject({ code: 'CLAUDE_KEY_INVALID' });
    expect(await vault.withCredential('A', async key => key.apiKey)).toBe(KEY_A);
    expect(called).toEqual([`Bearer ${KEY_A}`, `Bearer ${KEY_B}`]);
  });

  it('revalidates a stale key through Models before sending a requested message, then skips redundant validation after success', async () => {
    const { repository, cipher } = vaultFixture();
    let time = Date.now();
    const paths: string[] = [];
    const fetch: typeof globalThis.fetch = async (input, init) => {
      const url = new URL(requestUrl(input));
      paths.push(url.pathname);
      expect(new Headers(init?.headers).get('authorization')).toBe(`Bearer ${KEY_A}`);
      return url.pathname === '/v1/models' ? models() : messageStream('Synthetic reply');
    };
    const vault = new CredentialVault({ repository, cipher, validate: candidate => validateAnthropicCredential(candidate, { fetch }), now: () => new Date(time) });
    await vault.save('A', { apiKey: KEY_A });
    time += 24 * 60 * 60 * 1000;
    const provider = new ClaudeProvider({ vault, fetch });
    const input = { model: model.id, messages: [{ role: 'user' as const, content: 'Hello' }], maxTokens: 100 };
    await provider.message('A', input);
    await provider.message('A', input);
    expect(paths).toEqual(['/v1/models', '/v1/models', '/v1/messages', '/v1/messages']);
    expect(await vault.status('A')).toMatchObject({ lastUsedAt: new Date(time).toISOString(), validatedAt: new Date(time).toISOString() });
  });

  it.each([[401, 'CLAUDE_KEY_INVALID', 'needs_attention'], [429, 'CLAUDE_RATE_LIMITED', 'ready']] as const)(
    'does not send a requested message after Models responds %i during lazy validation', async (status, code, credentialStatus) => {
      const { repository, cipher } = vaultFixture();
      let time = Date.now(), reject = false;
      const paths: string[] = [];
      const fetch: typeof globalThis.fetch = async input => {
        const url = new URL(requestUrl(input));
        paths.push(url.pathname);
        return reject ? json({ error: { type: status === 401 ? 'authentication_error' : 'rate_limit_error', message: 'Synthetic rejection.' } }, status) : models();
      };
      const vault = new CredentialVault({ repository, cipher, validate: candidate => validateAnthropicCredential(candidate, { fetch }), now: () => new Date(time) });
      await vault.save('A', { apiKey: KEY_A });
      time += 24 * 60 * 60 * 1000;
      reject = true;
      const provider = new ClaudeProvider({ vault, fetch });
      await expect(provider.message('A', { model: model.id, messages: [{ role: 'user', content: 'Hello' }], maxTokens: 100 })).rejects.toMatchObject({ code });
      expect(paths).toEqual(['/v1/models', '/v1/models']);
      expect(await vault.status('A')).toMatchObject({ status: credentialStatus });
      expect(await vault.status('A')).not.toHaveProperty('lastUsedAt');
    },
  );
});

describe('prepared multimodal message content', () => {
  const png = getFixture('marker.png')!.data;
  const image: ClaudeContentBlock = { type: 'image', source: { type: 'base64', media_type: 'image/png', data: png.toString('base64') } };
  const signedUrl = 'https://files.example.test/private-model?signature=synthetic-signature-not-for-provider';
  const fileId = 'synthetic-native-file-id-not-for-provider';

  it('sends exact prepared source text and image bytes with prior turns, without attachment transport metadata', async () => {
    const { vault } = vaultFixture();
    await vault.save('A', { apiKey: KEY_A, workspaceId: 'workspace-A' });
    const source = '// Millimetres; café, Δ\r\nmodule divider() { cube([20, 30, 4]); }\r\n';
    // Deliberately include descriptor metadata to ensure projection does not
    // copy accidental caller properties into the provider's content blocks.
    const content = [
      { type: 'text', text: 'Review the model and reference image.' },
      { type: 'text', text: source, file_id: fileId, download_url: signedUrl },
      { ...image, file_id: fileId, download_url: signedUrl,
        source: { type: 'base64', media_type: 'image/png', data: png.toString('base64'), file_id: fileId, download_url: signedUrl } },
    ] as ClaudeContentBlock[];
    const fetch = vi.fn<typeof globalThis.fetch>(async (input, init) => {
      expect(new URL(requestUrl(input)).pathname).toBe('/v1/messages');
      const headers = new Headers(init?.headers);
      expect(headers.get('authorization')).toBe(`Bearer ${KEY_A}`);
      expect(headers.get('anthropic-workspace-id')).toBe('workspace-A');
      const serialized = String(init?.body);
      expect(serialized).not.toContain(signedUrl);
      expect(serialized).not.toContain(fileId);
      expect(serialized).not.toContain(KEY_A);
      const body = JSON.parse(serialized);
      expect(assertMessagesRequestSize(body)).toBe(Buffer.byteLength(serialized, 'utf8'));
      expect(body).toMatchObject({ model: 'caller-chosen-model', max_tokens: 500000, system: 'Check clearances.', stream: true });
      expect(body.messages).toEqual([
        { role: 'user', content: 'Initial dimensions' },
        { role: 'assistant', content: [{ type: 'text', text: 'Prior visible answer' }] },
        { role: 'user', content: [{ type: 'text', text: 'Review the model and reference image.' }, { type: 'text', text: source }, image] },
      ]);
      expect(Buffer.from(body.messages[2].content[2].source.data, 'base64')).toEqual(png);
      return messageStream(`Visible review ${KEY_A}`, true);
    });
    const before = structuredClone(content);
    const result = await new ClaudeProvider({ vault, fetch }).message('A', {
      model: 'caller-chosen-model', system: 'Check clearances.', maxTokens: 500000,
      messages: [{ role: 'user', content: 'Initial dimensions' }, { role: 'assistant', content: [{ type: 'text', text: 'Prior visible answer' }] }, { role: 'user', content }],
    });
    expect(content).toEqual(before);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(result.text).toBe('Visible review [REDACTED]');
    for (const omitted of [KEY_A, signedUrl, fileId, 'synthetic non-visible block', 'synthetic-signature']) expect(JSON.stringify(result)).not.toContain(omitted);
  });

  it.each(['image/png', 'image/jpeg', 'image/gif', 'image/webp'] as const)('accepts a prepared base64 %s source without converting its bytes', async mediaType => {
    const { vault } = vaultFixture();
    await vault.save('A', { apiKey: KEY_A });
    // Format decoding belongs to attachment preparation; this boundary checks
    // the SDK block shape and exact base64 bytes, using an injected transport.
    const data = Buffer.from(`synthetic-prepared-${mediaType}-bytes\0`, 'utf8').toString('base64');
    const block: ClaudeContentBlock = { type: 'image', source: { type: 'base64', media_type: mediaType, data } };
    const fetch = vi.fn<typeof globalThis.fetch>(async (_input, init) => {
      expect(JSON.parse(String(init?.body)).messages).toEqual([{ role: 'user', content: [block] }]);
      return messageStream('Synthetic image response');
    });
    await new ClaudeProvider({ vault, fetch }).message('A', { model: model.id, messages: [{ role: 'user', content: [block] }], maxTokens: 100 });
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('uses the selected model’s published output maximum for image messages when the caller omits it', async () => {
    const { vault } = vaultFixture();
    await vault.save('A', { apiKey: KEY_A });
    const paths: string[] = [];
    const provider = new ClaudeProvider({ vault, fetch: async (input, init) => {
      const path = new URL(requestUrl(input)).pathname;
      paths.push(path);
      if (path === '/v1/models/claude-test') return json(model);
      expect(JSON.parse(String(init?.body))).toMatchObject({ model: model.id, max_tokens: model.max_tokens, messages: [{ role: 'user', content: [image] }] });
      return messageStream('Synthetic image response');
    } });
    await provider.message('A', { model: model.id, messages: [{ role: 'user', content: [image] }] });
    expect(paths).toEqual(['/v1/models/claude-test', '/v1/messages']);
  });

  it('keeps concurrent image/source payloads and response redaction scoped to their own connection', async () => {
    const { vault } = vaultFixture();
    await Promise.all([vault.save('A', { apiKey: KEY_A, workspaceId: 'workspace-A' }), vault.save('B', { apiKey: KEY_B, workspaceId: 'workspace-B' })]);
    const payload = (owner: string): ClaudeContentBlock[] => [
      { type: 'text', text: `source-for-${owner}` },
      { type: 'image', source: { type: 'base64', media_type: 'image/png', data: Buffer.from(`synthetic-image-for-${owner}`).toString('base64') } },
    ];
    const gate = deferred();
    const fetch = vi.fn<typeof globalThis.fetch>(async (_input, init) => {
      const headers = new Headers(init?.headers);
      const key = headers.get('authorization');
      const owner = key === `Bearer ${KEY_A}` ? 'A' : 'B';
      expect(key).toBe(`Bearer ${owner === 'A' ? KEY_A : KEY_B}`);
      expect(headers.get('anthropic-workspace-id')).toBe(`workspace-${owner}`);
      expect(JSON.parse(String(init?.body)).messages).toEqual([{ role: 'user', content: payload(owner) }]);
      if (owner === 'A') await gate.promise;
      else gate.resolve();
      return messageStream(`Reply for ${owner}: ${owner === 'A' ? KEY_A : KEY_B}`, true);
    });
    const provider = new ClaudeProvider({ vault, fetch });
    const [a, b] = await Promise.all(['A', 'B'].map(owner => provider.message(owner, { model: model.id, messages: [{ role: 'user', content: payload(owner) }], maxTokens: 100 })));
    expect(a!.text).toBe('Reply for A: [REDACTED]');
    expect(b!.text).toBe('Reply for B: [REDACTED]');
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it.each([
    ['null', null], ['empty blocks', []], ['non-array object', { type: 'text', text: 'Hello' }],
    ['null block', [null]], ['text without text', [{ type: 'text' }]], ['non-string text', [{ type: 'text', text: 123 }]],
    ['thinking block', [{ type: 'thinking', thinking: 'synthetic-hidden-input', signature: 'synthetic' }]],
    ['tool block', [{ type: 'tool_use', id: 'synthetic', name: 'tool', input: {} }]],
    ['URL image', [{ type: 'image', source: { type: 'url', url: signedUrl } }]],
    ['provider file image', [{ type: 'image', source: { type: 'file', file_id: fileId } }]],
    ['missing image source', [{ type: 'image' }]],
    ['unsupported image type', [{ type: 'image', source: { type: 'base64', media_type: 'image/svg+xml', data: 'YQ==' } }]],
    ['non-string media type', [{ type: 'image', source: { type: 'base64', media_type: { value: 'image/png' }, data: 'YQ==' } }]],
    ['empty image data', [{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: '' } }]],
    ['non-string image data', [{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: ['YQ=='] } }]],
    ['malformed base64', [{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'not base64' } }]],
    ['unpadded base64', [{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'YQ' } }]],
    ['base64url data', [{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: '_w==' } }]],
    ['noncanonical base64 padding bits', [{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'YR==' } }]],
    ['data URL', [{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'data:image/png;base64,YQ==' } }]],
  ])('rejects %s before revalidation or provider traffic', async (_label, content) => {
    const validate = vi.fn(async () => {});
    const { vault, repository } = vaultFixture(validate);
    await vault.save('A', { apiKey: KEY_A });
    repository.records.get('A')!.validatedAt = new Date(0);
    validate.mockClear();
    const before = structuredClone(repository.records.get('A'));
    const fetch = vi.fn<typeof globalThis.fetch>();
    const provider = new ClaudeProvider({ vault, fetch });
    await expect(provider.message('A', { model: model.id, messages: [{ role: 'user', content: content as ClaudeMessageContent }], maxTokens: 100 })).rejects.toMatchObject({ code: 'CLAUDE_REQUEST_INVALID' });
    expect(validate).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
    expect(repository.records.get('A')).toEqual(before);
  });

  it.each([
    [401, 'CLAUDE_KEY_INVALID', 'needs_attention'], [402, 'CLAUDE_BILLING_ERROR', 'ready'],
    [403, 'CLAUDE_PERMISSION_DENIED', 'ready'], [404, 'CLAUDE_MODEL_UNAVAILABLE', 'ready'], [413, 'CLAUDE_REQUEST_TOO_LARGE', 'ready'],
    [429, 'CLAUDE_RATE_LIMITED', 'ready'], [500, 'CLAUDE_UNAVAILABLE', 'ready'],
  ])('keeps the existing sanitized HTTP %i classification for image requests', async (status, code, state) => {
    const { vault } = vaultFixture();
    await vault.save('A', { apiKey: KEY_A });
    const fetch = vi.fn<typeof globalThis.fetch>(async () => json({ error: { type: 'synthetic_error', message: `Failure ${KEY_A} ${signedUrl} ${fileId}` }, request_id: `request-${KEY_A}` }, Number(status)));
    const provider = new ClaudeProvider({ vault, fetch });
    const error = await provider.message('A', { model: model.id, messages: [{ role: 'user', content: [image] }], maxTokens: 100 }).catch(error => error);
    expect(error).toMatchObject({ code });
    for (const omitted of [KEY_A, signedUrl, fileId]) expect(`${String(error)} ${JSON.stringify(error)}`).not.toContain(omitted);
    expect(error).not.toHaveProperty('cause');
    expect(await vault.status('A')).toMatchObject({ status: state, lastProviderError: { code } });
    expect(fetch).toHaveBeenCalledTimes(1);
  });
});

describe('serialized Messages request size', () => {
  it.each([
    '', 'plain text', 'Quotes: " backslash: \\ controls: \b\f\n\r\t\v\0', 'café, Δ, 🧩',
    'a'.repeat(16_383) + '🧩' + 'b'.repeat(16_385), 'lone surrogates: \ud800 \udc00',
  ])('counts exact UTF-8 JSON bytes and accepts the inclusive boundary (%#)', value => {
    const body = { model: model.id, system: value, stream: true, max_tokens: 500000,
      messages: [{ role: 'user', content: [{ type: 'text', text: value }, { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'YQ==' } }] }] };
    const expected = Buffer.byteLength(JSON.stringify(body), 'utf8');
    const before = structuredClone(body);
    expect(assertMessagesRequestSize(body, expected)).toBe(expected);
    expect(assertMessagesRequestSize(body, expected + 1)).toBe(expected);
    expect(() => assertMessagesRequestSize(body, expected - 1)).toThrowError(expect.objectContaining({ code: 'CLAUDE_REQUEST_TOO_LARGE', status: 413 }));
    expect(body).toEqual(before);
  });

  it('accounts for max_tokens when an omitted budget is resolved without reserving a smaller arbitrary limit', () => {
    const known = { model: model.id, messages: [{ role: 'user', content: 'Synthetic source' }], stream: true };
    const resolved = { ...known, max_tokens: model.max_tokens };
    const knownBytes = Buffer.byteLength(JSON.stringify(known)), resolvedBytes = Buffer.byteLength(JSON.stringify(resolved));
    expect(assertMessagesRequestSize(known, knownBytes)).toBe(knownBytes);
    expect(() => assertMessagesRequestSize(resolved, knownBytes)).toThrowError(expect.objectContaining({ code: 'CLAUDE_REQUEST_TOO_LARGE' }));
    expect(assertMessagesRequestSize(resolved, resolvedBytes)).toBe(resolvedBytes);
    expect(resolved.max_tokens).toBe(model.max_tokens);
  });

  it('rejects a practical escaping-heavy source before reading a vault or making any provider request', async () => {
    expect(MAX_MESSAGES_REQUEST_BYTES).toBe(128_000_000);
    // This fits inside one 25 MiB downloaded file, but JSON's six-byte escape
    // for vertical tab takes its serialized content over the published cap.
    const source = '\v'.repeat(Math.floor(MAX_MESSAGES_REQUEST_BYTES / 6) + 1);
    expect(Buffer.byteLength(source)).toBeLessThan(25 * 1024 * 1024);
    const { vault } = vaultFixture();
    const withCredential = vi.spyOn(vault, 'withCredential');
    const fetch = vi.fn<typeof globalThis.fetch>();
    const provider = new ClaudeProvider({ vault, fetch });
    for (const maxTokens of [undefined, 500000]) {
      await expect(provider.message('no-key-needed-for-preflight', { model: model.id,
        messages: [{ role: 'user', content: [{ type: 'text', text: source }] }],
        ...(maxTokens === undefined ? {} : { maxTokens }),
      })).rejects.toMatchObject({ code: 'CLAUDE_REQUEST_TOO_LARGE', status: 413 });
    }
    expect(withCredential).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
  });
});

describe('context, counting and caching', () => {
  const id = 'claude-haiku-5-5';
  const prompt = { model: id, messages: [{ role: 'user' as const, content: 'Check the material' }] };
  async function service(fetch: typeof globalThis.fetch) {
    const { vault } = vaultFixture();
    await vault.save('A', { apiKey: KEY_A, workspaceId: 'workspace-A' });
    return new ClaudeProvider({ vault, fetch });
  }

  it('forwards only selected capability flags and distinguishes false from unknown', async () => {
    const provider = await service(async () => models([{ ...model, id, capabilities: {
      image_input: { supported: true }, structured_outputs: { supported: false }, extra: KEY_A,
    } }]));
    const result = await provider.listModels('A');
    expect(result[0]?.capabilities).toEqual({ imageInput: true, structuredOutputs: false, minimumCacheTokens: 512 });
    expect(JSON.stringify(result)).not.toContain(KEY_A);
  });

  it.each(['off', '5m', '1h'] as const)('counts a whole prompt once with cache %s and no model request for explicit zero budget', async cache => {
    const fetch = vi.fn<typeof globalThis.fetch>(async (url, init) => {
      expect(requestUrl(url)).toBe('https://api.anthropic.com/v1/messages/count_tokens');
      expect(new Headers(init?.headers).get('anthropic-workspace-id')).toBe('workspace-A');
      const content = cache === 'off' ? 'Check the material' : [
        { type: 'text', text: 'Check the material', cache_control: { type: 'ephemeral', ttl: cache } },
      ];
      expect(JSON.parse(String(init?.body))).toEqual({ model: id, messages: [{ role: 'user', content }], system: 'Test' });
      return json({ input_tokens: 512 });
    });
    const provider = await service(fetch);
    const plan = await provider.estimate('A', { ...prompt, cache, system: 'Test', maxTokens: 0 });
    expect(plan.maxOutputTokens).toBe(0);
    expect(plan.cache.prefixTokens).toBe(cache === 'off' ? 0 : 512);
    expect(fetch).toHaveBeenCalledOnce();
  });

  it('removes arbitrary block controls, does not mutate inputs, and retains the provider TTL breakdown', async () => {
    const blocks = [
      { type: 'text' as const, text: 'first', cache_control: { type: 'ephemeral' as const, ttl: '5m' as const } },
      { type: 'text' as const, text: 'second' }, { type: 'text' as const, text: 'question' },
    ];
    const copy = structuredClone(blocks);
    const provider = await service(async (_url, init) => {
      expect(JSON.parse(String(init?.body)).messages[0].content).toEqual([
        { type: 'text', text: 'first' }, { ...blocks[1], cache_control: { type: 'ephemeral', ttl: '1h' } }, blocks[2],
      ]);
      const stream = messageStream('OK');
      const text = (await stream.text()).replace('"cache_creation_input_tokens":3',
        '"cache_creation_input_tokens":3,"cache_creation":{"ephemeral_5m_input_tokens":0,"ephemeral_1h_input_tokens":3}');
      return new Response(text, { headers: stream.headers });
    });
    const reply = await provider.message('A', { model: id, messages: [{ role: 'user', content: blocks }], cache: '1h', maxTokens: 100 });
    expect(reply.usage.cacheCreation).toEqual({ fiveMinutes: 0, oneHour: 3 });
    expect(blocks).toEqual(copy);
  });

  it.each([null, -1, 1.5, '12'])('does not turn invalid count %s into a quote or message', async value => {
    const fetch = vi.fn<typeof globalThis.fetch>(async () => json({ input_tokens: value }));
    const provider = await service(fetch);
    await expect(provider.estimate('A', { ...prompt, maxTokens: 200 })).rejects.toMatchObject({ code: 'CLAUDE_RESPONSE_INVALID' });
    expect(fetch).toHaveBeenCalledOnce();
  });

  it('sanitizes errors counting a prefix without falling through to a billed call', async () => {
    const paths: string[] = [];
    const provider = await service(async url => {
      paths.push(new URL(requestUrl(url)).pathname);
      return paths.length === 1 ? json({ input_tokens: 700 }) : json({ error: { message: KEY_A } }, 429);
    });
    const messages = [{ role: 'user' as const, content: [{ type: 'text' as const, text: 'reference' }, { type: 'text' as const, text: 'question' }] }];
    const error = await provider.estimate('A', { model: id, messages, cache: '5m', maxTokens: 200 }).catch(e => e);
    expect(error).toMatchObject({ code: 'CLAUDE_RATE_LIMITED' });
    expect(JSON.stringify(error)).not.toContain(KEY_A);
    expect(paths).toEqual(['/v1/messages/count_tokens', '/v1/messages/count_tokens']);
  });

  it('does not retry a failed CAD generation', async () => {
    const fetch = vi.fn<typeof globalThis.fetch>(async () => new Response('temporary', { status: 503 }));
    const provider = await service(fetch);
    await expect(provider.message('A', { ...prompt, singleAttempt: true, maxTokens: 5000 })).rejects.toMatchObject({ code: 'CLAUDE_UNAVAILABLE' });
    expect(fetch).toHaveBeenCalledOnce();
  });

  it('never retries a failed cache write or falls back to a different request', async () => {
    const fetch = vi.fn<typeof globalThis.fetch>(async () => new Response('temporary', { status: 503 }));
    const provider = await service(fetch);
    await expect(provider.message('A', { ...prompt, maxTokens: 500_000, cache: '5m' })).rejects.toMatchObject({ code: 'CLAUDE_UNAVAILABLE' });
    expect(fetch).toHaveBeenCalledOnce();
    expect(JSON.parse(String(fetch.mock.calls[0]?.[1]?.body))).toMatchObject({ model: id, max_tokens: 500_000 });
  });
});

import { afterEach, describe, expect, it, vi } from 'vitest';
import { ClaudeProvider, validateAnthropicCredential } from '../src/claude/provider.js';
import { CredentialVault } from '../src/credentials/index.js';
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
      { id: 'claude-test', displayName: 'Test model', maxTokens: 77777, maxInputTokens: 200000, lifecycle: 'active' },
      { id: 'second', displayName: 'Test model', maxTokens: 77777, maxInputTokens: 200000, lifecycle: 'active' },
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

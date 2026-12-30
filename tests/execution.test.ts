import { describe, it, expect, vi } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createClaudeServer } from '../src/claude/server.js';
import { Execution, PRODUCTION_DEADLINE_MS } from '../src/claude/execution.js';
import { ClaudeProvider } from '../src/claude/provider.js';
import { CredentialVault } from '../src/credentials/index.js';
import { deferred, KEY_A, vaultFixture } from './credentials-fixtures.js';

const prompt = { model: 'synthetic', maxTokens: 9000, messages: [{ role: 'user' as const, content: 'fixture' }] };
const active = () => new AbortController().signal;
const stopped = { code: 'RELAY_CANCELLED' };

describe('execution boundaries', () => {
  it('does not begin work with an exhausted budget, including time spent authenticating', () => {
    const call = new Execution(active(), { signal: active(), started: performance.now() - 300_000, timeoutMs: PRODUCTION_DEADLINE_MS });
    try {
      expect(() => call.dispatch()).toThrow(expect.objectContaining({ code: 'RELAY_TIMEOUT' }));
      expect(call.report()).toMatchObject({ phase: 'prepare', inference: 'not_sent', inference_attempts: 0 });
    } finally { call.close(); }
  });

  it('isolates cancellation and never discloses a supplied abort reason', async () => {
    const controller = new AbortController();
    const call = new Execution(controller.signal);
    const peer = new Execution(active());
    const pending = deferred();
    const done = call.wait(pending.promise);
    controller.abort(new Error(KEY_A));
    await expect(done).rejects.toMatchObject(stopped);
    expect(() => call.check()).toThrow('The request was cancelled.');
    expect(JSON.stringify(call.report())).not.toContain(KEY_A);
    expect(await peer.wait(Promise.resolve(42))).toBe(42);
    peer.dispatch();
    expect(() => peer.dispatch()).toThrow();
    expect(peer.report()).toMatchObject({ inference: 'outcome_unknown', inference_attempts: 1 });
    pending.resolve();
  });

  it('detaches from shared revalidation without billing the cancelled caller or interrupting a peer', async () => {
    const { repository, cipher, vault: initial } = vaultFixture();
    await initial.save('A', { apiKey: KEY_A });
    const started = deferred(), unblock = deferred();
    const validate = vi.fn(async () => { started.resolve(); await unblock.promise; });
    const vault = new CredentialVault({ repository, cipher, validate, validationIntervalMs: 0 });
    const fetch = vi.fn<typeof globalThis.fetch>(async () =>
      Response.json({ data: [], has_more: false, first_id: null, last_id: null }));
    const provider = new ClaudeProvider({ vault, fetch });
    const controller = new AbortController(), call = new Execution(controller.signal);
    const work = provider.message('A', prompt, call);
    const result = call.wait(work);
    await started.promise;
    const survivor = provider.listModels('A', new Execution(active()));
    controller.abort();
    await expect(result).rejects.toMatchObject(stopped);
    unblock.resolve();
    await expect(work).rejects.toMatchObject(stopped);
    expect(await survivor).toEqual([]);
    expect(validate).toHaveBeenCalledOnce();
    expect(fetch).toHaveBeenCalledOnce();
    expect(String(fetch.mock.calls[0]![0])).toContain('/v1/models');
    expect(call.report()).toMatchObject({ phase: 'credentials', inference_attempts: 0 });
    expect((await vault.status('A')).lastProviderError).toBeUndefined();
  });

  it.each(['model_lookup', 'token_count', 'inference'] as const)('interrupts %s and starts no later provider operation', async phase => {
    const { vault } = vaultFixture();
    await vault.save('A', { apiKey: KEY_A });
    const started = deferred(), aborted = deferred();
    const fetch = vi.fn<typeof globalThis.fetch>(async (_, init) => {
      init!.signal!.addEventListener('abort', () => aborted.resolve(), { once: true });
      started.resolve();
      await aborted.promise;
      throw new Error(KEY_A);
    });
    const provider = new ClaudeProvider({ vault, fetch });
    const controller = new AbortController(), call = new Execution(controller.signal);
    const job = phase === 'token_count' ? provider.estimate('A', { ...prompt, cache: '5m', system: 'text' }, call)
      : provider.message('A', phase === 'model_lookup' ? { model: prompt.model, messages: prompt.messages } : prompt, call);
    await started.promise;
    controller.abort();
    await expect(job).rejects.toMatchObject(stopped);
    await aborted.promise;
    expect(fetch).toHaveBeenCalledOnce();
    expect(call.report()).toMatchObject({ phase, inference_attempts: phase === 'inference' ? 1 : 0 });
    expect((await vault.status('A')).lastProviderError).toBeUndefined();
  });

  it.each([408, 409, 429, 500, 503, 504])('makes a single inference attempt on HTTP %d and reports ambiguous completion', async status => {
    const { vault } = vaultFixture();
    await vault.save('A', { apiKey: KEY_A });
    const fetch = vi.fn<typeof globalThis.fetch>(async () =>
      new Response(KEY_A, { status, headers: { 'retry-after-ms': '1', 'x-should-retry': 'true' } }));
    const call = new Execution(active());
    const result = await new ClaudeProvider({ vault, fetch }).message('A', prompt, call).catch(e => e);
    if ([408, 504].includes(status)) expect(result).toMatchObject({ code: 'CLAUDE_TIMEOUT' });
    expect(JSON.stringify(result)).not.toContain(KEY_A);
    expect(fetch).toHaveBeenCalledOnce();
    expect(call.report()).toMatchObject({ inference_attempts: 1, inference: 'outcome_unknown' });
    expect((await vault.status('A')).status).toBe('ready');
  });

  it('stops the actual SDK stream when the MCP client cancels the tool on its connected transport', async () => {
    const { vault } = vaultFixture();
    await vault.save('A', { apiKey: KEY_A });
    const ready = deferred(), aborted = deferred();
    const provider = new ClaudeProvider({ vault, fetch: async (_, init) => {
      init!.signal!.addEventListener('abort', () => aborted.resolve(), { once: true });
      ready.resolve();
      await aborted.promise;
      throw new Error('cancelled');
    } });
    const server = createClaudeServer({ ownerId: 'A', vault, provider, origin: 'https://example.test',
      grantStatus: async () => { throw new Error('unused'); } });
    const client = new Client({ name: 'fixture', version: '1' });
    const [a, b] = InMemoryTransport.createLinkedPair();
    try {
      await server.connect(b);
      await client.connect(a);
      const controller = new AbortController();
      const pending = client.callTool({ name: 'ask_claude', arguments: {
        model: prompt.model, messages: prompt.messages, max_output_tokens: prompt.maxTokens,
      } }, undefined, { signal: controller.signal });
      await ready.promise;
      controller.abort();
      await expect(pending).rejects.toBeDefined();
      await aborted.promise;
    } finally { await client.close(); await server.close(); }
  });
});

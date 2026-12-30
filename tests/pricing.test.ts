import { describe, expect, it } from 'vitest';
import { cacheMinimum, estimateCost, receipt } from '../src/claude/pricing.js';

const model = 'claude-haiku-4-5-20251001';
const usage = { inputTokens: 20, outputTokens: 10, cacheCreationInputTokens: 5000, cacheReadInputTokens: 0 };

describe('M5 direct API list-price estimates', () => {
  it.each([
    ['5m', 0.00632], ['1h', 0.01007],
  ] as const)('compares a %s write and read to uncached input using the full budget', (ttl, cold) => {
    const plan = estimateCost(model, 5020, 10, ttl, 5000);
    expect(plan.cache).toEqual({ requested: ttl, prefixTokens: 5000, minimumTokens: 4096, eligible: true });
    expect(plan.pricing).toMatchObject({
      basis: 'estimated_input_and_full_output_budget',
      uncached: { inputUsd: 0.00502, outputUsd: 0.00005, totalUsd: 0.00507 },
      cold: { inputUsd: 0.00002, totalUsd: cold },
      warm: { cacheReadUsd: 0.0005, totalUsd: 0.00057 },
    });
    const first = receipt(model, usage, ttl);
    const next = receipt(model, { ...usage, cacheCreationInputTokens: 0, cacheReadInputTokens: 5000 }, ttl);
    expect(first.cache).toEqual({ requested: ttl, result: 'write', totalInputTokens: 5020 });
    expect(next.cache).toEqual({ requested: ttl, result: 'read', totalInputTokens: 5020 });
    expect(first.cost).toMatchObject({ basis: 'reported_usage', totalUsd: cold });
    expect(next.cost).toMatchObject({ totalUsd: 0.00057 });
  });

  it('uses measured TTL buckets and inclusive output once for a partial hit', () => {
    const mixed = receipt(model, { ...usage, cacheReadInputTokens: 10_000,
      cacheCreation: { fiveMinutes: 3000, oneHour: 2000 } }, '1h');
    expect(mixed.cache).toMatchObject({ result: 'read_and_write', totalInputTokens: 15020 });
    expect(mixed.cost).toMatchObject({ cacheWriteUsd: 0.00775, cacheReadUsd: 0.001, totalUsd: 0.00882 });
  });

  it('identifies a miss even when caching was requested and charges only ordinary input', () => {
    const miss = receipt(model, { ...usage, cacheCreationInputTokens: 0 }, '5m');
    expect(miss.cache.result).toBe('none');
    expect(miss.cost).toMatchObject({ totalUsd: 0.00007 });
  });

  it('uses the exact cache threshold and never projects savings for short or disabled prefixes', () => {
    expect(estimateCost(model, 5200, 0, '5m', 4096).cache.eligible).toBe(true);
    for (const plan of [estimateCost(model, 5200, 0, '5m', 4095), estimateCost(model, 5200, 0, 'off', 0)]) {
      expect(plan.cache.eligible).toBe(false);
      expect(plan.pricing).toMatchObject({ cold: null, warm: null, uncached: { totalUsd: 0.0052 } });
    }
  });

  it.each(['claude-haiku-4-5-future', 'claude-test', '__proto__', 'constructor'])('does not infer rates from %s', id => {
    expect(cacheMinimum(id)).toBeNull();
    expect(estimateCost(id, 5200, 10, '5m', 5100)).toMatchObject({ pricing: null, cache: { eligible: null } });
    expect(receipt(id, usage, '5m').cost).toEqual({ status: 'unavailable', reason: 'unknown_rates' });
  });

  it.each([
    ['claude-sonnet-4-6', 1024, 0.30], ['claude-sonnet-5-6', 512, 0.10],
    ['claude-opus-4-7', 2048, 0.50], ['claude-opus-5-6', 512, 0.20],
    ['claude-fable-5-1', 512, 0.25], ['claude-fable-5-2', 512, 0.20],
  ] as const)('uses model-specific cache read rates for %s', (id, minimum, price) => {
    expect(cacheMinimum(id)).toBe(minimum);
    expect(estimateCost(id, 5000, 0, '5m', 5000).pricing?.usdPerMillion.read).toBe(price);
  });

  it('selects the Haiku 5.5 tier from all input tokens including cache reads and writes', () => {
    const id = 'claude-haiku-5-5';
    expect(estimateCost(id, 100_000, 1000, 'off', 0).pricing?.uncached.totalUsd).toBe(0.0105);
    expect(estimateCost(id, 100_001, 1000, 'off', 0).pricing?.uncached.totalUsd).toBe(0.0525005);
    expect(receipt(id, { ...usage, cacheReadInputTokens: 94980 }, '5m').cost).toMatchObject({ usdPerMillion: { read: 0.01, output: 0.50 } });
    expect(receipt(id, { ...usage, cacheReadInputTokens: 94981 }, '5m').cost).toMatchObject({ usdPerMillion: { read: 0.05, output: 2.50 } });
    expect(estimateCost(id, 512, 0, '5m', 512).pricing?.warm?.totalUsd).toBe(0.00000512);
  });

  it('does not produce a misleading total from invalid counts or unknown TTLs', () => {
    expect(receipt(model, usage, 'off').cost.status).toBe('unavailable');
    expect(receipt(model, { ...usage, outputTokens: -1 }, '5m').cost.status).toBe('unavailable');
    expect(receipt(model, { ...usage, cacheCreation: { fiveMinutes: 2000, oneHour: 0 } }, '5m').cost.status).toBe('unavailable');
  });
});

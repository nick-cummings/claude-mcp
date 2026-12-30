// Direct Claude API, standard global USD per million tokens. See docs/M5-CONTEXT.md.
// Use exact IDs. Unknown models remain usable without guessed prices or minimums.
export const ratesAsOf = '2026-12-30';
export type Cache = 'off' | '5m' | '1h';
type Rates = { input: number; output: number; write5m: number; write1h: number; read: number };

function rates(input: number, output: number, read: number): Rates {
  return { input, output, write5m: input * 1.25, write1h: input * 2, read };
}

const catalog = new Map<string, { minimum: number; rates: Rates }>();
function add(ids: string[], minimum: number, prices: Rates) {
  for (const id of ids) catalog.set('claude-' + id, { minimum, rates: prices });
}
add(['haiku-4-5', 'haiku-4-5-20251001'], 4096, rates(1, 5, 0.10));
add(['haiku-5-5'], 512, rates(0.10, 0.50, 0.01));
add(['sonnet-4-6'], 1024, rates(3, 15, 0.30));
add(['sonnet-5'], 1024, rates(2, 10, 0.20));
add(['sonnet-5-5', 'sonnet-5-6'], 512, rates(2, 10, 0.10));
add(['opus-4-5', 'opus-4-5-20251101', 'opus-4-6'], 4096, rates(5, 25, 0.50));
add(['opus-4-7'], 2048, rates(5, 25, 0.50));
add(['opus-4-8'], 1024, rates(5, 25, 0.50));
add(['opus-5'], 512, rates(5, 25, 0.50));
add(['opus-5-5', 'opus-5-6'], 512, rates(4, 20, 0.20));
add(['fable-5', 'mythos-5'], 512, rates(10, 50, 1));
add(['fable-5-1', 'mythos-5-1'], 512, rates(10, 50, 0.25));
add(['fable-5-2', 'mythos-5-2'], 512, rates(8, 40, 0.20));

export function cacheMinimum(model: string) { return catalog.get(model)?.minimum ?? null; }

function prices(model: string, totalInput: number) {
  if (model === 'claude-haiku-5-5' && totalInput > 100_000) return rates(0.50, 2.50, 0.05);
  return catalog.get(model)?.rates;
}

function amounts(rate: Rates, input: number, write5m: number, write1h: number, read: number, output: number) {
  const inputUsd = input * rate.input, writeUsd = write5m * rate.write5m + write1h * rate.write1h;
  const readUsd = read * rate.read, outputUsd = output * rate.output;
  const usd = (value: number) => Number((value / 1_000_000).toFixed(9));
  return {
    inputUsd: usd(inputUsd), cacheWriteUsd: usd(writeUsd), cacheReadUsd: usd(readUsd),
    outputUsd: usd(outputUsd), totalUsd: usd(inputUsd + writeUsd + readUsd + outputUsd),
  };
}

// Token counts include the prompt framing, so even a measured prefix is approximate.
export function estimateCost(model: string, inputTokens: number, maxOutputTokens: number, cache: Cache, prefixTokens: number) {
  const rate = prices(model, inputTokens);
  const minimum = cacheMinimum(model);
  const eligible = cache === 'off' ? false : minimum === null ? null : prefixTokens >= minimum;
  const tail = inputTokens - prefixTokens;
  return {
    inputTokens, maxOutputTokens, cache: { requested: cache, prefixTokens, minimumTokens: minimum, eligible },
    pricing: rate ? {
      basis: 'estimated_input_and_full_output_budget', ratesAsOf, usdPerMillion: rate,
      uncached: amounts(rate, inputTokens, 0, 0, 0, maxOutputTokens),
      cold: eligible ? amounts(rate, tail, cache === '5m' ? prefixTokens : 0, cache === '1h' ? prefixTokens : 0, 0, maxOutputTokens) : null,
      warm: eligible ? amounts(rate, tail, 0, 0, prefixTokens, maxOutputTokens) : null,
    } : null,
  };
}

export type Usage = {
  inputTokens: number;
  outputTokens: number;
  cacheCreationInputTokens: number;
  cacheReadInputTokens: number;
  cacheCreation?: { fiveMinutes: number; oneHour: number };
};

export function receipt(model: string, usage: Usage, requested: Cache) {
  const { inputTokens: input, outputTokens: output, cacheCreationInputTokens: write, cacheReadInputTokens: read } = usage;
  const totalInputTokens = input + write + read;
  const rate = prices(model, totalInputTokens);
  const five = usage.cacheCreation?.fiveMinutes ?? (requested === '5m' ? write : 0);
  const hour = usage.cacheCreation?.oneHour ?? (requested === '1h' ? write : 0);
  const valid = [input, output, read, write, five, hour].every(n => Number.isSafeInteger(n) && n >= 0) && five + hour === write;
  const result = read ? (write ? 'read_and_write' : 'read') : (write ? 'write' : 'none');
  return {
    cache: { requested, result, totalInputTokens },
    cost: rate && valid ? {
      status: 'estimated', basis: 'reported_usage', ratesAsOf, usdPerMillion: rate,
      ...amounts(rate, input, five, hour, read, output),
    } : { status: 'unavailable', reason: rate ? 'inconsistent_usage' : 'unknown_rates' },
  };
}

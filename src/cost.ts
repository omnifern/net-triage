// The API's usage block. input_tokens excludes cached tokens: cache writes and reads are reported (and billed)
// separately, and may be null when caching wasn't involved.
export type Usage = {
  input_tokens: number;
  output_tokens: number;
  cache_creation_input_tokens?: number | null;
  cache_read_input_tokens?: number | null;
  cache_creation?: {
    ephemeral_5m_input_tokens?: number | null;
    ephemeral_1h_input_tokens?: number | null;
  } | null;
};

type Price = { input: number; output: number; cacheRead?: number };

// $ per 1,000,000 tokens. cacheRead is the model's cache-hit price as a multiple of its input price, where it
// isn't CACHE_READ: the 5.x models bill a hit lower. long: a model priced by prompt length bills the whole call at
// these prices once the prompt (input, cache writes and cache reads together) is over `over` tokens.
export const MODEL_PRICING: Record<string, Price & { long?: Price & { over: number } }> = {
  "claude-haiku-5-5": { input: 0.1, output: 0.5, long: { over: 100_000, input: 0.5, output: 2.5 } },
  "claude-fable-5-2": { input: 8, output: 40, cacheRead: 0.025 },
  "claude-opus-5-6": { input: 4, output: 20, cacheRead: 0.05 },
  "claude-sonnet-5-6": { input: 2, output: 10, cacheRead: 0.05 },
  "claude-opus-5-5": { input: 4, output: 20, cacheRead: 0.05 },
  "claude-sonnet-5-5": { input: 2, output: 10, cacheRead: 0.05 },
  "claude-sonnet-4-6": { input: 3, output: 15 },
  "claude-opus-4-8": { input: 5, output: 25 },
  "claude-haiku-4-5": { input: 1, output: 5 },
};

// Prompt-cache prices as multiples of the model's input price.
export const CACHE_WRITE_5M = 1.25;
export const CACHE_WRITE_1H = 2;
export const CACHE_READ = 0.1;

export const callsCostUsd = (usages: Usage[], model: string): number =>
  usages.reduce((sum, usage) => sum + costUsd(usage, model), 0);

export function costUsd(usage: Usage, model: string): number {
  const base = MODEL_PRICING[model];
  if (!base) throw new Error(`unknown model for pricing: ${model}`);
  const written = usage.cache_creation_input_tokens ?? 0;
  const prompt = usage.input_tokens + written + (usage.cache_read_input_tokens ?? 0);
  const price = base.long && prompt > base.long.over ? base.long : base;
  // With the per-TTL breakdown, an hour-long write is priced as one; anything not broken down is a 5-minute write.
  const hour = Math.min(usage.cache_creation?.ephemeral_1h_input_tokens ?? 0, written);
  const inputCost =
    usage.input_tokens * price.input +
    (written - hour) * price.input * CACHE_WRITE_5M +
    hour * price.input * CACHE_WRITE_1H +
    (usage.cache_read_input_tokens ?? 0) * price.input * (price.cacheRead ?? CACHE_READ);
  return (inputCost + usage.output_tokens * price.output) / 1_000_000;
}

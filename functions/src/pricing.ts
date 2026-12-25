// List prices for every paid API the backend calls, used to estimate cost at call time.
//
// These are ESTIMATES from public list prices. Real invoices can differ (free tiers, volume
// discounts, ElevenLabs plan credits). Each usage event stores PRICE_VERSION so old rows can be
// re-priced later if a price changes. Update the table and bump PRICE_VERSION together.
//
// Sources, read 2026-12-03 (Anthropic 2026-12-25, Google and web search 2026-12-24):
//   Anthropic   https://platform.claude.com/docs/en/about-claude/pricing
//   OpenAI      https://developers.openai.com/api/docs/pricing
//   ElevenLabs  https://elevenlabs.io/pricing/api
//   Google      https://developers.google.com/maps/billing-and-pricing/pricing

export const PRICE_VERSION = "2026-12-25";

/** USD per 1M tokens. */
interface TokenPrice {
  input: number;
  cachedInput: number;
  output: number;
}
/** `long` is for requests that read more than 100,000 tokens, cached ones included. */
const TOKEN_PRICES: Record<string, TokenPrice & { long?: TokenPrice }> = {
  "claude-sonnet-5-6": { input: 2.0, cachedInput: 0.1, output: 10.0 },
  "claude-haiku-5-5": { input: 0.1, cachedInput: 0.01, output: 0.5, long: { input: 0.5, cachedInput: 0.05, output: 2.5 } },
  // Where Anthropic may retry a declined request (see `fallbacks` in claude.ts).
  "claude-sonnet-5-5": { input: 2.0, cachedInput: 0.1, output: 10.0 },
  "claude-sonnet-5": { input: 2.0, cachedInput: 0.2, output: 10.0 },
  // No longer called; kept so older rows can be re-priced.
  "gpt-4o": { input: 2.5, cachedInput: 1.25, output: 10.0 },
};

/** USD per 1M characters of TTS input. */
const CHARACTER_PRICES: Record<string, number> = {
  "tts-1-hd": 30.0,
  "tts-1": 15.0,
  "eleven_multilingual_v2": 80.0, // $0.08 per 1K characters
};

/**
 * USD per 1,000 requests, for Google at its first paid tier, and how many are free each month. Asking
 * for a rating or a review count moves a request from Pro to Enterprise.
 */
const REQUEST_PRICES: Record<string, { per1000: number; free: number }> = {
  "places-details-enterprise": { per1000: 20.0, free: 1_000 },
  "places-nearby-pro": { per1000: 32.0, free: 5_000 },
  "places-nearby-enterprise": { per1000: 35.0, free: 1_000 },
  "places-text-search-pro": { per1000: 32.0, free: 5_000 },
  "routes-essentials": { per1000: 5.0, free: 10_000 },
  "web-search": { per1000: 10.0, free: 0 }, // Claude's searches; their tokens are priced under the Claude model
};

const LONG_REQUEST = 100_000;
/** Saving input to Claude's cache costs this much more than reading it once. */
const CACHE_WRITE_EXTRA = 0.25;

export interface UsageAmounts {
  inputTokens?: number;
  /** The part of inputTokens read from the cache. */
  cachedInputTokens?: number;
  /** The part of inputTokens saved to the cache. Only used for the cost. */
  cacheWriteTokens?: number;
  outputTokens?: number;
  characters?: number;
  requests?: number;
}

/**
 * Estimated cost in USD for one call, rounded to 1e-6. Unknown models cost 0 (and are logged as such).
 * This is the list price, also for a request that is one of the free ones.
 */
export function estimateCostUsd(model: string, u: UsageAmounts): number {
  let cost = 0;
  const price = TOKEN_PRICES[model];
  if (price) {
    const tok = price.long && (u.inputTokens ?? 0) > LONG_REQUEST ? price.long : price;
    const cached = u.cachedInputTokens ?? 0;
    const uncached = Math.max(0, (u.inputTokens ?? 0) - cached);
    const extra = (u.cacheWriteTokens ?? 0) * CACHE_WRITE_EXTRA;
    cost += ((uncached + extra) * tok.input + cached * tok.cachedInput + (u.outputTokens ?? 0) * tok.output) / 1e6;
  }
  const perChar = CHARACTER_PRICES[model];
  if (perChar !== undefined) cost += ((u.characters ?? 0) * perChar) / 1e6;
  cost += ((u.requests ?? 0) * (REQUEST_PRICES[model]?.per1000 ?? 0)) / 1000;
  return Math.round(cost * 1e6) / 1e6;
}

/** How many requests at this price the provider gives away each month. */
export const freeRequests = (model: string): number => REQUEST_PRICES[model]?.free ?? 0;

export function isPriced(model: string): boolean {
  return model in TOKEN_PRICES || model in CHARACTER_PRICES || model in REQUEST_PRICES;
}

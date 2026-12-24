// Shared HTTP client for Wikimedia (Wikipedia and Commons).
//
// Wikimedia's User-Agent policy requires every client to identify itself with a descriptive
// User-Agent. Requests that send Node's default ("node") are throttled hard from cloud IP ranges
// and get a plain-text "You are making too many requests" page instead of JSON, which used to
// surface as a JSON parse error and silently empty photo lists.
// https://foundation.wikimedia.org/wiki/Policy:User-Agent_policy

import { tracedFetch, type Step } from "./tracing";

export const WIKIMEDIA_USER_AGENT =
  "WorldGuide/1.0 (https://github.com/colebui/world-tour-guide) node-fetch";

/** Longest we wait before the single retry after a 429, so a guide is never held up for long. */
const MAX_RETRY_WAIT_MS = 2000;
/** Wikimedia normally answers in 0.2 seconds and now and then takes over a second. */
const TIMEOUT_MS = 3000;

export class WikimediaError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
    this.name = "WikimediaError";
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function retryAfterMs(res: globalThis.Response): number {
  const s = Number(res.headers.get("retry-after"));
  return Number.isFinite(s) && s > 0 ? Math.min(s * 1000, MAX_RETRY_WAIT_MS) : 1000;
}

/**
 * GET a Wikimedia JSON endpoint. Sends the app's User-Agent, retries once on 429, and throws a
 * WikimediaError (with the status and the start of the body) instead of failing on a non-JSON
 * block page. An error inside a normal 200 answer ("search is currently too busy") throws too, so
 * it isn't mistaken for "nothing found". A 404 returns null: "no such page" is an ordinary miss.
 */
export async function wikimediaJson(url: string, step: Step): Promise<any | null> {
  const get = () => tracedFetch(url, {
    headers: { "User-Agent": WIKIMEDIA_USER_AGENT, Accept: "application/json" },
    signal: AbortSignal.timeout(TIMEOUT_MS),
  }, step);
  let res = await get();
  if (res.status === 429) {
    await res.body?.cancel();
    await sleep(retryAfterMs(res));
    res = await get();
  }
  if (res.status === 404) {
    await res.body?.cancel();
    return null;
  }
  const type = res.headers.get("content-type") ?? "";
  if (!res.ok || !type.includes("json")) {
    const body = (await res.text()).replace(/\s+/g, " ").slice(0, 120);
    throw new WikimediaError(res.status, `Wikimedia ${res.status} from ${new URL(url).host}: ${body}`);
  }
  const json: any = await res.json();
  if (json?.error) throw new WikimediaError(res.status, `Wikimedia error: ${String(json.error.code ?? "unknown")}`);
  return json;
}

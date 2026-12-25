// Asks Claude a question it has to look up on the web, and returns checked JSON plus the pages it
// really opened. Separate from ../claude.ts because web search needs two things guides don't: a turn
// can pause and must be sent back to finish, and each search is billed on top of the tokens.

import type Anthropic from "@anthropic-ai/sdk";
import { billed, claude, CLAUDE_MODEL } from "../claude";
import { estimateCostUsd } from "../pricing";
import { recordUsage, type Operation, type UsageContext } from "../usage";

type Message = Anthropic.Beta.BetaMessage;
type MessageParam = Anthropic.Beta.BetaMessageParam;

/** The usage_events `model` for the searches themselves; the tokens are logged under the Claude model. */
export const WEB_SEARCH = "web-search";
/** For searches that only collect. It costs a twentieth, so most of what it uses is the searches themselves. */
export const SMALL_MODEL = "claude-haiku-5-5";
const MAX_TOKENS = 32_000; // thinking and the code that sifts search results count too, not just the answer
const MAX_PAGE_TOKENS = 6_000;
const MAX_RESUMES = 5;
/** Lists of karaoke and quiz nights. Their terms, read 2026-12-25, don't let an app show what is on them. */
const BLOCKED_SITES = ["findkaraoke.net", "trivianearme.net"];

export interface SearchTask {
  /** CLAUDE_MODEL unless it says otherwise. */
  model?: string;
  system: string;
  prompt: string;
  /** JSON Schema of the answer. */
  schema: Record<string, unknown>;
  maxSearches: number;
  maxPages: number;
  /** Gives up after this many seconds, so the function that waits for it can still save the rest. */
  maxSeconds: number;
  timeZone: string;
  operation: Operation;
  usage: UsageContext;
}

export interface SearchAnswer {
  json: any;
  seen: SeenPages;
  costUsd: number;
}

/**
 * Every page that came up in a search or was opened, as pageKey(url), with the day the search engine
 * says it last changed. null when it doesn't say, or when Claude opened the page and read it itself.
 */
export type SeenPages = Map<string, string | null>;

/** Two spellings of the same page compare equal. Null for anything that isn't a public web page. */
export function pageKey(url: unknown): string | null {
  if (typeof url !== "string") return null;
  try {
    const u = new URL(url);
    if (u.protocol !== "https:" && u.protocol !== "http:") return null;
    if (!u.hostname.includes(".") || u.username || u.password) return null;
    return `${u.hostname.replace(/^www\./, "")}${u.pathname.replace(/\/+$/, "")}`.toLowerCase();
  } catch {
    return null;
  }
}

/** The request body. Pure; tested. */
export function buildSearchParams(task: SearchTask, messages: MessageParam[], container?: string) {
  const model = task.model ?? CLAUDE_MODEL;
  return {
    model,
    max_tokens: MAX_TOKENS,
    system: task.system,
    messages,
    tools: [
      {
        type: "web_search_20260318" as const, name: "web_search" as const, max_uses: task.maxSearches, blocked_domains: BLOCKED_SITES,
        user_location: { type: "approximate" as const, timezone: task.timeZone },
      },
      {
        type: "web_fetch_20260318" as const, name: "web_fetch" as const, max_uses: task.maxPages, blocked_domains: BLOCKED_SITES,
        max_content_tokens: MAX_PAGE_TOKENS,
      },
    ],
    output_config: { effort: "medium" as const, format: { type: "json_schema" as const, schema: task.schema } },
    // Claude reads everything so far again at every search. With this on, it reads it from the cache.
    cache_control: { type: "ephemeral" as const },
    // Only the main model has another one to take over when it declines. The small one turns the setting down.
    ...(model === CLAUDE_MODEL ? { betas: ["server-side-fallback-2026-07-01" as const], fallbacks: "default" as const } : {}),
    ...(container ? { container } : {}),
  };
}

/** "April 30, 2025" as "2025-04-30". null for "2 days ago" and anything else without a full date. */
function dayOf(age: string | null): string | null {
  const at = new Date(`${age} UTC`);
  return age && /\b\d{4}\b/.test(age) && !Number.isNaN(at.getTime()) ? at.toISOString().slice(0, 10) : null;
}

/** Adds the pages in one reply to `seen`. A failed search or fetch has an error object, not pages. Pure; tested. */
export function collectPages(content: Message["content"], seen: SeenPages): void {
  for (const block of content) {
    if (block.type === "web_search_tool_result" && Array.isArray(block.content)) {
      for (const result of block.content) {
        const key = pageKey(result.url);
        if (key && !seen.has(key)) seen.set(key, dayOf(result.page_age));
      }
    }
    if (block.type === "web_fetch_tool_result" && block.content.type === "web_fetch_result") {
      const key = pageKey(block.content.url);
      if (key) seen.set(key, null);
    }
  }
}

/** The JSON answer is the last text block. Throws when the turn didn't finish properly. Pure; tested. */
export function answerOf(message: Pick<Message, "content" | "stop_reason">): any {
  if (message.stop_reason !== "end_turn") throw new Error(`Claude stopped without an answer: ${message.stop_reason}`);
  const text = message.content.filter((b): b is Anthropic.Beta.BetaTextBlock => b.type === "text").pop()?.text;
  if (!text) throw new Error("Claude returned no answer");
  return JSON.parse(text);
}

export async function searchWithClaude(task: SearchTask): Promise<SearchAnswer> {
  const client = await claude();
  const signal = AbortSignal.timeout(task.maxSeconds * 1000);
  const messages: MessageParam[] = [{ role: "user", content: task.prompt }];
  const seen: SeenPages = new Map();
  let costUsd = 0;
  let container: string | undefined;

  /** Logs what a reply used, also when it broke off or can't be used. */
  const logCost = async (reply: Message) => {
    // The number of searches comes with the end of a reply. Until then, count their results.
    const searches = reply.usage.server_tool_use?.web_search_requests
      || reply.content.filter((b) => b.type === "web_search_tool_result" && Array.isArray(b.content)).length;
    const rows = [...billed(reply, task.model ?? CLAUDE_MODEL), ...(searches ? [{ model: WEB_SEARCH, requests: searches }] : [])];
    for (const row of rows) {
      costUsd += estimateCostUsd(row.model, row);
      await recordUsage(task.usage, { provider: "anthropic", operation: task.operation, ...row });
    }
  };

  for (let turn = 0; turn <= MAX_RESUMES; turn++) {
    let reply: Message | undefined; // as far as it has come
    const stream = client.beta.messages.stream(buildSearchParams(task, messages, container), { signal });
    stream.on("streamEvent", (_event, soFar) => { reply = soFar; });
    const message = await stream.finalMessage().finally(() => reply && logCost(reply))
      // A request that is turned down isn't billed, so the cost is known: what the turns before it used.
      .catch((err) => { throw typeof err?.status === "number" ? Object.assign(err, { costUsd }) : err; });

    collectPages(message.content, seen);
    if (message.stop_reason !== "pause_turn") return { json: answerOf(message), seen, costUsd };
    // A long search pauses. Sending the reply back unchanged lets Claude carry on where it stopped.
    messages.push({ role: "assistant", content: message.content });
    container = message.container?.id ?? container;
  }
  throw new Error(`Claude was still searching after ${MAX_RESUMES} resumes`);
}

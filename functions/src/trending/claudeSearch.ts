// Asks Claude a question it has to look up on the web, and returns checked JSON plus the pages it
// really saw. Separate from ../claude.ts because web search needs two things guides don't: a turn
// can pause and must be sent back to finish, and each search is billed on top of the tokens.

import type Anthropic from "@anthropic-ai/sdk";
import { billed, claude, CLAUDE_MODEL, type Effort } from "../claude";
import { estimateCostUsd } from "../pricing";
import { recordUsage, type Operation, type UsageContext } from "../usage";
import { pageKey, plain } from "./text";

type Message = Anthropic.Beta.BetaMessage;
type MessageParam = Anthropic.Beta.BetaMessageParam;

/** The usage_events `model` for the searches themselves; the tokens are logged under the Claude model. */
export const WEB_SEARCH = "web-search";
/** For searches that only collect. It costs a twentieth, or about a quarter once it has read more than 100,000 tokens. */
export const SMALL_MODEL = "claude-haiku-5-5";
const MAX_TOKENS = 32_000; // thinking and the code that sifts search results count too, not just the answer
const MAX_PAGE_TOKENS = 6_000;
/** How often a paused turn is sent back. Each time it may use its searches and pages over again. */
const MAX_RESUMES = 3;
/**
 * The small model hands its answer over with this tool. That it can answer in JSON after searching the web
 * isn't documented, and that both kinds of tools work side by side is.
 */
const REPORT = "report";
const REPORT_RULE = `When you are done, hand your answer over with the ${REPORT} tool, once and with everything you found.`;
/** Eventbrite has a site of its own in each of these countries. */
const EVENTBRITE = "com co.uk ie ca com.au co.nz sg de at fr es pt it nl".split(" ").map((end) => `eventbrite.${end}`);
/** What Claude doesn't get to see. Every search fails when an entry isn't a plain host name, or when the list is too long. */
const BLOCKED_SITES = [
  // Their terms, read on December 25 and 26, 2026, rule out what an app like this does with them.
  "crawlwith.us", "findkaraoke.net", "findkaraokenight.com", "hitthetown.app", "karaokecrowd.com", "meetup.com", "nerdytalktrivia.com",
  "oazis.app", "onlineopenmic.com", "outxout.com", "pariszigzag.fr", "prekindle.com", "privateaser.com", "reserverunbar.fr", "schlouk-map.com",
  "shotgun.live", "sortiraparis.com", "speedquizzing.com", "thingstodoinaustin.com", "travelgay.com", "trivianearme.net", "untappd.com",
  "where-to-dance-salsa.com", ...EVENTBRITE,
  // The city calendars of one company, all with the same terms.
  "do206.com", "do210.com", "do214.com", "do215.com", "do250.com", "do303.com", "do312.com", "do314.com", "do317.com", "do502.com", "do512.com",
  "do604.com", "do615.com", "do617.com", "do713.com", "do816.com", "dolosangeles.com", "donyc.com", "dopdx.com", "dosd.com", "dothebay.com",
  // Lists of such nights in every city. When Claude took six from four of them, none was fully right.
  "badslava.com", "besttriviabars.com", "karalocal.com", "karaokeacrossamerica.com", "karaokeandtrivia.com", "karaokeiq.com", "karaokelist.app",
  "karaokenear.me", "karaoketonight.com", "pubtriviamap.com", "pubtrivianight.com", "quizadvisor.com", "triviascout.com",
  // Sells its events to apps like this one.
  "venunite.com",
];

export interface SearchTask {
  /** CLAUDE_MODEL unless it says otherwise. */
  model?: string;
  /** "medium" unless it says otherwise. */
  effort?: Effort;
  /** With false it answers without thinking first. Only the small model can do that. */
  thinks?: boolean;
  system: string;
  prompt: string;
  /** JSON Schema of the answer. */
  schema: Record<string, unknown>;
  maxSearches: number;
  /** How many of the pages it found it may open. With 0 it has to make do with what a search shows of them. */
  maxPages: number;
  /**
   * Claude normally writes code that sifts the results, and reads what is left. With this it reads all of them,
   * which is quicker for one or two searches.
   */
  readsAll?: boolean;
  /** Gives up after this many seconds, so the function that waits for it can still save the rest. */
  maxSeconds: number;
  /** Ends it earlier, when nobody needs the answer anymore. */
  signal?: AbortSignal;
  /** For searches where it matters where the person is. */
  timeZone?: string;
  operation: Operation;
  usage: UsageContext;
}

export interface SearchAnswer {
  json: any;
  seen: SeenPages;
  trail: Trail;
  costUsd: number;
}

/** Where a search has been, so that a second one can go on from there. */
export interface Trail {
  /** What it searched for. */
  queries: string[];
  /** The pages it opened, or tried to. */
  opened: string[];
  /** The pages that came up and that it didn't try to open, the likeliest first. */
  unopened: { title: string; url: string }[];
}

/**
 * Every page that came up in a search or was opened, as pageKey(url), with the day the search engine
 * says it last changed. null when it doesn't say, or when Claude opened the page and read it itself.
 */
export type SeenPages = Map<string, string | null>;

const isMain = (task: Pick<SearchTask, "model">) => (task.model ?? CLAUDE_MODEL) === CLAUDE_MODEL;

/** The request body. Pure; tested. */
export function buildSearchParams(task: SearchTask, messages: MessageParam[], container?: string) {
  const report = {
    name: REPORT, description: "Hands over your answer. Call it once, when you are done searching.",
    input_schema: { ...task.schema, type: "object" as const }, strict: true,
  };
  return {
    model: task.model ?? CLAUDE_MODEL,
    max_tokens: MAX_TOKENS,
    system: isMain(task) ? task.system : `${task.system}\n\n${REPORT_RULE}`,
    messages,
    tools: [
      {
        type: "web_search_20260318" as const, name: "web_search" as const, max_uses: task.maxSearches, blocked_domains: BLOCKED_SITES,
        ...(task.timeZone ? { user_location: { type: "approximate" as const, timezone: task.timeZone } } : {}),
        ...(task.readsAll ? { allowed_callers: ["direct" as const] } : {}),
      },
      ...(task.maxPages ? [{
        type: "web_fetch_20260318" as const, name: "web_fetch" as const, max_uses: task.maxPages, blocked_domains: BLOCKED_SITES,
        max_content_tokens: MAX_PAGE_TOKENS,
        ...(task.readsAll ? { allowed_callers: ["direct" as const] } : {}),
      }] : []),
      ...(isMain(task) ? [] : [report]),
    ],
    output_config: {
      effort: task.effort ?? "medium",
      ...(isMain(task) ? { format: { type: "json_schema" as const, schema: task.schema } } : {}),
    },
    ...(task.thinks === false ? { thinking: { type: "disabled" as const } } : {}),
    // Claude reads everything so far again at every search. With this on, it reads it from the cache.
    cache_control: { type: "ephemeral" as const },
    // Only the main model has another one to take over when it declines. The small one turns the setting down.
    ...(isMain(task) ? { betas: ["server-side-fallback-2026-07-01" as const], fallbacks: "default" as const } : {}),
    ...(container ? { container } : {}),
  };
}

/** "April 30, 2025" as "2025-04-30". null for "2 days ago" and anything else without a full date. */
function dayOf(age: string | null): string | null {
  const at = new Date(`${age} UTC`);
  return age && /\b\d{4}\b/.test(age) && !Number.isNaN(at.getTime()) ? at.toISOString().slice(0, 10) : null;
}

/**
 * Adds the pages in one reply to `seen`, and says how many searches and fetches worked. A failed one has an
 * error object, not pages. Pure; tested.
 */
export function collectPages(content: Message["content"], seen: SeenPages): number {
  let worked = 0;
  for (const block of content) {
    if (block.type === "web_search_tool_result" && Array.isArray(block.content)) {
      worked++;
      for (const result of block.content) {
        const key = pageKey(result.url);
        if (key && !seen.has(key)) seen.set(key, dayOf(result.page_age));
      }
    }
    if (block.type === "web_fetch_tool_result" && block.content.type === "web_fetch_result") {
      worked++;
      const key = pageKey(block.content.url);
      if (key) seen.set(key, null);
    }
  }
  return worked;
}

/** What a second search gets to read about the first one's pages stays short. */
const MAX_UNOPENED = 40;
const REFUSALS: ReadonlySet<string> = new Set(["max_uses_exceeded", "too_many_requests", "unavailable"]);

/**
 * Where a search has been. Claude's code sifts the results, so it may never have seen most of these pages
 * itself. The likeliest are those that several searches brought up, and then what came first in each. Pure; tested.
 */
export function trailOf(content: Message["content"]): Trail {
  const queries = new Set<string>();
  const opened = new Map<string, string>();
  const open = (url: unknown) => { const key = pageKey(url); if (key && !opened.has(key)) opened.set(key, String(url)); };
  const came = new Map<string, { title: string; url: string; times: number; place: number }>();
  // What was turned down, such as a search too many, wasn't tried. A page that can't be read won't open next time either.
  const refused = new Set(content.flatMap((b) =>
    ((b.type === "web_search_tool_result" || b.type === "web_fetch_tool_result") && "error_code" in b.content && REFUSALS.has(b.content.error_code)
      ? [b.tool_use_id] : [])));
  for (const block of content) {
    if (block.type === "server_tool_use" && !refused.has(block.id)) {
      const { query, url } = (block.input ?? {}) as { query?: unknown; url?: unknown };
      if (block.name === "web_search" && typeof query === "string") queries.add(query);
      if (block.name === "web_fetch") open(url);
    }
    if (block.type === "web_fetch_tool_result" && block.content.type === "web_fetch_result") open(block.content.url);
    if (block.type === "web_search_tool_result" && Array.isArray(block.content)) {
      block.content.forEach(({ title, url }, i) => {
        const [key, before] = [pageKey(url), came.get(pageKey(url) ?? "")];
        if (key) came.set(key, { title: plain(title, 100), url, times: (before?.times ?? 0) + 1, place: Math.min(before?.place ?? i, i) });
      });
    }
  }
  const unopened = [...came].filter(([key]) => !opened.has(key)).map(([, page]) => page)
    .sort((a, b) => b.times - a.times || a.place - b.place).slice(0, MAX_UNOPENED);
  return { queries: [...queries], opened: [...opened.values()], unopened: unopened.map(({ title, url }) => ({ title, url })) };
}

/** Why the web couldn't be searched: what the last failed search says, or how the turn ended. */
function whyNot({ content, stop_reason }: Message): string | null {
  const errors = content.flatMap((b) => (b.type === "web_search_tool_result" && !Array.isArray(b.content) ? [b.content.error_code] : []));
  return errors.pop() ?? stop_reason;
}

/**
 * The answer is what the report tool was called with, or else the JSON in the last text block. The small
 * model now and then writes it there, as in "<report>{…}</report>". Throws when the turn didn't finish
 * properly. Pure; tested.
 */
export function answerOf(message: Pick<Message, "content" | "stop_reason">): any {
  const report = message.content.filter((b): b is Anthropic.Beta.BetaToolUseBlock => b.type === "tool_use" && b.name === REPORT).pop();
  if (message.stop_reason === "tool_use" && report) return report.input;
  if (message.stop_reason !== "end_turn") throw new Error(`Claude stopped without an answer: ${message.stop_reason}`);
  const text = message.content.filter((b): b is Anthropic.Beta.BetaTextBlock => b.type === "text").pop()?.text;
  if (!text) throw new Error("Claude returned no answer");
  return JSON.parse(text.slice(Math.max(0, text.indexOf("{")), text.lastIndexOf("}") + 1 || undefined));
}

export async function searchWithClaude(task: SearchTask): Promise<SearchAnswer> {
  const client = await claude();
  const signal = AbortSignal.any([AbortSignal.timeout(task.maxSeconds * 1000), ...(task.signal ? [task.signal] : [])]);
  const messages: MessageParam[] = [{ role: "user", content: task.prompt }];
  const seen: SeenPages = new Map();
  const content: Message["content"] = []; // of all replies
  let worked = 0;
  let costUsd = 0;
  let brokeOff = false;
  let container: string | undefined;

  /** Logs what a reply used, also when it broke off or can't be used. Nobody has to wait until that's saved (see usageSaved). */
  const logCost = (reply: Message) => {
    // The number of searches comes with the end of a reply. Until then, count their results.
    const searches = reply.usage.server_tool_use?.web_search_requests
      || reply.content.filter((b) => b.type === "web_search_tool_result" && Array.isArray(b.content)).length;
    const rows = [...billed(reply, task.model ?? CLAUDE_MODEL), ...(searches ? [{ model: WEB_SEARCH, requests: searches }] : [])];
    for (const row of rows) {
      costUsd += estimateCostUsd(row.model, row);
      recordUsage(task.usage, { provider: "anthropic", operation: task.operation, ...row });
    }
  };

  try {
    for (let turn = 0; turn <= MAX_RESUMES; turn++) {
      let reply: Message | undefined; // as far as it has come
      const stream = client.beta.messages.stream(buildSearchParams(task, messages, container), { signal });
      stream.on("streamEvent", (_event, soFar) => { reply = soFar; });
      const message = await stream.finalMessage().finally(() => { if (reply) logCost(reply); })
        // Not billed when it was turned down, and then it has a status.
        .catch((err) => { brokeOff = typeof err?.status !== "number"; throw err; });

      worked += collectPages(message.content, seen);
      content.push(...message.content);
      // Otherwise "found nothing" would stand for days, and it only means that nobody could look.
      if (!worked && message.stop_reason !== "pause_turn") throw new Error(`The web couldn't be searched: ${whyNot(message)}`);
      const forgot = !isMain(task) && message.stop_reason === "end_turn";
      if (message.stop_reason !== "pause_turn") {
        try {
          return { json: answerOf(message), seen, trail: trailOf(content), costUsd };
        } catch (err) {
          if (!forgot) throw err;
        }
      }
      // A long search pauses. Sending the reply back unchanged lets Claude carry on where it stopped.
      messages.push({ role: "assistant", content: message.content });
      if (forgot) messages.push({ role: "user", content: REPORT_RULE });
      container = message.container?.id ?? container;
    }
    throw new Error(`Claude was still searching after ${MAX_RESUMES} resumes`);
  } catch (err) {
    throw Object.assign(err as Error, { costUsd, brokeOff });
  }
}

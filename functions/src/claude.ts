// How the backend calls Claude. Guides (writeGuide.ts) and the trip planner (chat.ts) both go through
// runClaude(), which streams the reply, opens the GenAI span, logs the usage row and turns an unusable
// stop (a refusal, or a guide that was cut off) into an error. Questions that need a web search have
// their own loop (trending/claudeSearch.ts) and share the client.

import type Anthropic from "@anthropic-ai/sdk";
import { SpanKind } from "@opentelemetry/api";
import { isPriced, type UsageAmounts } from "./pricing";
import { ANTHROPIC_API_KEY } from "./secrets";
import { recordUsage, type Operation, type UsageContext } from "./usage";
import { A, markError, startSpan } from "./tracing";

/** The text model for guides and the trip planner. */
export const CLAUDE_MODEL = "claude-sonnet-5-6";

type Message = Anthropic.Beta.BetaMessage;

/** How hard Claude tries. More of it means more thinking, which is paid for and holds up the first word. */
export type Effort = "low" | "medium" | "high";

export interface ClaudeCall {
  model: string;
  system: string | string[];
  messages: Anthropic.Beta.BetaMessageParam[];
  /** Thinking can't be turned off on this model, but "low" skips it on most simple requests. */
  effort: Effort;
  /**
   * The effort for the reply to the last message, when it isn't `effort`. What the API has kept from an earlier
   * request only counts for one with the same `effort`, so that has to stay the same.
   */
  replyEffort?: Effort;
  /** Covers the model's thinking as well as the visible reply. */
  maxTokens: number;
  /** True when half a reply is useless, so running into `maxTokens` is an error. */
  mustFinish?: boolean;
  operation: Operation;
  usage: UsageContext;
  spanAttributes?: Record<string, string>;
}

/** Called for each piece of visible text; `soFar` is the whole text up to now. */
export type OnText = (delta: string, soFar: string) => void;

// The SDK takes a while to load and most requests never need it, so it waits for the first call.
let sdk: Promise<Anthropic> | null = null;

/** Loads the SDK and makes the client. Call it early to have it ready by the time it's needed. */
export function claude(): Promise<Anthropic> {
  // openTelemetry: false because runClaude opens its own span; the SDK's would duplicate it.
  return (sdk ??= import("@anthropic-ai/sdk").then(
    ({ default: Client }) => new Client({ apiKey: ANTHROPIC_API_KEY.value(), openTelemetry: false })
  ));
}

/** The request body. Pure; tested. */
export function buildClaudeParams(call: ClaudeCall) {
  const system = Array.isArray(call.system) ? call.system : [call.system];
  const params = {
    model: call.model,
    max_tokens: call.maxTokens,
    system: system.map((text) => ({ type: "text" as const, text })),
    messages: call.messages,
    output_config: { effort: call.effort },
    // If a safety check wrongly declines a request, another Claude model takes over. When that
    // happens partway, the reply goes on in a second text block, where the first one stopped.
    betas: ["server-side-fallback-2026-07-01" as const],
    fallbacks: "default" as const,
  };
  if (!call.replyEffort) return params;
  return {
    ...params,
    messages: [...call.messages, { role: "system" as const, content: [], output_config: { effort: call.replyEffort } }],
    betas: [...params.betas, "mid-conversation-output-config-2026-07-01" as const],
    fallbacks: [{ model: "claude-sonnet-5-5" }], // older ones don't know such a message
  };
}

type Counted = Pick<Message["usage"],
  "input_tokens" | "output_tokens" | "cache_read_input_tokens" | "cache_creation_input_tokens">;
type Tokens = Required<Pick<UsageAmounts, "inputTokens" | "cachedInputTokens" | "cacheWriteTokens" | "outputTokens">>;

/**
 * Claude reports cached input separately from `input_tokens`. usage_events counts cached input
 * INSIDE inputTokens, so add the parts up. Pure; tested.
 */
export function claudeUsage(u: Counted): Tokens {
  const [cached, saved] = [u.cache_read_input_tokens ?? 0, u.cache_creation_input_tokens ?? 0];
  return {
    inputTokens: u.input_tokens + cached + saved,
    cachedInputTokens: cached,
    cacheWriteTokens: saved,
    outputTokens: u.output_tokens,
  };
}

/** About how many tokens some content is, at four characters each. */
const estimated = (content: Message["content"]) => Math.ceil(content.reduce((n, block) => n + JSON.stringify(block).length, 0) / 4);
/** Pages and search results, which Claude read and didn't write. */
const isRead = (block: Message["content"][number]) => block.type.endsWith("_tool_result");

/**
 * What a reply is billed for, one row per model. When one model declines and another answers, both
 * are billed, and only `iterations` has the first. The API sends what a reply used when it's complete,
 * so for one that broke off this is an estimate from what had arrived. Pure; tested.
 */
export function billed(reply: Pick<Message, "model" | "usage" | "content" | "stop_reason">, asked: string) {
  const attempts = reply.usage.iterations?.filter((i) => i.type === "message" || i.type === "fallback_message") ?? [];
  let used: (Counted & { model: string | null })[] = attempts.length ? attempts : [{ ...reply.usage, model: reply.model }];
  if (!reply.stop_reason) {
    used = [{
      ...reply.usage,
      model: reply.model,
      input_tokens: reply.usage.input_tokens + estimated(reply.content.filter(isRead)),
      output_tokens: estimated(reply.content.filter((block) => !isRead(block))),
    }];
  }
  const rows = new Map<string, Tokens>();
  for (const attempt of used) {
    const model = attempt.model && isPriced(attempt.model) ? attempt.model : asked;
    const tokens = claudeUsage(attempt);
    const before = rows.get(model);
    if (before) for (const key of Object.keys(tokens) as (keyof Tokens)[]) tokens[key] += before[key];
    rows.set(model, tokens);
  }
  return [...rows].map(([model, tokens]) => ({ model, ...tokens }));
}

/**
 * Why a finished message can't be used, or null if it can. A refusal arrives as a normal response,
 * so it has to be checked for. A travel plan cut off at the limit is still worth showing; a guide,
 * which is saved for everyone, isn't. Pure; tested.
 */
export function stopProblem(stopReason: Message["stop_reason"], mustFinish: boolean): string | null {
  if (stopReason === "end_turn") return null;
  if (stopReason === "max_tokens" && !mustFinish) return null;
  return stopReason ?? "no_stop_reason";
}

/** Claude stopped, and what it had written by then is no use. `reason` is the API's word for why. */
export class NoUsableReply extends Error {
  constructor(readonly reason: string) {
    super(`Claude stopped without a usable reply: ${reason}`);
  }
}

/** Streams one reply from Claude. Resolves to the final text and the model that wrote it. */
export async function runClaude(call: ClaudeCall, onText?: OnText): Promise<{ text: string; model: string }> {
  const span = startSpan(`chat ${call.model}`, "llm", {
    kind: SpanKind.CLIENT,
    attributes: {
      [A.GEN_AI_OPERATION]: "chat",
      [A.GEN_AI_PROVIDER]: "anthropic",
      [A.GEN_AI_REQUEST_MODEL]: call.model,
      [A.GEN_AI_STREAM]: true,
      [A.GEN_AI_OUTPUT_TYPE]: "text",
      [A.SERVER_ADDRESS]: "api.anthropic.com",
      ...call.spanAttributes,
    },
  });
  const started = Date.now();
  let reply: Message | undefined; // as far as it has come
  try {
    const stream = (await claude()).beta.messages.stream(buildClaudeParams(call));
    stream.on("streamEvent", (_event, soFar) => { reply = soFar; });

    let text = "";
    let first = true;
    for await (const event of stream) {
      if (event.type !== "content_block_delta" || event.delta.type !== "text_delta") continue;
      if (first) {
        first = false;
        span.setAttribute(A.GEN_AI_TIME_TO_FIRST_CHUNK, (Date.now() - started) / 1000);
        span.addEvent("gen_ai.first_chunk");
      }
      text += event.delta.text;
      onText?.(event.delta.text, text);
    }

    const message = await stream.finalMessage();
    const tokens = claudeUsage(message.usage);
    span.setAttribute(A.GEN_AI_RESPONSE_MODEL, message.model);
    span.setAttribute(A.GEN_AI_RESPONSE_ID, message.id);
    if (message.stop_reason) span.setAttribute(A.GEN_AI_FINISH_REASONS, [message.stop_reason]);
    span.setAttribute(A.GEN_AI_INPUT_TOKENS, tokens.inputTokens);
    span.setAttribute(A.GEN_AI_CACHED_INPUT_TOKENS, tokens.cachedInputTokens);
    span.setAttribute(A.GEN_AI_OUTPUT_TOKENS, tokens.outputTokens);
    const thought = message.usage.output_tokens_details?.thinking_tokens;
    if (thought !== undefined) span.setAttribute(A.GEN_AI_THINKING_TOKENS, thought);

    const problem = stopProblem(message.stop_reason, Boolean(call.mustFinish));
    if (problem) throw new NoUsableReply(problem);
    return { text, model: isPriced(message.model) ? message.model : call.model };
  } catch (err) {
    const status = (err as { status?: unknown }).status; // the SDK puts the HTTP status on its errors
    markError(span, err, typeof status === "number" ? String(status) : undefined);
    throw err;
  } finally {
    // A reply that broke off, or that we can't use, is billed too.
    for (const used of reply ? billed(reply, call.model) : []) {
      recordUsage(call.usage, { provider: "anthropic", operation: call.operation, ...used });
    }
    span.end();
  }
}

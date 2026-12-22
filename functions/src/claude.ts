// The one place the backend calls Claude. Guides (index.ts) and the trip planner (chat.ts) both go
// through runClaude(), which streams the reply, opens the GenAI span, logs the usage row and turns
// an unusable stop (refusal, cut-off or non-conforming JSON) into an error.
//
// The key is a Cloud Functions SECRET. Set it once with:
//   firebase functions:secrets:set ANTHROPIC_API_KEY

import Anthropic from "@anthropic-ai/sdk";
import { defineSecret } from "firebase-functions/params";
import { SpanKind } from "@opentelemetry/api";
import { isPriced, type UsageAmounts } from "./pricing";
import { recordUsage, type Operation, type UsageContext } from "./usage";
import { A, markError, startSpan } from "./tracing";

export const ANTHROPIC_API_KEY = defineSecret("ANTHROPIC_API_KEY");

/** The text model for guides and the trip planner. */
export const CLAUDE_MODEL = "claude-sonnet-5-6";

type Message = Anthropic.Beta.BetaMessage;

export interface ClaudeCall {
  model: string;
  system: string | string[];
  messages: Anthropic.Beta.BetaMessageParam[];
  /** Covers the model's thinking as well as the visible reply. */
  maxTokens: number;
  /** When set, the reply is JSON matching this schema. */
  schema?: Record<string, unknown>;
  operation: Operation;
  usage: UsageContext;
  spanAttributes?: Record<string, string>;
}

/** Called for each piece of visible text; `soFar` is the current text block up to now. */
export type OnText = (delta: string, soFar: string) => void;

/** The request body. Pure; tested. */
export function buildClaudeParams(call: ClaudeCall) {
  const system = Array.isArray(call.system) ? call.system : [call.system];
  return {
    model: call.model,
    max_tokens: call.maxTokens,
    system: system.map((text) => ({ type: "text" as const, text })),
    messages: call.messages,
    // Thinking can't be turned off on this model. "low" skips it on most simple requests, which
    // keeps the wait for the first words short.
    output_config: {
      effort: "low" as const,
      ...(call.schema ? { format: { type: "json_schema" as const, schema: call.schema } } : {}),
    },
    // If a safety check wrongly declines a request, Anthropic retries it on another Claude model.
    betas: ["server-side-fallback-2026-07-01" as const],
    fallbacks: "default" as const,
  };
}

/**
 * Claude reports cached input separately from `input_tokens`. usage_events counts cached input
 * INSIDE inputTokens, so add the parts up. Pure; tested.
 */
export function claudeUsage(u: Pick<Message["usage"],
  "input_tokens" | "output_tokens" | "cache_read_input_tokens" | "cache_creation_input_tokens">,
): Required<Pick<UsageAmounts, "inputTokens" | "cachedInputTokens" | "outputTokens">> {
  const cached = u.cache_read_input_tokens ?? 0;
  return {
    inputTokens: u.input_tokens + cached + (u.cache_creation_input_tokens ?? 0),
    cachedInputTokens: cached,
    outputTokens: u.output_tokens,
  };
}

/**
 * Why a finished message can't be used, or null if it can. A refusal arrives as a normal response,
 * so it has to be checked for. Plain text cut off at the limit is still worth showing; JSON isn't.
 * Pure; tested.
 */
export function stopProblem(stopReason: Message["stop_reason"], wantsJson: boolean): string | null {
  if (stopReason === "end_turn") return null;
  if (stopReason === "max_tokens" && !wantsJson) return null;
  return stopReason ?? "no_stop_reason";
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
      [A.GEN_AI_OUTPUT_TYPE]: call.schema ? "json" : "text",
      [A.SERVER_ADDRESS]: "api.anthropic.com",
      ...call.spanAttributes,
    },
  });
  const started = Date.now();
  try {
    // openTelemetry: false because the span above is ours; the SDK's own would duplicate it.
    const client = new Anthropic({ apiKey: ANTHROPIC_API_KEY.value(), openTelemetry: false });
    const stream = client.beta.messages.stream(buildClaudeParams(call));

    let text = "";
    let first = true;
    for await (const event of stream) {
      // The answer is the last text block, so start over when a new one opens.
      if (event.type === "content_block_start" && event.content_block.type === "text") text = "";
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

    // Log usage before judging the reply: a reply we can't use was still billed. A fallback bills
    // at the rate of the model that answered.
    const model = isPriced(message.model) ? message.model : call.model;
    await recordUsage(call.usage, { provider: "anthropic", model, operation: call.operation, ...tokens });

    const problem = stopProblem(message.stop_reason, Boolean(call.schema));
    if (problem) throw new Error(`Claude stopped without a usable reply: ${problem}`);
    return { text, model };
  } catch (err) {
    markError(span, err, err instanceof Anthropic.APIError && err.status ? String(err.status) : undefined);
    throw err;
  } finally {
    span.end();
  }
}

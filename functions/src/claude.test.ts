// Tests for the Claude call: request shape, token accounting, and how a stream becomes a reply.
// The HTTP layer is a local fake of the Messages API; no key or network is needed.
// Run: npm test

import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import * as firestore from "firebase-admin/firestore";
import { billed, buildClaudeParams, claudeUsage, runClaude, stopProblem, type ClaudeCall } from "./claude";
import { configureTracing, flushTraces, inSpan, type TraceDoc } from "./tracing";
import { searchWithClaude } from "./trending/claudeSearch";
import { newUsageContext, usageSaved } from "./usage";

const call = (over: Partial<ClaudeCall> = {}): ClaudeCall => ({
  model: "claude-sonnet-5-6",
  system: "rules",
  messages: [{ role: "user", content: "hi" }],
  effort: "low",
  maxTokens: 4000,
  operation: "place_content",
  usage: undefined as any, // recordUsage skips logging without a context
  ...over,
});

let server: Server;
let status = 200;
let events: object[] = [];
/** Breaks the connection off after the events, like a server that dies. */
let breaksOff = false;
let sent: any;
const oldBase = process.env.ANTHROPIC_BASE_URL;

before(async () => {
  server = createServer((req, res) => {
    let body = "";
    req.on("data", (d) => (body += d));
    req.on("end", () => {
      sent = { headers: req.headers, body: JSON.parse(body) };
      if (status !== 200) {
        res.writeHead(status, { "content-type": "application/json" });
        res.end(JSON.stringify({ type: "error", error: { type: "invalid_request_error", message: "nope" } }));
        return;
      }
      res.writeHead(200, { "content-type": "text/event-stream" });
      for (const e of events) res.write(`event: ${(e as any).type}\ndata: ${JSON.stringify(e)}\n\n`);
      if (breaksOff) setTimeout(() => res.destroy(), 20);
      else res.end();
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  process.env.ANTHROPIC_BASE_URL = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  process.env.ANTHROPIC_API_KEY = "test-key";
});
after(() => {
  server.close();
  if (oldBase === undefined) delete process.env.ANTHROPIC_BASE_URL;
  else process.env.ANTHROPIC_BASE_URL = oldBase;
});
beforeEach(() => { status = 200; breaksOff = false; });

/** What was written down as used, by the calls that have a usage context. */
let logged: any[] = [];
(firestore as any).getFirestore = () => ({
  collection: (name: string) => ({
    doc: () => ({
      set: async (row: any) => {
        if (name === "usage_events") logged.push(row);
        return { writeTime: firestore.Timestamp.now() };
      },
    }),
  }),
});
async function loggedBy(work: (usage: ReturnType<typeof newUsageContext>) => Promise<unknown>) {
  logged = [];
  const usage = newUsageContext("someone");
  const failed = await work(usage).then(() => null, (err: Error) => err);
  await usageSaved(usage);
  return { failed, rows: logged };
}

/** A stream with a thinking block, then the given text pieces. */
function reply(pieces: string[], stop_reason = "end_turn") {
  return [
    { type: "message_start", message: { id: "msg_1", type: "message", role: "assistant", model: "claude-sonnet-5-6", content: [], stop_reason: null, usage: { input_tokens: 10, output_tokens: 0 } } },
    { type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: "", signature: "" } },
    { type: "content_block_delta", index: 0, delta: { type: "signature_delta", signature: "sig" } },
    { type: "content_block_stop", index: 0 },
    { type: "content_block_start", index: 1, content_block: { type: "text", text: "" } },
    ...pieces.map((text) => ({ type: "content_block_delta", index: 1, delta: { type: "text_delta", text } })),
    { type: "content_block_stop", index: 1 },
    { type: "message_delta", delta: { stop_reason, stop_sequence: null }, usage: { output_tokens: 20 } },
    { type: "message_stop" },
  ];
}

test("text streams through and thinking stays out of the reply", async () => {
  events = reply(["Hello ", "Rome"]);
  const seen: unknown[][] = [];
  const out = await runClaude(call(), (...args) => seen.push(args));
  assert.deepEqual(out, { text: "Hello Rome", model: "claude-sonnet-5-6" });
  assert.deepEqual(seen, [["Hello ", "Hello "], ["Rome", "Hello Rome"]]);
  assert.equal(sent.headers.authorization, "Bearer test-key");
  assert.equal(sent.body.stream, true);
});

test("the trace says how much of a reply was thinking, which holds up the first word", async () => {
  const traces: TraceDoc[] = [];
  configureTracing({ register: false, sink: async (trace) => void traces.push(trace) });
  const used = { output_tokens: 20, output_tokens_details: { thinking_tokens: 12 } };
  events = reply(["Rome"]).map((e: any) => (e.type === "message_delta" ? { ...e, usage: used } : e));
  await inSpan("POST /test", "request", () => runClaude(call()));
  events = reply(["Rome"]); // an answer that doesn't say
  await inSpan("POST /test", "request", () => runClaude(call()));
  await flushTraces();
  const thought = traces.map(({ spans }) => spans.find((s) => s.step === "llm")!.attributes["gen_ai.usage.reasoning.output_tokens"]);
  assert.deepEqual(thought, [12, undefined]);
});

test("when another model takes over partway, its text follows what was there", async () => {
  const [start, ...rest] = reply([" in ", "Rome"]);
  const models = { from: { model: "claude-sonnet-5-6" }, to: { model: "claude-sonnet-5-5" } };
  events = [
    start,
    { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
    { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Hello" } },
    { type: "content_block_stop", index: 0 },
    { type: "content_block_start", index: 1, content_block: { type: "fallback", ...models, trigger: { type: "refusal", category: null } } },
    { type: "content_block_stop", index: 1 },
    ...rest.map((e: any) => ("index" in e ? { ...e, index: e.index + 2 } : e)),
  ];
  const seen: unknown[][] = [];
  const out = await runClaude(call(), (...args) => seen.push(args));
  assert.equal(out.text, "Hello in Rome");
  assert.deepEqual(seen.map(([, soFar]) => soFar), ["Hello", "Hello in ", "Hello in Rome"]);
});

test("the request sends nothing Sonnet 5.6 rejects", () => {
  const p = buildClaudeParams(call({ system: ["rules", "context"] })) as any;
  for (const key of ["temperature", "top_p", "top_k", "thinking"]) assert.equal(key in p, false);
  assert.deepEqual(p.output_config, { effort: "low" });
  assert.deepEqual(p.system.map((b: any) => b.text), ["rules", "context"]);
});

test("one reply can get more effort without a change to what the API has kept", () => {
  const before = buildClaudeParams(call()) as any;
  const after = buildClaudeParams(call({ replyEffort: "high" })) as any;
  assert.deepEqual(after.output_config, before.output_config);
  assert.deepEqual(after.messages, [...before.messages, { role: "system", content: [], output_config: { effort: "high" } }]);
  assert.deepEqual(after.betas, [...before.betas, "mid-conversation-output-config-2026-07-01"]);
  assert.deepEqual(after.fallbacks, [{ model: "claude-sonnet-5-5" }]);
});

test("a refusal, or a guide that was cut off, is an error; a cut-off chat reply is not", async () => {
  events = reply(["partial"], "refusal");
  await assert.rejects(runClaude(call()), /refusal/);
  events = reply(["[tone] play"], "max_tokens");
  await assert.rejects(runClaude(call({ mustFinish: true })), /max_tokens/);
  events = reply(["A long plan"], "max_tokens");
  assert.equal((await runClaude(call())).text, "A long plan");
  assert.equal(stopProblem("pause_turn", false), "pause_turn");
});

test("an API error rejects", async () => {
  status = 400;
  await assert.rejects(runClaude(call()), (e: any) => e.status === 400);
});

test("cached input counts inside inputTokens, as usage_events expects", () => {
  assert.deepEqual(
    claudeUsage({ input_tokens: 100, cache_read_input_tokens: 800, cache_creation_input_tokens: 50, output_tokens: 30 }),
    { inputTokens: 950, cachedInputTokens: 800, cacheWriteTokens: 50, outputTokens: 30 },
  );
});

test("everything a reply is billed for is counted, not just the model that answered", () => {
  const usage = (input_tokens: number, output_tokens: number, more = {}): any => ({ input_tokens, output_tokens, ...more });
  const message = (more: object): any => ({ model: "claude-sonnet-5-6", stop_reason: "end_turn", content: [], usage: usage(700, 500), ...more });
  const row = (model: string, inputTokens: number, outputTokens: number) => ({ model, inputTokens, cachedInputTokens: 0, cacheWriteTokens: 0, outputTokens });

  assert.deepEqual(billed(message({}), "claude-sonnet-5-6"), [row("claude-sonnet-5-6", 700, 500)]);
  // One model wrote a little and declined, then another answered.
  const attempts = [usage(700, 90, { type: "message", model: "claude-sonnet-5-6" }), usage(700, 500, { type: "fallback_message", model: "claude-sonnet-5-5" })];
  assert.deepEqual(billed(message({ model: "claude-sonnet-5-5", usage: usage(700, 500, { iterations: attempts }) }), "claude-sonnet-5-6"),
    [row("claude-sonnet-5-6", 700, 90), row("claude-sonnet-5-5", 700, 500)]);
  // Searching the web takes the same model several rounds. A model without a price counts as the one asked for.
  const rounds = [usage(100, 10, { type: "message", model: null }), usage(300, 20, { type: "message", model: "claude-new" })];
  assert.deepEqual(billed(message({ usage: usage(400, 30, { iterations: rounds }) }), "claude-sonnet-5-6"), [row("claude-sonnet-5-6", 400, 30)]);
  // It broke off, so there is no count of what was written: 400 characters are about 100 tokens. The
  // page it had opened is something it read.
  const page = { type: "web_fetch_tool_result", tool_use_id: "1", content: { type: "web_fetch_result", content: "b".repeat(4_000) } };
  const [cut] = billed(message({ stop_reason: null, usage: usage(700, 1), content: [page, { type: "text", text: "a".repeat(400) }] }), "claude-sonnet-5-6");
  assert.ok(cut.inputTokens > 1_700 && cut.inputTokens < 1_740, JSON.stringify(cut));
  assert.ok(cut.outputTokens > 100 && cut.outputTokens < 120, JSON.stringify(cut));
});

test("a reply that never ends is written down with what had arrived, and one of two models with both", async () => {
  const chat = (usage: ReturnType<typeof newUsageContext>) => runClaude(call({ usage }));
  const whole = reply(["a".repeat(400)]) as any[];
  for (breaksOff of [true, false]) { // the connection is lost, or it's closed as if all was well
    events = whole.slice(0, 6);
    const { failed, rows } = await loggedBy(chat);
    assert.ok(failed);
    assert.deepEqual(rows.map((r) => [r.model, r.inputTokens, Math.round(r.outputTokens / 100)]), [["claude-sonnet-5-6", 10, 1]]);
  }

  const attempt = (type: string, model: string, output_tokens: number) => ({ type, model, input_tokens: 10, output_tokens });
  const iterations = [attempt("message", "claude-sonnet-5-6", 5), attempt("fallback_message", "claude-sonnet-5-5", 20)];
  events = whole.map((e) => (e.type === "message_delta" ? { ...e, usage: { output_tokens: 20, iterations } } : e));
  const { failed, rows } = await loggedBy(chat);
  assert.equal(failed, null);
  assert.deepEqual(rows.map((r) => [r.model, r.outputTokens]), [["claude-sonnet-5-6", 5], ["claude-sonnet-5-5", 20]]);
});

/** A web search in a reply: the pages it found, or why it failed. */
const searched = (index: number, content: object[] | string) => {
  const result = typeof content === "string" ? { type: "web_search_tool_result_error", error_code: content } : content;
  const content_block = { type: "web_search_tool_result", tool_use_id: String(index), content: result };
  return [{ type: "content_block_start", index, content_block }, { type: "content_block_stop", index }];
};
const search = (usage: ReturnType<typeof newUsageContext>) => searchWithClaude({
  system: "s", prompt: "p", schema: {}, maxSearches: 2, maxPages: 2, maxSeconds: 10, timeZone: "Europe/Lisbon", operation: "event_discovery", usage,
});

test("a web search that is cut off counts its pages as read, and its searches", async () => {
  const [start] = reply([]);
  const found = { type: "web_search_result", url: "https://a.example/x", title: "", encrypted_content: "c".repeat(4_000), page_age: null };
  events = [start, ...searched(0, [found]), ...searched(1, "unavailable")];
  const { failed, rows } = await loggedBy(search);
  assert.ok(failed);
  const [tokens, searches] = rows;
  assert.ok(tokens.inputTokens > 1_000 && tokens.inputTokens < 1_100 && tokens.outputTokens === 0, JSON.stringify(tokens));
  assert.deepEqual([searches.model, searches.requests, rows.length], ["web-search", 1, 2]); // the failed search is free
});

test("\"nothing found\" counts only when Claude could search the web", async () => {
  const answered = reply(['{"events":[]}']);
  const answer = async (...searches: (object[] | string)[]) => {
    events = [...answered.slice(0, -2), ...searches.flatMap((s, i) => searched(i + 2, s)), ...answered.slice(-2)];
    const { failed, rows }: any = await loggedBy(search);
    assert.ok(rows.length > 0); // it's paid for either way
    return failed && [failed.message, failed.costUsd > 0, failed.brokeOff];
  };
  assert.equal(await answer([]), null);
  assert.equal(await answer("unavailable", []), null);
  assert.deepEqual(await answer("unavailable", "too_many_requests"), ["The web couldn't be searched: too_many_requests", true, false]);
  assert.deepEqual(await answer(), ["The web couldn't be searched: end_turn", true, false]);
});

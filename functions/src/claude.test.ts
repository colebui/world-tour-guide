// Tests for the Claude call: request shape, token accounting, and how a stream becomes a reply.
// The HTTP layer is a local fake of the Messages API; no key or network is needed.
// Run: npm test

import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { buildClaudeParams, claudeUsage, runClaude, stopProblem, type ClaudeCall } from "./claude";

const call = (over: Partial<ClaudeCall> = {}): ClaudeCall => ({
  model: "claude-sonnet-5-6",
  system: "rules",
  messages: [{ role: "user", content: "hi" }],
  maxTokens: 4000,
  operation: "place_content",
  usage: undefined as any, // recordUsage skips logging without a context
  ...over,
});

let server: Server;
let status = 200;
let events: object[] = [];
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
      res.end();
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
beforeEach(() => { status = 200; });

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
    { inputTokens: 950, cachedInputTokens: 800, outputTokens: 30 },
  );
});

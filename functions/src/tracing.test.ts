// Tests for the tracing pipeline: span nesting, the stored trace shape, error vs. rejection
// handling, attribute hygiene, and how long a response waits for its trace.
// Run: npm test

import { test } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { SpanKind } from "@opentelemetry/api";
import * as firestore from "firebase-admin/firestore";
import { HttpError } from "./auth";
import { A, cleanAttributes, configureTracing, firestoreSink, flushTraces, inSpan, markError, reached, startSpan, traced, TraceDoc, tracedFetch } from "./tracing";

const docs: TraceDoc[] = [];
const log: string[] = [];
/** How long the pretend database takes to confirm a trace. */
let saveMs = 5;
configureTracing({
  register: false,
  sink: async (doc) => {
    log.push("trace on its way");
    await new Promise((r) => setTimeout(r, saveMs));
    log.push("trace written");
    docs.push(doc);
  },
});

/** Minimal Express-like response: records when end() really runs. */
function fakeRes() {
  const res: any = new EventEmitter();
  res.statusCode = 200;
  res.headersSent = false;
  res.body = undefined;
  res.status = (n: number) => { res.statusCode = n; return res; };
  res.json = (b: unknown) => { res.body = b; res.end(); return res; };
  res.end = () => { res.headersSent = true; log.push("response sent"); return res; };
  return res;
}
const fakeReq = (method = "POST") => ({ method, get: () => undefined, body: {} }) as any;

test("a guide request becomes one trace with nested, step-tagged spans", async () => {
  docs.length = 0;
  log.length = 0;
  const handler = traced("getPlaceContent", async (_req, res, root) => {
    root.setAttribute(A.USER_ID, "uid_1");
    root.setAttribute(A.CACHE, "miss");
    root.setAttribute(A.REQUEST_ID, "req_1");
    await inSpan("auth.verify", "auth", async () => undefined);
    const llm = startSpan("chat claude-sonnet-5-6", "llm", {
      kind: SpanKind.CLIENT,
      attributes: { [A.GEN_AI_OPERATION]: "chat", [A.GEN_AI_PROVIDER]: "anthropic", [A.GEN_AI_REQUEST_MODEL]: "claude-sonnet-5-6" },
    });
    llm.setAttribute(A.GEN_AI_RESPONSE_MODEL, "claude-sonnet-5-6");
    llm.setAttribute(A.GEN_AI_INPUT_TOKENS, 3000);
    llm.end();
    await inSpan("text_to_speech tts-1-hd", "tts", async () => {
      await inSpan("POST api.openai.com", "tts", async () => undefined, { kind: SpanKind.CLIENT });
    });
    res.json({ ok: true });
  });

  const res = fakeRes();
  await handler(fakeReq(), res);

  // A trace saved this quickly is written before the response leaves.
  assert.deepEqual(log, ["trace on its way", "trace written", "response sent"]);
  assert.equal(docs.length, 1);
  const doc = docs[0];
  assert.match(doc.id, /^[0-9a-f]{32}$/);
  assert.equal(doc.name, "POST /getPlaceContent");
  assert.equal(doc.route, "/getPlaceContent");
  assert.equal(doc.status, "ok");
  assert.equal(doc.statusCode, 200);
  assert.equal(doc.uid, "uid_1");
  assert.equal(doc.requestId, "req_1");
  assert.equal(doc.cache, "miss");
  assert.equal(doc.model, "claude-sonnet-5-6");
  assert.equal(doc.spanCount, 5);
  assert.equal(doc.errorCount, 0);

  const byName = Object.fromEntries(doc.spans.map((s) => [s.name, s]));
  const root = byName["POST /getPlaceContent"];
  assert.equal(root.depth, 0);
  assert.equal(root.kind, "server");
  assert.equal(root.startOffsetMs, 0);
  assert.equal(byName["auth.verify"].parentSpanId, root.spanId);
  assert.equal(byName["chat claude-sonnet-5-6"].depth, 1);
  assert.equal(byName["chat claude-sonnet-5-6"].step, "llm");
  assert.equal(byName["chat claude-sonnet-5-6"].attributes["gen_ai.usage.input_tokens"], 3000);
  assert.equal(byName["POST api.openai.com"].depth, 2);
  assert.equal(byName["POST api.openai.com"].parentSpanId, byName["text_to_speech tts-1-hd"].spanId);
  assert.ok(doc.expireAt.getTime() - doc.occurredAt.getTime() === 30 * 86_400_000);
});

test("the moments a person waits for are kept with the trace, each at its first time", async () => {
  docs.length = 0;
  await traced("streamPlaceContent", async (_req, res, root) => {
    reached(root, "photosMs");
    await new Promise((r) => setTimeout(r, 20));
    reached(root, "firstWordsMs", "photosMs");
    res.end();
  })(fakeReq(), fakeRes());
  const { firstWordsMs, photosMs, firstAudioMs, guideMs } = docs[0].milestones!;
  assert.ok(photosMs! < 15 && firstWordsMs! >= 15, `${photosMs} ${firstWordsMs}`);
  assert.deepEqual([firstAudioMs, guideMs], [null, null]);

  docs.length = 0;
  await traced("walkReport", async (_req, res) => { res.end(); })(fakeReq(), fakeRes());
  assert.equal(docs[0].milestones, null);
});

test("work outside a request leaves no trace of its own", async () => {
  docs.length = 0;
  await inSpan("DocumentReference.Set", "cache", async () => undefined);
  await flushTraces();
  assert.equal(docs.length, 0);
});

test("a JSON reply waits until its trace is on its way, a stream until it's saved", async (t) => {
  t.after(() => { saveMs = 5; });
  saveMs = 120; // a slow round trip to the database
  log.length = 0;
  await traced("mapPins", async (_req, res) => { res.json({ places: [] }); })(fakeReq(), fakeRes());
  assert.deepEqual(log, ["trace on its way", "response sent"]);
  await flushTraces();
  assert.equal(log.pop(), "trace written");

  log.length = 0;
  await traced("streamPlaceContent", async (_req, res) => {
    res.headersSent = true; // what the first res.write() does
    res.end();
  })(fakeReq(), fakeRes());
  assert.deepEqual(log, ["trace on its way", "trace written", "response sent"]);
});

test("a 402/429 rejection is an outcome, not an error", async () => {
  docs.length = 0;
  const handler = traced("getPlaceContent", async (_req, res) => {
    try {
      await inSpan("metering.request", "metering", async () => {
        throw new HttpError(402, "free_limit_reached");
      });
    } catch {
      res.status(402).json({ error: "free_limit_reached" });
    }
  });
  await handler(fakeReq(), fakeRes());
  const doc = docs[0];
  assert.equal(doc.status, "ok");
  assert.equal(doc.statusCode, 402);
  assert.equal(doc.errorCount, 0);
  const meter = doc.spans.find((s) => s.step === "metering")!;
  assert.equal(meter.status, "unset");
  assert.equal(meter.attributes["wg.rejected"], "free_limit_reached");
});

test("a failed step and a 500 mark the trace failed, without the stack trace", async () => {
  docs.length = 0;
  const handler = traced("getPlaceContent", async (_req, res) => {
    try {
      await inSpan("wikipedia.grounding", "wikipedia", async () => { throw new TypeError("fetch failed"); });
    } catch {
      res.status(500).json({ error: "generation failed" });
    }
  });
  await handler(fakeReq(), fakeRes());
  const doc = docs[0];
  assert.equal(doc.status, "error");
  assert.equal(doc.errorCount, 2); // the wikipedia step and the 500 root
  const wiki = doc.spans.find((s) => s.step === "wikipedia")!;
  assert.equal(wiki.status, "error");
  assert.equal(wiki.statusMessage, "fetch failed");
  assert.equal(wiki.attributes["error.type"], "TypeError");
  const ex = wiki.events.find((e) => e.name === "exception")!;
  assert.equal(ex.attributes["exception.message"], "fetch failed");
  assert.equal(ex.attributes["exception.stacktrace"], undefined);
});

test("a database error leaves its kind in the trace, not the document it was about", async () => {
  docs.length = 0;
  await traced("mapPins", async (_req, res) => {
    const taken = new Error("6 ALREADY_EXISTS: Document already exists: projects/p/databases/(default)/documents/users/someone");
    await inSpan("count", "metering", async () => { throw taken; }).catch(() => undefined);
    res.json({ ok: true });
  })(fakeReq(), fakeRes());
  const count = docs[0].spans.find((s) => s.step === "metering")!;
  assert.equal(count.statusMessage, "6 ALREADY_EXISTS");
  assert.equal(count.events[0].attributes["exception.message"], "6 ALREADY_EXISTS");
  assert.doesNotMatch(JSON.stringify(docs[0]), /someone/);
});

test("an SSE failure after a 200 still marks the trace failed", async () => {
  docs.length = 0;
  const handler = traced("streamPlaceContent", async (_req, res, root) => {
    markError(root, new Error("stream broke"));
    res.end();
  });
  await handler(fakeReq(), fakeRes());
  assert.equal(docs[0].status, "error");
  assert.equal(docs[0].statusCode, 200);
});

test("an uncaught handler error becomes a 500 and is traced", async () => {
  docs.length = 0;
  const res = fakeRes();
  await traced("getPlaceContent", async () => { throw new Error("boom"); })(fakeReq(), res);
  assert.equal(res.statusCode, 500);
  assert.equal(docs[0].status, "error");
});

test("a call to another service leaves its host and path, but no search text and no article title", async (t) => {
  docs.length = 0;
  t.mock.method(globalThis, "fetch", async () => new Response("{}"));
  await traced("getPlaceContent", async (_req, res) => {
    await tracedFetch("https://places.googleapis.com/v1/places:searchText?q=Eiffel", undefined, "places");
    await tracedFetch("https://en.wikipedia.org/api/rest_v1/page/media-list/Eiffel_Tower", undefined, "photos");
    res.json({ ok: true });
  })(fakeReq(), fakeRes());

  const paths = docs[0].spans.filter((s) => s.kind === "client").map((s) => s.attributes[A.URL_PATH]);
  assert.deepEqual(paths, ["/v1/places:searchText", "/api/rest_v1/page/media-list/{title}"]);
  assert.doesNotMatch(JSON.stringify(docs[0]), /Eiffel/);
});

test("cleanAttributes keeps primitives, truncates long strings and drops stack traces", () => {
  const out = cleanAttributes({
    a: "x".repeat(400),
    b: 3,
    c: true,
    d: ["stop", "length"],
    "exception.stacktrace": "at foo (/srv/index.js:1:1)",
    e: undefined,
  });
  assert.equal((out.a as string).length, 301);
  assert.equal(out.b, 3);
  assert.equal(out.c, true);
  assert.deepEqual(out.d, ["stop", "length"]);
  assert.equal("exception.stacktrace" in out, false);
  assert.equal("e" in out, false);
});

test("a flood of requests saves only some of its traces, and few without a sign-in", async () => {
  let written = 0;
  (firestore as any).getFirestore = () => ({ collection: () => ({ doc: () => ({ set: async () => { written += 1; } }) }) });
  const flood = async (times: number, attributes: object) => {
    written = 0;
    for (let i = 0; i < times; i++) await firestoreSink({ id: String(i), statusCode: 200, spans: [{ attributes }] } as unknown as TraceDoc);
    return written;
  };
  assert.equal(await flood(20, { [A.REJECTED]: "invalid_token" }), 5);
  assert.equal(await flood(130, { [A.APP_CHECK]: "missing" }), 120);
});

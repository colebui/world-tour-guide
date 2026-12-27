// OpenTelemetry tracing for the guide pipeline.
//
// Every request to getPlaceContent / streamPlaceContent becomes one trace: a SERVER root span with a
// child span per step (auth, metering, cache lookup, Places, Wikipedia, Claude, photos, TTS, cache
// write). LLM spans follow the OpenTelemetry GenAI semantic conventions (gen_ai.* attributes).
//
// Why a custom exporter instead of Cloud Trace or an OTLP collector:
//   * Cloud Functions throttles the CPU once a response is sent, so a background BatchSpanProcessor
//     may never get to export. We send the trace before the response is over instead (see traced()).
//   * The admin console already PULLS everything from adminApi into Postgres. Writing one Firestore
//     doc per trace (`traces/{traceId}`) and adding GET /traces keeps the same path, needs no new
//     cloud service, no new credentials, and works the same in the emulator.
//   * The rest is standard OTel SDK: swapping TraceAssembler's sink for an OTLP exporter (Honeycomb,
//     Grafana, Cloud Trace) is a change in configureTracing() only. See docs/tracing.md.
//
// Privacy: no prompt or completion text, no place names, no Google review counts (Places caching
// terms), no API keys or URLs with query strings are recorded. The uid is stored so the console can
// show slow traces per user; deleteUserData unlinks it like usage_events.

import {
  context,
  trace,
  SpanKind,
  SpanStatusCode,
  type Attributes,
  type AttributeValue,
  type Span,
  type Tracer,
} from "@opentelemetry/api";
import { AsyncLocalStorageContextManager } from "@opentelemetry/context-async-hooks";
import { hrTimeToMilliseconds, suppressTracing } from "@opentelemetry/core";
import { resourceFromAttributes } from "@opentelemetry/resources";
import { TracerProvider, type ReadableSpan, type SpanProcessor } from "@opentelemetry/sdk-trace";
import type { Request } from "firebase-functions/v2/https";
import type { Response } from "express";
import * as logger from "firebase-functions/logger";
import { getFirestore, Timestamp } from "firebase-admin/firestore";
import { HttpError } from "./auth";
import { RateWindow } from "./limits";

export const TRACES_COLLECTION = "traces";
export const TRACE_RETENTION_DAYS = 30;
const SERVICE_NAME = "world-guide-functions";
/**
 * Which version of the backend wrote a trace, so speed can be compared before and after a change.
 * Bump it with any change meant to move latency. Traces from before December 24, 2026 have none.
 */
export const RELEASE = "2.6.2";
const FLUSH_TIMEOUT_MS = 1500;
/**
 * A trace has left for the database within 10 ms of being handed over; only the confirmation takes a
 * whole round trip (60 to 170 ms). This is how long a reply that people are waiting for is held up.
 */
const HANDOVER_MS = 25;

/** The pipeline step a span belongs to. The console groups latency and errors by this. */
export type Step =
  | "request" | "auth" | "metering" | "cache" | "places" | "wikipedia" | "llm" | "photos" | "tts" | "storage";

// Attribute names. gen_ai.*, http.*, server.*, url.*, error.* and user.id are OpenTelemetry semantic
// conventions (semconv 1.45); wg.* are World Guide's own.
export const A = {
  STEP: "wg.step",
  ROUTE: "wg.route",
  CACHE: "wg.cache", // "hit" | "miss" | "along"
  TIER: "wg.tier",
  PLACE_ID: "wg.place_id",
  REQUEST_ID: "wg.request_id", // joins to usage_events.requestId (cost of this trace)
  REJECTED: "wg.rejected", // free_limit_reached, rate_limited, ... (expected 4xx, not an error)
  APP_CHECK: "wg.app_check", // "valid" | "missing" | "invalid": did the call come from our app?
  USER_ID: "user.id",
  ERROR_TYPE: "error.type",
  HTTP_METHOD: "http.request.method",
  HTTP_ROUTE: "http.route",
  HTTP_STATUS: "http.response.status_code",
  SERVER_ADDRESS: "server.address",
  URL_PATH: "url.path",
  GEN_AI_OPERATION: "gen_ai.operation.name",
  GEN_AI_PROVIDER: "gen_ai.provider.name",
  GEN_AI_REQUEST_MODEL: "gen_ai.request.model",
  GEN_AI_RESPONSE_MODEL: "gen_ai.response.model",
  GEN_AI_RESPONSE_ID: "gen_ai.response.id",
  GEN_AI_FINISH_REASONS: "gen_ai.response.finish_reasons",
  GEN_AI_STREAM: "gen_ai.request.stream",
  GEN_AI_OUTPUT_TYPE: "gen_ai.output.type",
  GEN_AI_INPUT_TOKENS: "gen_ai.usage.input_tokens",
  GEN_AI_CACHED_INPUT_TOKENS: "gen_ai.usage.cache_read.input_tokens",
  GEN_AI_OUTPUT_TOKENS: "gen_ai.usage.output_tokens",
  GEN_AI_THINKING_TOKENS: "gen_ai.usage.reasoning.output_tokens", // the part of the output that nobody sees, and waits for
  GEN_AI_TIME_TO_FIRST_CHUNK: "gen_ai.response.time_to_first_chunk", // seconds, to the first visible text (after any thinking)
} as const;

// ---- Stored shape (Firestore traces/{traceId}, served by adminApi GET /traces) -----------------

export interface StoredSpan {
  spanId: string;
  parentSpanId: string | null;
  name: string;
  kind: "server" | "client" | "internal" | "producer" | "consumer";
  step: Step | null;
  depth: number; // 0 = root, 1 = a pipeline step, 2+ = inside a step
  startOffsetMs: number; // from the root span's start
  durationMs: number;
  status: "ok" | "error" | "unset";
  statusMessage: string | null;
  attributes: Record<string, AttributeValue>;
  events: { name: string; offsetMs: number; attributes: Record<string, AttributeValue> }[];
}

export interface TraceDoc {
  id: string; // = traceId (32 hex chars)
  traceId: string;
  occurredAt: Date; // root span start
  expireAt: Date; // for a Firestore TTL policy; the console keeps its own copy
  name: string;
  route: string | null;
  status: "ok" | "error";
  statusCode: number | null;
  durationMs: number;
  uid: string | null;
  requestId: string | null;
  placeId: string | null;
  /** Whether a guide was there already. "along" means that it was being written for another request. Null for anything else. */
  cache: "hit" | "miss" | "along" | null;
  tier: "standard" | "premium" | null;
  model: string | null;
  spanCount: number;
  errorCount: number;
  service: { name: string; revision: string | null; release: string };
  /** What the person was waiting for. Null for requests that don't mark any of these moments. */
  milestones: Milestones | null;
  spans: StoredSpan[];
}

/** Milliseconds from the start of the request until each moment, or null if it never came. */
export interface Milestones {
  firstWordsMs: number | null;
  photosMs: number | null;
  /** Listening can start. The rest of the narration may still be on its way. */
  firstAudioMs: number | null;
  /** All of the text is there. */
  guideMs: number | null;
}
const MOMENTS: Record<keyof Milestones, string> = {
  firstWordsMs: "wg.first_words",
  photosMs: "wg.photos",
  firstAudioMs: "wg.first_audio",
  guideMs: "wg.guide",
};

/** Notes on the request's own span that a moment has come. Only the first time counts. */
export function reached(root: Span, ...moments: (keyof Milestones)[]): void {
  for (const moment of moments) root.addEvent(MOMENTS[moment]);
}

const KIND: Record<SpanKind, StoredSpan["kind"]> = {
  [SpanKind.INTERNAL]: "internal",
  [SpanKind.SERVER]: "server",
  [SpanKind.CLIENT]: "client",
  [SpanKind.PRODUCER]: "producer",
  [SpanKind.CONSUMER]: "consumer",
};
const STATUS: Record<SpanStatusCode, StoredSpan["status"]> = {
  [SpanStatusCode.UNSET]: "unset",
  [SpanStatusCode.OK]: "ok",
  [SpanStatusCode.ERROR]: "error",
};

const MAX_STRING = 300;
const MAX_ATTRIBUTES = 40;
// Never stored, even if some code sets them: stack traces are noisy and can carry paths/arguments.
const DROPPED_ATTRIBUTES = new Set(["exception.stacktrace"]);

const round = (ms: number) => Math.round(ms * 100) / 100;

/**
 * What a trace keeps of an error's message. The database's own errors go on to name the document, and with
 * it a person or a place, so only their kind is kept: "5 NOT_FOUND".
 */
const tracedMessage = (message: string) => /^\d+ [A-Z_]+(?=:)/.exec(message)?.[0] ?? message;

/** Keeps primitives (and arrays of them), truncates long strings, caps the attribute count. */
export function cleanAttributes(attrs: Attributes | undefined): Record<string, AttributeValue> {
  const out: Record<string, AttributeValue> = {};
  let n = 0;
  for (const [k, v] of Object.entries(attrs ?? {})) {
    if (v === undefined || v === null || DROPPED_ATTRIBUTES.has(k)) continue;
    if (n++ >= MAX_ATTRIBUTES) break;
    if (k === "exception.message") out[k] = tracedMessage(String(v)).slice(0, MAX_STRING);
    else if (typeof v === "string") out[k] = v.length > MAX_STRING ? `${v.slice(0, MAX_STRING)}…` : v;
    else if (Array.isArray(v)) out[k] = (v as unknown[]).filter((x) => x !== null && x !== undefined).slice(0, 20) as AttributeValue;
    else out[k] = v;
  }
  return out;
}

const str = (v: AttributeValue | undefined) => (typeof v === "string" && v ? v : null);

function milestonesOf(root: ReadableSpan, rootStart: number): Milestones | null {
  const at = (moment: keyof Milestones) => {
    const event = root.events.find((e) => e.name === MOMENTS[moment]);
    return event ? round(hrTimeToMilliseconds(event.time) - rootStart) : null;
  };
  const found: Milestones = {
    firstWordsMs: at("firstWordsMs"), photosMs: at("photosMs"), firstAudioMs: at("firstAudioMs"), guideMs: at("guideMs"),
  };
  return Object.values(found).some((ms) => ms !== null) ? found : null;
}

/** Pure: turns the finished spans of one trace into the stored document. Exported for tests. */
export function buildTraceDoc(spans: ReadableSpan[], service = serviceInfo()): TraceDoc {
  const root = spans.find((s) => !s.parentSpanContext) ?? spans[spans.length - 1];
  const rootStart = hrTimeToMilliseconds(root.startTime);
  const byId = new Map(spans.map((s) => [s.spanContext().spanId, s]));
  const depthOf = (s: ReadableSpan): number => {
    let d = 0;
    let cur: ReadableSpan | undefined = s;
    while (cur?.parentSpanContext && d < 20) {
      cur = byId.get(cur.parentSpanContext.spanId);
      d++;
    }
    return d;
  };

  const stored: StoredSpan[] = spans
    .map((s) => ({
      spanId: s.spanContext().spanId,
      parentSpanId: s.parentSpanContext?.spanId ?? null,
      name: s.name,
      kind: KIND[s.kind] ?? "internal",
      step: (str(s.attributes[A.STEP]) as Step | null) ?? null,
      depth: depthOf(s),
      startOffsetMs: round(hrTimeToMilliseconds(s.startTime) - rootStart),
      durationMs: round(hrTimeToMilliseconds(s.duration)),
      status: STATUS[s.status.code] ?? "unset",
      statusMessage: s.status.message ? tracedMessage(s.status.message).slice(0, MAX_STRING) : null,
      attributes: cleanAttributes(s.attributes),
      events: s.events.slice(0, 20).map((e) => ({
        name: e.name,
        offsetMs: round(hrTimeToMilliseconds(e.time) - rootStart),
        attributes: cleanAttributes(e.attributes),
      })),
    }))
    .sort((a, b) => a.startOffsetMs - b.startOffsetMs || a.depth - b.depth);

  const ra = root.attributes;
  const errorCount = stored.filter((s) => s.status === "error").length;
  const statusCode = typeof ra[A.HTTP_STATUS] === "number" ? (ra[A.HTTP_STATUS] as number) : null;
  const llm = stored.find((s) => s.step === "llm" && s.status !== "error");
  const traceId = root.spanContext().traceId;
  const occurredAt = new Date(rootStart);
  return {
    id: traceId,
    traceId,
    occurredAt,
    expireAt: new Date(rootStart + TRACE_RETENTION_DAYS * 86_400_000),
    name: root.name,
    route: str(ra[A.HTTP_ROUTE]),
    status: root.status.code === SpanStatusCode.ERROR || (statusCode ?? 0) >= 500 ? "error" : "ok",
    statusCode,
    durationMs: round(hrTimeToMilliseconds(root.duration)),
    uid: str(ra[A.USER_ID]),
    requestId: str(ra[A.REQUEST_ID]),
    placeId: str(ra[A.PLACE_ID]),
    cache: (str(ra[A.CACHE]) as TraceDoc["cache"]) ?? null,
    tier: (str(ra[A.TIER]) as TraceDoc["tier"]) ?? null,
    model: llm ? str(llm.attributes[A.GEN_AI_RESPONSE_MODEL]) ?? str(llm.attributes[A.GEN_AI_REQUEST_MODEL]) : null,
    spanCount: stored.length,
    errorCount,
    service,
    milestones: milestonesOf(root, rootStart),
    spans: stored,
  };
}

// ---- Span processor: one write per trace -----------------------------------------------------

export type TraceSink = (doc: TraceDoc) => Promise<void>;

/**
 * Collects the spans of each trace in memory and hands the whole trace to `sink` when its local
 * root span ends. One Firestore write per request instead of one per span.
 */
export class TraceAssembler implements SpanProcessor {
  private open = new Map<string, ReadableSpan[]>();
  private closed = new Set<string>(); // recently exported trace ids, to drop stragglers
  private pending = new Set<Promise<void>>();

  constructor(private sink: TraceSink, private maxOpen = 500) {}

  onStart(): void {}

  onEnd(span: ReadableSpan): void {
    const traceId = span.spanContext().traceId;
    if (this.closed.has(traceId)) {
      logger.debug("span ended after its trace was exported; dropped", { name: span.name });
      return;
    }
    const list = this.open.get(traceId) ?? [];
    list.push(span);
    this.open.set(traceId, list);
    if (span.parentSpanContext && !span.parentSpanContext.isRemote) {
      // Guard against a leak if a root span never ends.
      if (this.open.size > this.maxOpen) this.open.delete(this.open.keys().next().value as string);
      return;
    }

    this.open.delete(traceId);
    this.closed.add(traceId);
    if (this.closed.size > 1000) this.closed.delete(this.closed.values().next().value as string);
    // The database client also traces calls made outside a request, such as the admin API's own.
    // Nobody waited for those, and keeping them would add a write for every read.
    if (span.attributes[A.STEP] !== "request") return;
    // Suppress tracing for the export itself: firebase-admin's Firestore client is OTel-instrumented
    // and would otherwise trace its own trace write (and that write's write, and so on).
    const p: Promise<void> = context
      .with(suppressTracing(context.active()), () => Promise.resolve().then(() => this.sink(buildTraceDoc(list))))
      .catch((err) => logger.error("trace export failed", { err: String(err), traceId }))
      .finally(() => this.pending.delete(p));
    this.pending.add(p);
  }

  async forceFlush(): Promise<void> {
    await Promise.all([...this.pending]);
  }

  async shutdown(): Promise<void> {
    await this.forceFlush();
  }
}

/**
 * Traces an instance saves each minute. The rest are dropped, or a flood of requests would run up a
 * bill for writing them down. Anyone can send requests without a sign-in, so only a few of those are
 * kept, and they can't crowd out everyone else's.
 */
const SAVED_A_MINUTE = new RateWindow(120, 60_000);
const STRANGERS_A_MINUTE = new RateWindow(5, 60_000);

/** Writes a trace to Firestore. Dates become Timestamps. */
export const firestoreSink: TraceSink = async (doc) => {
  // Only a sign-in that was checked and is good leaves this on its span (authenticate() in gate.ts).
  const signedIn = doc.spans.some((span) => span.attributes[A.APP_CHECK]);
  if (!(signedIn ? SAVED_A_MINUTE : STRANGERS_A_MINUTE).allow("trace")) return;
  await getFirestore().collection(TRACES_COLLECTION).doc(doc.id).set(doc);
};

// ---- Setup -----------------------------------------------------------------------------------

function serviceInfo() {
  return { name: SERVICE_NAME, revision: process.env.K_REVISION ?? null, release: RELEASE };
}

let contextManagerSet = false;
let state: { provider: TracerProvider; tracer: Tracer } | null = null;

/**
 * Builds the tracer provider. Called lazily on the first request; tests call it with an
 * in-memory sink. `register` makes it the global provider so any OTel instrumentation library
 * added later reports into the same traces.
 */
export function configureTracing(opts: { sink?: TraceSink; register?: boolean } = {}) {
  if (!contextManagerSet) {
    // AsyncLocalStorage carries the active span across awaits, so child spans nest correctly.
    context.setGlobalContextManager(new AsyncLocalStorageContextManager().enable());
    contextManagerSet = true;
  }
  const provider = new TracerProvider({
    resource: resourceFromAttributes({
      "service.name": SERVICE_NAME,
      "cloud.provider": "gcp",
      "cloud.platform": "gcp_cloud_functions",
      "service.version": RELEASE,
      ...(process.env.FUNCTION_TARGET ? { "faas.name": process.env.FUNCTION_TARGET } : {}),
    }),
    spanProcessors: [new TraceAssembler(opts.sink ?? firestoreSink)],
  });
  if (opts.register !== false) trace.setGlobalTracerProvider(provider);
  state = { provider, tracer: provider.getTracer(SERVICE_NAME) };
  return state;
}

function current() {
  return state ?? configureTracing();
}

/** Waits until pending traces are saved, or for `atMostMs`. */
export async function flushTraces(atMostMs = FLUSH_TIMEOUT_MS): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  await Promise.race([
    current().provider.forceFlush().catch((err) => logger.warn("trace flush failed", { err: String(err) })),
    new Promise<void>((resolve) => { timer = setTimeout(resolve, atMostMs); }),
  ]);
  clearTimeout(timer);
}

// ---- Instrumentation helpers -----------------------------------------------------------------

function errorType(err: unknown): string {
  if (err instanceof HttpError) return err.code;
  if (err instanceof Error) return (err as { code?: string }).code ?? err.name ?? "Error";
  return "Error";
}

/** Marks a span failed: exception event, ERROR status and error.type. Safe to call with no span. */
export function markError(span: Span | undefined, err: unknown, type?: string): void {
  if (!span) return;
  const e = err instanceof Error ? err : new Error(String(err));
  span.recordException(e);
  span.setStatus({ code: SpanStatusCode.ERROR, message: e.message.slice(0, 200) });
  span.setAttribute(A.ERROR_TYPE, type ?? errorType(err));
}

/** Expected rejections (401/402/429) are outcomes, not failures, so they don't count as errors. */
function isRejection(err: unknown): err is HttpError {
  return err instanceof HttpError && err.status < 500;
}

/** Runs `fn` inside a child span of the active span. Records failures and rethrows. */
export async function inSpan<T>(
  name: string,
  step: Step,
  fn: (span: Span) => Promise<T>,
  opts: { kind?: SpanKind; attributes?: Attributes } = {}
): Promise<T> {
  return current().tracer.startActiveSpan(
    name,
    { kind: opts.kind ?? SpanKind.INTERNAL, attributes: { [A.STEP]: step, ...opts.attributes } },
    async (span) => {
      try {
        return await fn(span);
      } catch (err) {
        if (isRejection(err)) span.setAttribute(A.REJECTED, err.code);
        else markError(span, err);
        throw err;
      } finally {
        span.end();
      }
    }
  );
}

/** Starts a span that the caller ends (for work that outlives one function, like a stream). */
export function startSpan(name: string, step: Step, opts: { kind?: SpanKind; attributes?: Attributes } = {}): Span {
  return current().tracer.startSpan(name, {
    kind: opts.kind ?? SpanKind.INTERNAL,
    attributes: { [A.STEP]: step, ...opts.attributes },
  });
}

/** Runs `fn` with `span` as the current step, so spans opened inside it belong to it. */
export const within = <T>(span: Span, fn: () => T): T => context.with(trace.setSpan(context.active(), span), fn);

/** What a trace keeps of a URL's path. Wikipedia's names the article, and so the place: that part stays out. */
const tracedPath = (path: string) => path.replace(/\/media-list\/.+/, "/media-list/{title}").slice(0, 120);

/**
 * fetch() inside a CLIENT span named "GET host". Records only the host and path, never the query
 * string (it can hold names or coordinates) or headers (API keys). A non-2xx status marks the span
 * failed with error.type = the status code, but the response is still returned to the caller.
 */
export async function tracedFetch(url: string, init: RequestInit | undefined, step: Step): Promise<globalThis.Response> {
  const u = new URL(url);
  const method = (init?.method ?? "GET").toUpperCase();
  return inSpan(
    `${method} ${u.host}`,
    step,
    async (span) => {
      const res = await fetch(url, init);
      span.setAttribute(A.HTTP_STATUS, res.status);
      if (res.status >= 400) {
        span.setStatus({ code: SpanStatusCode.ERROR, message: `HTTP ${res.status}` });
        span.setAttribute(A.ERROR_TYPE, String(res.status));
      }
      return res;
    },
    {
      kind: SpanKind.CLIENT,
      attributes: { [A.HTTP_METHOD]: method, [A.SERVER_ADDRESS]: u.host, [A.URL_PATH]: tracedPath(u.pathname) },
    }
  );
}

/** Runs background work without recording spans. Collectors are logged in job_runs instead (trending/store.ts). */
export function untraced<T>(fn: () => Promise<T>): Promise<T> {
  current(); // makes sure the context manager is set, so the setting reaches every await
  return context.with(suppressTracing(context.active()), fn);
}

/** The span of the current step, for code that catches its own errors. */
export const activeSpan = (): Span | undefined => trace.getActiveSpan();

export type Handler = (req: Request, res: Response, root: Span) => Promise<void>;

/**
 * Wraps an onRequest handler in a SERVER root span. The end of the response is held back until the
 * trace is on its way, because Cloud Functions may freeze the instance once the response is over:
 *   - A stream has already delivered everything by then, so it ends when the trace is saved.
 *   - Any other reply (JSON) is what someone is waiting for, so it goes out after HANDOVER_MS.
 */
export function traced(route: string, handler: Handler) {
  return async (req: Request, res: Response): Promise<void> => {
    const root = current().tracer.startSpan(`${req.method} /${route}`, {
      kind: SpanKind.SERVER,
      attributes: { [A.STEP]: "request", [A.HTTP_METHOD]: req.method, [A.HTTP_ROUTE]: `/${route}`, [A.ROUTE]: route },
    });

    let finished: Promise<void> | null = null;
    const finish = (atMostMs?: number) =>
      (finished ??= (async () => {
        root.setAttribute(A.HTTP_STATUS, res.statusCode);
        if (res.statusCode >= 500) root.setStatus({ code: SpanStatusCode.ERROR });
        root.end();
        await flushTraces(atMostMs);
      })());

    const realEnd = res.end.bind(res) as (...args: unknown[]) => Response;
    res.end = ((...args: unknown[]) => {
      void finish(res.headersSent ? FLUSH_TIMEOUT_MS : HANDOVER_MS).finally(() => realEnd(...args));
      return res;
    }) as Response["end"];

    try {
      await context.with(trace.setSpan(context.active(), root), () => handler(req, res, root));
    } catch (err) {
      markError(root, err);
      if (!res.headersSent) res.status(500).json({ error: "internal" });
    } finally {
      await finish();
    }
  };
}

// ---- Account deletion ------------------------------------------------------------------------

/** Unlinks a deleted user's traces (uid -> "deleted"), like anonymizeUsage. Returns rows changed. */
export async function anonymizeTraces(uid: string): Promise<number> {
  const db = getFirestore();
  let changed = 0;
  for (;;) {
    const snap = await db.collection(TRACES_COLLECTION).where("uid", "==", uid).limit(400).get();
    if (snap.empty) return changed;
    const batch = db.batch();
    snap.docs.forEach((d) => {
      const spans = (d.get("spans") as StoredSpan[] | undefined)?.map((s) => {
        if (s.attributes?.[A.USER_ID] === undefined) return s;
        const attributes = { ...s.attributes, [A.USER_ID]: "deleted" };
        return { ...s, attributes };
      });
      batch.update(d.ref, { uid: "deleted", anonymizedAt: Timestamp.now(), ...(spans ? { spans } : {}) });
    });
    await batch.commit();
    changed += snap.size;
  }
}

# OpenTelemetry tracing

Every request the app makes to the backend is traced with **OpenTelemetry**: one trace per request, with a
span for each step. Account deletion, saying whose account it is, waking the server and reports of the
phone's own timings and [steps](funnels.md) aren't traced, and neither are the hot meter's background
lookups, which write a row to `job_runs` instead (see [usage-and-audit.md](usage-and-audit.md)). The admin
console pulls the traces through `adminApi` and shows how long each step took, error rates and slow traces
per user (colebui/wg-admin-tool, `/performance`).

Code: `functions/src/tracing.ts` (setup, exporter, helpers). `traced()` wraps every route in `api.ts`
except `/deleteUserData`, `/appStoreAccount`, `/timings`, `/journey` and `/awake`, and each step opens its own span
where it happens.

## What a trace looks like

A new guide with standard narration. Steps that don't need each other run at the same time, and the
narration is spoken while the text is still being written. The times are examples:

```
POST /streamPlaceContent                   SERVER   request   ██████████████████████████████ 35.0 s
├─ auth.verify                             INTERNAL auth      ▏                                 2 ms
├─ firestore.get places                    CLIENT   cache     ▏                               120 ms  wg.cache=miss
├─ metering                                INTERNAL metering  ▏                               190 ms
├─ wikipedia.grounding                     INTERNAL wikipedia ▏                               100 ms
│  ├─ GET en.wikipedia.org                 CLIENT             ▏                                90 ms  (the article under the place's name)
│  └─ GET en.wikipedia.org                 CLIENT             ▎                               220 ms  (a search, in case there's none)
├─ GET places.googleapis.com               CLIENT   places    ▏                               100 ms
├─ firestore.get prepared_guides           CLIENT   cache     ▏                                30 ms  (a text written ahead?)
├─ photos.find                             INTERNAL photos    ▎                               250 ms
│  └─ GET en.wikipedia.org (two calls)     CLIENT
├─ write text                              INTERNAL llm       ████████████████████████       27.9 s  gen_ai.*
│  ├─ chat claude-sonnet-5-6               CLIENT             ██                              2.3 s  (the beginning)
│  ├─ search the web                       CLIENT             ████                            4.9 s  (for pop culture)
│  └─ chat claude-sonnet-5-6               CLIENT                 ████████████████████       23.0 s  (the rest)
├─ text_to_speech tts-1-hd                 INTERNAL tts         ████████████████████████████ 33.0 s
│  ├─ POST api.openai.com                  CLIENT                  (each chapter and short line, the first two chapters in two parts)
│  └─ storage.upload audio                 CLIENT   storage        (the openings, short lines, the whole)
└─ firestore.set places                    CLIENT   cache                (the text, then the narration)
```

`wikipedia.grounding` ends when we know the article. When there's none under the place's name, the search has
to find it, and one more call then gets its text.

`firestore.get prepared_guides` looks for a text that a [batch](../functions/batch/README.md) wrote ahead.
When there is one, `write text` is missing. The texts are kept by Wikipedia article. So when a place has no
article, or only one that isn't about one spot, nobody looks, and this step is missing instead.

A saved guide has only the first three steps, and a `wg.first_byte` event on the root span marks the
moment it was sent. If it was saved without photos, `photos.find` looks once more after that. Someone who reads
along with a guide that is being written also has only these three, and no such event. The other steps are in the
trace of whoever asked for it first.

When saving a recording fails or takes over two seconds, a second try starts, and the log says why:
`saving a recording a second time`. A first try that ends after the trace was saved isn't in the trace.

### Attributes

Standard [semantic conventions](https://opentelemetry.io/docs/specs/semconv/) (v1.45) wherever one
exists:

| Span | Attributes |
|---|---|
| Root (`SERVER`) | `http.request.method`, `http.route`, `http.response.status_code`, `user.id` (Firebase uid) |
| `chat claude-sonnet-5-6` (`CLIENT`) | **GenAI conventions:** `gen_ai.operation.name=chat`, `gen_ai.provider.name=anthropic`, `gen_ai.request.model`, `gen_ai.response.model`, `gen_ai.response.id`, `gen_ai.response.finish_reasons`, `gen_ai.request.stream`, `gen_ai.output.type=text`, `gen_ai.usage.input_tokens`, `gen_ai.usage.cache_read.input_tokens`, `gen_ai.usage.output_tokens`, `gen_ai.usage.reasoning.output_tokens` (the part of them that was thinking), `gen_ai.response.time_to_first_chunk` (seconds until the first visible text, after any thinking) and a `gen_ai.first_chunk` event |
| `search the web` (`CLIENT`) | Claude Haiku 5.5 looking a place up for its pop culture: `gen_ai.operation.name`, `gen_ai.provider.name`, `gen_ai.request.model` and `wg.finds.count` (what it hands to the writer). Too slow, or not needed because the guide is a serious one, means no finds |
| `write text` | A guide's two requests as one step: `gen_ai.request.model`, `gen_ai.response.model` (of the second reply) and `gen_ai.response.time_to_first_chunk` (until the first letter of the first reply; the reader's first words, `firstWordsMs` below, come about 0.4 s later) |
| `text_to_speech <model>` | `gen_ai.operation.name=text_to_speech`, `gen_ai.provider.name` (`openai` or `elevenlabs`), `gen_ai.request.model`. TTS has no official GenAI operation yet, so the value is our own. Also `wg.tts.characters`, `wg.tts.chunks` (recordings made) and `wg.tts.credits` (what ElevenLabs says it charged). |
| HTTP calls (`CLIENT`) | `http.request.method`, `server.address`, `url.path` (without the title of a Wikipedia article), `http.response.status_code` |
| Firestore calls | `db.system.name=firestore`, `db.collection.name` |
| Failures | `ERROR` status, `error.type` (exception class or HTTP status), an `exception` event with type and message |

World Guide's own attributes use the `wg.` prefix:

| Attribute | Meaning |
|---|---|
| `wg.step` | Pipeline step: `request`, `auth`, `metering`, `cache`, `places`, `wikipedia`, `llm`, `photos`, `tts`, `storage`. The console groups by it. |
| `wg.cache` | Whether the guide was there already: `hit`, `miss`, or `along` when another request was having it written at that moment |
| `wg.tier` | `standard` or `premium` (narration voice) |
| `wg.place_id` | Google place id |
| `wg.request_id` | Same as `requestId` in `usage_events`, so the console can show what each trace cost |
| `wg.app_check` | On the `auth.verify` span: `valid` (Apple vouched for the app and the iPhone), `missing` or `invalid`. When it's `valid` for everyone on a current build, set `APP_CHECK=enforce` (see `functions/.env.example`). |
| `wg.rejected` | `free_limit_reached`, `rate_limited`, `daily_cap_reached`, `missing_token`… Expected 4xx outcomes. They are **not** errors. |

The others say how much a step was given or found, such as `wg.photos.count`, `wg.chat.events` and `wg.walk.found`.

### Errors vs. rejections

* A span is an **error** when the step failed: an exception, a 5xx, or a non-2xx from a provider.
  Best-effort steps (Wikipedia, photos, narration) are marked failed even though the guide is still
  returned, so you can see how often grounding or audio silently falls back.
  `photos.find` is failed when Wikimedia refused or didn't answer (the `exception` event says why). On
  a cache hit it means photos were looked up again for a guide saved without them.
* A **rejection** (401 no token, 402 out of free days, 429 rate limit) is the metering working as
  designed. The span gets `wg.rejected=<code>` and the trace keeps an OK status.
  Most are decided in a database transaction, and the database client marks its own `Transaction.Run` span as failed
  when something is thrown in there, with all of the text. That could say when someone's plan renews. So a rejection
  leaves the transaction as its result and is only thrown afterwards (`transact()` in `functions/src/metering.ts`).
* Reaching a spending ceiling (503 `budget_reached`) counts as an error on purpose: people are being
  turned away, and that should show.
* `streamPlaceContent` may have answered 200 already when generation fails, so the root span is marked
  failed explicitly.

## How spans get to the admin console

```
every traced route in api.ts
   │  OpenTelemetry SDK (TracerProvider + AsyncLocalStorage context)
   ▼
TraceAssembler (SpanProcessor) ── groups the spans of one request; when the root span ends:
   │  one write per request
   ▼
Firestore traces/{traceId}  ──► adminApi GET /traces (Bearer ADMIN_API_KEY, cursor paged)
                                    │  pulled every 15 min with usage and audit
                                    ▼
                          Admin console Postgres (traces + trace_spans) ──► /performance
```

### Why this export path

| Option | Verdict |
|---|---|
| **Firestore + adminApi (chosen)** | Same pull path the console already uses for usage and audit. No new cloud service, credentials or network route. Works in the emulator. One write per request. |
| Google Cloud Trace exporter | Good trace viewer, but the console would then need a Google service account to read Cloud Trace back, and per-user joins with cost would happen in two places. |
| OTLP to a collector / vendor (Honeycomb, Grafana, Datadog) | The usual production choice, but it adds a vendor and an API key, and the portfolio demo should not depend on a third-party account. |
| `BatchSpanProcessor` in the background | Not safe on Cloud Functions: the CPU is throttled once the response is sent, so a background export may never run. |

The important detail for serverless: Cloud Functions may freeze the instance as soon as the response is
over, so `traced()` holds back its end until the trace is on its way to Firestore.

* A **stream** has already delivered everything by then. It ends when the trace is saved, which takes 60
  to 170 ms on a warm instance (December 2026), 1.5 s at most.
* **Any other reply** is what someone is waiting for, so it goes out after 25 ms. That's enough: the
  write leaves the server within 10 ms, and only its confirmation takes the whole round trip.

Neither is in `durationMs`, because both happen after the root span has ended.

Everything except the sink is the standard OpenTelemetry SDK, so moving to OTLP or Cloud Trace
later is a change in `configureTracing()` only: add a `BatchSpanProcessor(new OTLPTraceExporter())`
next to the `TraceAssembler` and keep the `forceFlush` before the response.

The provider is registered globally, so libraries with built-in OpenTelemetry support report into
the same traces. firebase-admin's Firestore client already does this: its `DocumentReference.Get` and
`Transaction.*` spans appear under the metering and cache steps. Spans it makes outside a request (the
admin API, account deletion) are dropped, and the trace write runs with tracing suppressed.

## `traces/{traceId}`

| Field | Type | Notes |
|---|---|---|
| `id`, `traceId` | string | 32 hex chars, the OpenTelemetry trace id. Doc id. |
| `occurredAt` | timestamp | Root span start. ISO 8601 in the API. Cursor field. |
| `expireAt` | timestamp | `occurredAt` + 30 days. Firestore deletes the trace within a day after that (the policy is in `firestore.indexes.json`). |
| `name` | string | Root span name, e.g. `POST /getPlaceContent` |
| `route` | string | The route in `functions/src/api.ts`, such as `/streamPlaceContent` or `/mapPins`, or `/writeAhead` for a guide that an admin had written |
| `status` | `"ok"` \| `"error"` | `error` if the root failed or returned 5xx |
| `statusCode` | number | HTTP status sent (SSE failures are still 200 with `status: "error"`) |
| `durationMs` | number | From the request arriving to the last step ending. Writing the trace comes after that and isn't included. |
| `uid` | string \| null | Firebase uid, `"deleted"` after account deletion. Null when the caller was refused before sign-in was checked, and always null for a guide that an admin had written and on the routes that say where someone is (see [Privacy](#privacy)). |
| `requestId` | string \| null | Joins to `usage_events.requestId` (guide cache misses and every trip planner reply) |
| `placeId`, `cache`, `tier`, `model` | | Copied from the spans for easy filtering |
| `spanCount`, `errorCount` | number | |
| `milestones` | object \| null | When each thing a person waits for was sent, in ms from the start: `firstWordsMs`, `photosMs`, `firstAudioMs` (listening can start), `guideMs` (all the text). Null where it never came. The whole field is null when none of them came, for example on other routes, after a refusal, or when someone read along (`cache` is `along`). It's missing in traces from before release 2.1.0. |
| `service` | `{ name, revision, release }` | `revision` is the Cloud Run revision (`K_REVISION`). `release` is `RELEASE` in `tracing.ts`, raised with every change meant to affect speed, so before and after can be compared. Missing before December 25, 2026. |
| `spans` | array | See below |

Each span: `spanId`, `parentSpanId`, `name`, `kind` (`server`/`client`/`internal`), `step`, `depth`
(0 = root, 1 = pipeline step), `startOffsetMs` (from the root start), `durationMs`, `status`
(`ok`/`error`/`unset`), `statusMessage`, `attributes`, `events` (`name`, `offsetMs`, `attributes`).

## Privacy

Recorded: the uid, place id, models, token and character counts, timings, HTTP status codes and
error messages (of a database error only its kind, like `5 NOT_FOUND`, because the rest names the
document, and with it a person or a place). **Not** recorded:

* prompt or completion text, narration script, place names (opt-in content capture in the GenAI
  conventions stays off);
* the Google review count used for tiering, because Places terms do not allow storing it;
* URLs' query strings (they can hold names and coordinates), request headers (API keys) and stack
  traces (`exception.stacktrace` is dropped; strings are cut at 300 characters);
* who or where, on the routes the app calls about someone's surroundings. `/knownPlaces`, `/mapPins`,
  `/popularPlaces`, `/searchPlaces`, `/transitRoute`, `/nearbyNow`, `/nearbyGuides`, `/placeEvents`,
  `/walkNearby`, `/walkHighlights` and `/walkReport` are traced with timings and counts only: no uid, place ID,
  coordinates or search text.

`deleteUserData` unlinks a deleted user's traces the same way as usage rows (`uid` becomes
`"deleted"`, also inside the root span's `user.id`) and reports `tracesAnonymized` in the
`account.delete` audit entry. The console mirrors this on sync.

## How long it takes on the phone

A trace ends where the server does. What a person really waits for also has the phone's connection in
it, and a guide that's already on the phone never reaches the server at all. So the app times five
things itself (`Core/Telemetry/Perf.swift`) and sends them to `/timings` (`functions/src/timings.ts`)
when someone leaves it. Each becomes one document in `app_timings`, read through `adminApi GET
/timings` and deleted after 90 days:

| Field | Type | Notes |
|---|---|---|
| `id` | string | Doc id |
| `occurredAt` | timestamp | When the server received it, not when it was measured. Cursor field, so a late report is never missed. |
| `action` | string | `launch_to_pins`: the app opens, and there are places on the map. `tap_to_first_words`, `tap_to_photos`, `tap_to_guide`: a place is tapped, and its guide can be read, has a photo, is complete. `listen_to_sound`: Listen is tapped, and a voice is heard. |
| `durationMs` | number | Whole milliseconds, 10 minutes at most |
| `release` | string | The app's version, such as `2.0` |
| `cache` | `"hit"` \| `"miss"` \| null | Whether the phone had the guide already. For `launch_to_pins`, `hit` means that iOS had already started the app |
| `network` | `"wifi"` \| `"cellular"` \| null | |

Opening the app counts from the moment iOS starts it, before any of its code runs. But iOS also starts it in
the background, for a walking alert for example, and sometimes ahead of time. Then the wait counts from the
moment the app comes to the screen, and has `cache: "hit"`. iOS tells the app about a start ahead of time, but
not about one in the background. So the app takes a start for one of those when ten seconds or more pass until
it comes to the screen. Up to version 2.2, it left both out.

A wait ends once a voice is heard, or once the app has drawn what someone waited for. That's a frame or two
before it's on the screen. Only waits that ended count. Someone who moves on, a guide that fails and a map
without a location leave nothing behind. An app in the simulator sends nothing, because a Mac's times say
nothing about phones. Up to version 2.2 it did.

Nothing says who measured it or where: no uid, no place and no position is stored, and the call isn't
traced. The uid only counts toward a daily cap.

## Cost

One Firestore document write per request (saved guides included), about 5 to 15 KB each. At
World Guide's size this is well inside the free tier. In a flood of requests each server saves at most
120 traces a minute, so nobody can run up a bill that way, and at most 5 a minute of requests without a
good sign-in, which anyone can send. If traffic grows, sample cache hits in `TraceAssembler` before the
sink.

## Turning it on (production)

Nothing to configure: the code is on by default after a deploy.

1. `npm run deploy` in `functions/`. It also sets the policy that deletes traces after 30 days.
2. Open one place in the app, then `GET /traces` on adminApi to see the trace.
   The console keeps its own copy. After 30 days it takes out who asked and for which place, but the
   times stay, so releases can still be compared.

## Trying it locally

```bash
cd functions && cp .secret.local.example .secret.local   # fake keys are fine
npm run build
firebase emulators:start --project demo-wg --only functions,firestore,auth
```

Sign in anonymously against the Auth emulator, call `getPlaceContent`, then
`GET http://127.0.0.1:5001/demo-wg/us-central1/adminApi/traces` with
`Authorization: Bearer <ADMIN_API_KEY from .secret.local>`. With fake provider keys you get a
failed trace (Places 400, model error) that shows the error path end to end.

## Tests

`functions/src/tracing.test.ts` (`npm test`): span nesting and depth, the stored trace shape,
GenAI attributes, rejections vs. errors, SSE failures, attribute hygiene (no stack traces), and how long
a response waits for its trace.

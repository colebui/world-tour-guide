# World Guide — Architecture & System Map

> **This file is the canonical context document.** It explains what the app is, the full
> stack, and **how every component connects**. Paste it into a new chat to give Claude full
> project context cheaply. Companion file: `prompts/place_content_prompt.md` (the LLM
> request/response contract). Status/todo list is at the bottom.

## What it is

An iOS tour-guide app: a Google-Maps-style **MapKit** map shows tour-worthy places around you
and, when you tap one, streams a fun, accurate guide — description, history, stories, fun facts,
photos, and **natural audio narration**. You can get **directions** (walk/drive/transit) and save
places into **to-do lists**. Today it's **tap/search driven**; proactive "auto mode" (narrate as
you walk) is planned (needs a physical device + paid Apple account).

## Tech stack

| Concern | Choice | Notes |
|---|---|---|
| App framework | **SwiftUI** (iOS), bundle `com.cole.WorldGuide` | Synced from `ios-src/` via `scripts/install-ios-files.sh` |
| Map display | **Apple MapKit** | Free tiles; in-app route lines |
| POI data | **Google Places API (New)** | `searchNearby` (attraction-biased) + `searchText` |
| Autocomplete | **MKLocalSearchCompleter** (Apple) | Free, nearby-biased type-ahead |
| Directions | **Apple `MKDirections`** (walk/drive) + **Google Routes API** (transit) | In-app polyline + Apple Maps handoff |
| Location | **Core Location** | When-in-use; recenter button |
| Backend / DB / storage | **Firebase** (Blaze plan) | Firestore + Cloud Functions + Storage |
| Content generation | **Anthropic** (Claude Sonnet 5.6, JSON schema, **streamed**) | Grounded in Wikipedia |
| Fact grounding | **Wikipedia / Wikidata** | Geosearch + name-match → low hallucination |
| Photos | **Wikimedia Commons** | Real licensed images (URLs hot-linked) |
| Text-to-speech | **OpenAI TTS** (standard) / **ElevenLabs** (premium) | Tiered by review count; cached MP3 in Storage |
| Accounts | **Firebase Auth** | Anonymous on first launch; upgrade with Sign in with Apple or email |
| To-do storage | **Firestore** `users/{uid}/lists` | Offline-first via Firestore's on-device cache; old UserDefaults lists imported once |
| Usage limits | **Firestore transactions** (`metering.ts`) | 5 free active days, rate limiter, daily cap on new guides |
| Cost + audit logging | **Firestore** `usage_events`, `audit_log` | Pulled by the admin console through `adminApi` |
| Observability | **OpenTelemetry** (`tracing.ts`) | One trace per guide request → Firestore `traces/` → admin console Performance screen |
| City suggestions | **Google Places** `searchNearby` (on-device key) | Explore tab: one row per interest, ranked by popularity + rating |
| Trip planner | **Anthropic** (Claude Sonnet 5.6, streamed) via `itineraryChat` | Premium chat; grounded in the suggestions the app loaded. See `docs/suggestions-and-itinerary-chat.md` |

## System connection map

```
┌──────────────────────────── iOS App (SwiftUI, ios-src/) ─────────────────────────────┐
│                                                                                       │
│  LocationManager ─┐                                  SearchCompleter (MKLocalSearch)   │
│  (Core Location)  ▼                                          │ suggestions             │
│            ┌────────────┐   pins / search / route / todo     ▼                         │
│            │ MapScreen  │◄────────────► MapViewModel ◄──── PlacesService (Google)       │
│            │ (MapKit)   │                   │  ▲             searchNearby / searchText  │
│            └────────────┘                   │  │                                        │
│              category & saved-bookmark pins │  │ PlaceContent / PartialPlaceContent     │
│                    │ tap                     │  │                                        │
│                    ▼                         │  ├── ContentService ──► (SSE stream) ──┐  │
│            BottomSheetView (peek/40%/full)   │  ├── DirectionsService ─► Google Routes│  │
│             ├─ tabs: Guide/Recent/Explore/Saved │  │   (transit polyline)             │  │
│             ├─ PlaceDetailView (skeletons →  │  └── SpeechService (AVAudioPlayer ─────┼──┼─► cached MP3
│             │   sections, photos, Listen,    │        download+play, AVSpeech fallback)│  │   (Storage)
│             │   Directions menu+ETAs, Save)  │                                        │  │
│             └─ TodoView / TodoListDetailView ─► TodoStore (Firestore, named lists)     │  │
└───────────────────────────────────────────────────────────────────────────────────────┼──┘
                                                  │ HTTPS POST (URLSession)               │ GET mp3
                                                  ▼                                       │
        ┌──────────────── Firebase Cloud Functions (functions/, TypeScript) ─────────────┴───┐
        │  getPlaceContent (JSON)  ·  streamPlaceContent (SSE: partial→partial→complete)      │
        │   0. verify ID token (+ App Check), metering: free trial + rate limit               │
        │   1. Firestore lookup places/{place_id} ──► cache hit returns stored doc ◄────────┐ │
        │   2. miss: daily generation cap; fetchPlaceFacts (Places, server key) → tier      │ │
        │   3.       fetchWikipediaGrounding → Claude (stream, Sonnet 5.6)                   │ │ cache
        │   4.       buildRecord: fetchPhotos (Commons) ∥ generateAndStoreAudio (TTS→Storage)│ │
        │   5.       write places/{place_id} (content+photos+audio_url+tier) ───────────────┘ │
        │   always: one OTel trace → traces/{traceId}; each paid call → usage_events/{id}     │
        └───────┬───────────────┬───────────────┬────────────────┬───────────────┬───────────┘
                ▼               ▼               ▼                ▼               ▼
        Anthropic, OpenAI ElevenLabs      Wikipedia/Wikidata  Wikimedia    Firebase Storage
        (text; std TTS)  (premium TTS)     (grounding)        (photos)     (audio/{id}.mp3)
```

Admin side:

```
World Guide Admin (Next.js + Postgres, github.com/colebui/wg-admin-tool)
   │  every 15 min: GET /users, /usage, /audit, /traces  (Bearer ADMIN_API_KEY, cursor paged)
   │  POST /users/{uid}/reset-trial
   ▼
adminApi (Cloud Function, admin.ts) ──► Firestore users, usage_events, audit_log, traces
```

**Key rule:** the **Anthropic, OpenAI, ElevenLabs, and server-Google keys live only in the backend**
(Functions secrets). The **on-device Google key** is bundle-restricted (Places + Routes). The app
never calls Anthropic/OpenAI/ElevenLabs directly.

## Component responsibilities (current files)

| Component | Responsibility |
|---|---|
| `LocationManager` | `CLLocationManager` wrapper; when-in-use auth, current location |
| `PlacesService` | Google `searchNearby` (attraction `includedTypes`) + `searchText` → `[Place]` |
| `SearchCompleter` | `MKLocalSearchCompleter` type-ahead suggestions, region-biased |
| `ContentService` | Calls `streamPlaceContent` (SSE) → `ContentEvent` stream; `getPlaceContent` fallback |
| `DirectionsService` | Google Routes API transit → decoded `MKPolyline` + summary |
| `SpeechService` | Downloads + plays cached MP3 (`AVAudioPlayer`); `AVSpeechSynthesizer` fallback; mute |
| `TodoStore` | Named to-do lists in Firestore `users/{uid}/lists` (offline-first); reorder, check, save-to-list |
| `AuthService` / `AuthSheet` | Firebase Auth: anonymous account, upgrade with Sign in with Apple or email |
| `SubscriptionService` / `PaywallView` | RevenueCat purchases (written, not set up yet) |
| `MapViewModel` | Nearby/selected/streaming content, route state + ETAs, search, recent; owns `SuggestionsModel` + `ItineraryChatModel` |
| `SuggestionsModel` / `ExploreView` | Explore tab: interest chips (saved on device), a row of popular places per interest for the current or searched city |
| `ItineraryChatModel` / `ItineraryChatView` / `ItineraryChatService` | AI trip planner chat (premium, open during the free trial), streamed from `itineraryChat` |
| `Interest` / `Suggestion` | Interest → Google place types; suggestion + review-weighted ranking |
| `BackendAuth` | Shared Firebase ID token + App Check headers for backend calls |
| `MapScreen` | MapKit map, category/saved pins, route polyline, search bar, locate, peek-detent sheet |
| `BottomSheetView` | Peek bar + tabbed sheet (Guide/Recent/Explore/Saved), mute, auto-narrate; Explore = `ExploreView` |
| `PlaceDetailView` | Renders sections w/ skeletons; actions (Listen, Directions menu+ETAs, Navigate, Save) |
| `TodoView` / `TodoListDetailView` | Lists screen + per-list checkboxes/reorder/add-highlighted |
| `Place` / `PlaceCategory` | POI model + type→pin icon/tint mapping |
| `PlaceContent` / `PartialPlaceContent` | Strict + all-optional (streaming) content models |
| `Shimmer` / `SkeletonBar` | Loading placeholders |
| backend `index.ts` | The two endpoints + `decideTier`/`buildRecord`/`createCompletion` |
| backend `wikipedia.ts` / `photos.ts` / `tts.ts` / `placeDetails.ts` / `prompt.ts` | Grounding / photos / TTS+Storage / review-count / prompt |
| backend `wikimedia.ts` | Shared Wikipedia/Commons client: descriptive User-Agent (required by Wikimedia), one retry on 429, clear errors for block pages |
| backend `usage.ts` / `pricing.ts` | One `usage_events` row (tokens/chars/requests + estimated USD) per paid call; `audit_log` rows for admin actions |
| backend `admin.ts` (`adminApi`) | Key-protected read API the admin console pulls usage, audit, users and traces from; trial reset. See `docs/usage-and-audit.md` |
| backend `auth.ts` / `metering.ts` | ID token + App Check verification; free trial, rate limiter, daily generation cap and daily chat cap in Firestore transactions |
| backend `claude.ts` | The one place Claude is called: request shape, streaming, refusal / cut-off checks, GenAI span, usage row |
| backend `chat.ts` (`itineraryChat`) | Trip planner: validates the conversation, grounds Claude in the app's nearby places, streams the reply (SSE), logs `itinerary_chat` usage + a trace |
| backend `tracing.ts` | OpenTelemetry: a span per pipeline step (GenAI attributes on the Claude call), one `traces/{traceId}` doc per request written before the response. See `docs/tracing.md` |
| backend `revenuecat.ts` | RevenueCat webhook → subscription state on `users/{uid}` |

## Integration contracts

**App → backend** (`URLSession`, with `Authorization: Bearer <Firebase ID token>` and `X-Firebase-AppCheck`)
- `streamPlaceContent` (primary, **SSE**): POST `{ place_id, name, types[], lat, lng, locality }`
  → events `data: {type:"partial", content}` … then `data: {type:"complete", source, content}`.
- `getPlaceContent` (fallback, JSON): same body → `{ source, content }`.
- `itineraryChat` (**SSE**): POST `{ messages[], city, interests[], places[], tz_offset_minutes }`
  → `data: {type:"delta", text}` … `data: {type:"done"}`. 402 = paywall, 429 = rate/daily chat cap.
- `content` schema in `prompts/place_content_prompt.md`, plus `photos[]`, `audio_url`, `tier`,
  `review_count`, `meta{}`.

**App → Google (on-device key)**: `searchNearby` (attraction `includedTypes`) for pins, and per-interest
`searchNearby` (`rankPreference: POPULARITY`, with rating fields) for Explore suggestions;
`searchText` for the search bar; **Routes API** for transit polylines. Apple `MKDirections` does
walk/drive locally (free).

**Backend → providers**: Place Details (server Google key) → `userRatingCount` for the tier, plus the
name, location, types and city the guide is written from (the app's own values are never cached); Wikipedia
extract → Claude (streamed); `photo_queries` → Commons; narration script → OpenAI/ElevenLabs →
Firebase Storage (`audio/{place_id}.mp3`, public).

## Key flows

- **Cache hit:** tap → `streamPlaceContent` → Firestore has doc → one `complete` event (~0.13s).
- **Cache miss:** tier (review count) → Wikipedia → **Claude streamed** (summary ~2–3s, sections
  fill in, skeletons for the rest) → photos + audio in parallel → write cache → `complete`.
- **Tiered TTS:** `userRatingCount > 10000` ⇒ premium (ElevenLabs) else standard (OpenAI); whole
  guide is narrated, chunked under the TTS char limit, MP3 cached in Storage.
- **Directions:** open chooser → compute Walk/Drive (Apple) + Transit (Google) ETAs once, cached →
  pick a mode → draw polyline + minimize sheet; **Navigate** hands off to Apple Maps.

## Data model

```
Firestore  places/{place_id}     # the cache; key = Google place_id
  name, tone, summary, tour_guide_intro, notification_blurb, notify_worthy, richness_score,
  tags, history?, fun_facts?, stories?, details?, significance?, visiting_tips?, confidence,
  photo_queries[], photos[{url,source,attribution,license}],
  audio_url, tier, review_count,
  meta{ prompt_version, model, generated_at, sources[] }

Firestore  users/{uid}                # metering (usedDays, rateBucket, dailyGenerations, dailyChats) + subscription (server-written, user can read)
Firestore  users/{uid}/lists/{id}     # TodoList{ id, name, lastModified, items[TodoItem] } (user-owned)
```
```
Firestore  usage_events/{id}     # one row per paid provider call (server-only)
  uid, occurredAt, provider, model, operation, inputTokens, cachedInputTokens, outputTokens,
  characters, requests, costUsd, priceVersion, requestId, placeId, tier
Firestore  audit_log/{id}        # account.delete / trial.reset / subscription.update (server-only)
  occurredAt, action, actor{type,id,email?}, targetUid, source, details{}
```
Firestore  traces/{traceId}       # one OpenTelemetry trace per guide request (server-only, 30-day TTL)
  occurredAt, route, status, statusCode, durationMs, uid, requestId, placeId, cache, tier, model,
  spans[{spanId, parentSpanId, name, kind, step, depth, startOffsetMs, durationMs, status, attributes, events}]
```
Full contracts: `docs/usage-and-audit.md`, `docs/tracing.md`.
```

`meta.prompt_version`/`model` allow selective regeneration. (Planned Firestore:
`popular_places/{place_id}` for cache-warming.)

## Security / keys

| Key | Location | Restriction |
|---|---|---|
| Anthropic, OpenAI, ElevenLabs | Backend only (Functions secrets) | Never in the app binary |
| Google (server) | Backend secret `GOOGLE_API_KEY` | Places/Routes; for review-count lookup |
| Google (on-device) | `Secrets.swift` (gitignored) | Bundle ID + Places(New)/Routes; sends `X-Ios-Bundle-Identifier` |

Firestore rules let a signed-in user read their own `users/{uid}` doc and read/write only their own `users/{uid}/lists`. Everything else (places cache, usage_events, audit_log, traces) is denied to clients and written by the Functions through the Admin SDK.

## Repo file map

```
world-guide/
  ARCHITECTURE.md                      # this file — canonical context
  SETUP.md                             # account/Xcode setup steps
  prompts/place_content_prompt.md      # LLM request/response contract + JSON schema
  ios-src/                             # canonical Swift sources (edit here, then run installer)
    WorldGuideApp.swift, Secrets.swift (gitignored), Secrets.example.swift
    Models/      Place.swift, PlaceContent.swift, TodoItem.swift, TodoList.swift, TransportMode.swift,
                 Interest.swift
    Services/    LocationManager, PlacesService, ContentService, DirectionsService, AuthService,
                 SearchCompleter, SpeechService, SubscriptionService, TodoStore, BackendAuth,
                 ItineraryChatService .swift
    ViewModels/  MapViewModel, SuggestionsModel, ItineraryChatModel .swift
    Views/       MapScreen, BottomSheetView, PlaceDetailView, TodoView, AuthSheet, PaywallView,
                 Shimmer, ExploreView, ItineraryChatView, Theme .swift
  scripts/install-ios-files.sh         # copies ios-src/ → Xcode target (synchronized folders)
  WorldGuide/                          # generated Xcode project (build target) + Info.plist
  functions/                           # Firebase Cloud Functions (TypeScript)
    src/ index.ts, prompt.ts, wikipedia.ts, photos.ts, tts.ts, placeDetails.ts,
         auth.ts, metering.ts, revenuecat.ts, usage.ts, pricing.ts, admin.ts, tracing.ts,
         wikimedia.ts, chat.ts, usage.test.ts, tracing.test.ts, wikimedia.test.ts, chat.test.ts
  docs/usage-and-audit.md              # usage/cost + audit log contract for the admin console
  docs/tracing.md                      # OpenTelemetry design, attributes, privacy, export path
  docs/suggestions-and-itinerary-chat.md # Explore suggestions + premium trip planner
  docs/demo.gif                        # README demo
  firebase.json, .firebaserc, firestore.rules
```

---

# Status / Todo

### ✅ Built & deployed (verified)
- [x] **Backend**: cache-first `getPlaceContent` + **streaming** `streamPlaceContent` (SSE)
- [x] **MapKit map** + Google Places pins, **biased to attractions** (`includedTypes`)
- [x] **Category pin icons** (monument/museum/religious/park/nature/food/attraction) + **saved bookmark pins**
- [x] **Search bar**: Google `searchText` + **Apple autocomplete**, **"Search this area"**, **locate button**
- [x] **Bottom sheet**: minimized **peek bar** (3 detents) + tabs **Guide / Recent / Explore / Saved**
- [x] **Streaming guide** with **shimmer skeleton** placeholders (text fills in as generated)
- [x] **Wikipedia grounding** + **Wikimedia photos** (carousel w/ attribution)
- [x] **Tiered TTS**: review-count → premium **ElevenLabs** / standard **OpenAI**, **whole-guide** narration, cached MP3 in Storage
- [x] **Audio playback** via `AVAudioPlayer` (download+cache), on-device-voice fallback, **mute / unmute-plays**
- [x] **Directions**: Walk/Drive (Apple) + **Transit (Google Routes)**, **per-mode ETAs**, in-app route line, **Navigate** handoff, minimize-on-select
- [x] **To-do lists** (Firestore, offline-first): named, reorderable lists + items, checkboxes, save-to-list prompt, add-highlighted
- [x] **Auth**: anonymous Firebase account, upgrade with Sign in with Apple or email; account deletion
- [x] **Usage limits**: 5 free active days, rate limiter, daily generation cap (server-side)
- [x] **Per-user cost logging + audit log**: `usage_events`, `audit_log`, `adminApi` (deployed 2026-12-03)
- [x] **City suggestions + AI trip planner** (Dec 2026): Explore tab rows by interest; premium `itineraryChat` (see `docs/suggestions-and-itinerary-chat.md`)
- [x] **OpenTelemetry tracing**: a span per pipeline step with GenAI attributes, `traces/{traceId}` (30-day TTL), `adminApi GET /traces` (deployed 2026-12-03; see `docs/tracing.md`)

### 🔜 Planned / not yet built
- [ ] **Auto mode** — geofencing + push notifications (needs physical iPhone + paid Apple Developer acct)
- [ ] **Premium TEXT model** — currently `PREMIUM_MODEL` = the standard model, Claude Sonnet 5.6 (premium upgrades voice only); pick a bigger model
- [ ] **Analytics + cache warming** (`popular_places`, pre-generate hot spots)
- [ ] **Cost guardrails** — budget alerts (rate limit and daily cap already exist); watch **ElevenLabs free tier (~10k chars/mo)**
- [ ] **Offline / image re-hosting** — optionally store photo bytes in Storage (currently hot-link Commons)
- [ ] **Subscriptions** — RevenueCat code + webhook written; RevenueCat account not set up, purchases off
- [ ] **Enforce App Check** — currently monitor-only (`APP_CHECK_ENFORCED = false` in `auth.ts`)

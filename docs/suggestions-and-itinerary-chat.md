# City suggestions and the AI trip planner

Two features, added December 2026, that help a traveler decide what to do in a city:

1. **Suggestions** (Explore tab, free): the traveler picks what they're into (sightseeing, food,
   drinks, coffee, walks & outdoors, museums, activities, nightlife, shopping) and gets one row of
   popular places per interest for the city they're in.
2. **Trip planner** (World Guide Plus, also open during the free trial): a chat where the traveler
   asks for an itinerary in their own words ("half a day, lots of walking, ending with drinks") and
   gets a timed route built from real places nearby.

## How it works

```
Explore tab (ExploreView)
  ├─ interest chips  ──► SuggestionsModel.selected (saved in UserDefaults "exploreInterests")
  ├─ one row per interest ◄── PlacesService.suggestions(for:)  ── Google searchNearby (phone key)
  │                            rankPreference POPULARITY, 4 km, re-ranked by review-weighted rating
  └─ "Plan my day with AI" ──► ItineraryChatView ──► ItineraryChatService ──► itineraryChat (SSE)
                                  sends: the conversation, city, interests,       │ auth + metering
                                  and the suggestions already loaded (≤ 40)       │ Claude (streamed)
                                                                                  ▼ usage_events + trace
```

### Which city

`SuggestionsModel.center` is the traveler's location. Searching a city on the map (a result that
is an area, like "Rome") moves Explore there, so people can plan before they arrive; a "My
location" button brings it back. Moving less than 2.5 km keeps the current rows. The city name
comes from MapKit reverse geocoding.

### Suggestions

* One Google **Nearby Search (New)** call per selected interest, 20 results ranked by
  popularity within 4 km, then re-ranked on the phone by a Bayesian rating
  (`(rating × reviews + 4.2 × 50) / (reviews + 50)`) so a 4.9 with 8 reviews doesn't beat a 4.6
  with 20,000. The top 10 are shown.
* Interest → place types live in `Models/Interest.swift`. If Google rejects a type (HTTP 400; they
  occasionally rename types) the row retries with `fallbackTypes`, which are long-standing ones.
* Rows are cached per city (on a ~1 km grid) for the app session: switching tabs or toggling an
  interest back on costs nothing.
* **Cost:** asking for `rating` and `userRatingCount` bills these calls as *Nearby Search
  Enterprise*. With the default four interests that's four calls each time a new city is opened.
  These run on the phone with the on-device key, so they are **not** in `usage_events` (same as
  map pins and search; see `docs/usage-and-audit.md`).
* Tapping a card opens that place's guide, drops its pin and moves the map to it.

### Trip planner (`itineraryChat`)

`POST` with the usual `Authorization: Bearer <Firebase ID token>` and `X-Firebase-AppCheck` headers:

```json
{
  "messages": [{ "role": "user", "content": "Plan my afternoon" }],
  "city": "Lisbon, Portugal",
  "interests": ["sightseeing", "drinks"],
  "places": [{ "name": "Belém Tower", "kind": "Historical Landmark", "rating": 4.6 }],
  "tz_offset_minutes": 0
}
```

Reply: Server-Sent Events, `{"type":"delta","text":"…"}` repeated, then `{"type":"done"}`, or
`{"type":"error"}` if the model call fails after the stream started.

* **Grounding.** The app sends the suggestions it already loaded (plus map pins), so the backend
  needs no extra Google calls. The prompt tells the model to prefer those places, only add famous
  ones it is sure exist, and never state opening hours or prices as fact. Local time (from
  `tz_offset_minutes`) is included so "plan the rest of my day" works.
* **Limits.** Last 16 turns, 2,000 characters per message, 16,000 total (oldest turns dropped);
  40 places; 4,000 output tokens per reply, thinking included (the prompt
  asks for about 250 words). Client-sent `system` turns are dropped. Place names are
  passed as data, and the prompt says to ignore instructions inside them.
* **Model.** Claude Sonnet 5.6 (`CHAT_MODEL` in `functions/src/chat.ts`), low effort, streamed.
* **Logging.** Each reply writes one `usage_events` row per model with `operation: "itinerary_chat"` and one
  OpenTelemetry trace with route `/itineraryChat` (auth, metering and LLM spans, GenAI attributes,
  no prompt or reply text). The console's spend and Performance screens pick both up.

### Premium gating

RevenueCat isn't set up yet, so nobody can subscribe. The planner reuses the existing metering in
`functions/src/metering.ts` instead of adding a payments check:

| Who | Planner |
|---|---|
| Subscriber (`users/{uid}.subscription.active`) | Yes, up to 150 messages a day |
| Free trial, days left | Yes, up to 15 messages a day; using it spends that day's free-day token like opening a guide |
| Free trial used up | 402 `free_limit_reached`: the Explore card shows a lock and opens the paywall |

The 10-per-minute rate limiter applies to everyone. The daily count lives in
`users/{uid}.dailyChats {date, count}`.

To make the planner **subscribers-only** once purchases work, set `CHAT_REQUIRES_SUBSCRIPTION =
true` in `metering.ts` and deploy. Trial users then get 402 `premium_required`, which the app
already treats as "show the paywall".

## Files

| File | What |
|---|---|
| `functions/src/chat.ts` | `itineraryChat` endpoint, request validation, prompt |
| `functions/src/chat.test.ts` | Validation and prompt tests |
| `functions/src/metering.ts` | `isChat` flag: daily chat cap, optional subscribers-only gate |
| `ios-src/Models/Interest.swift` | Interests, their Google place types, `Suggestion` + ranking |
| `ios-src/Services/PlacesService.swift` | `suggestions(for:)` |
| `ios-src/Services/ItineraryChatService.swift` | SSE client; derives its URL from `backendStreamURL` |
| `ios-src/Services/BackendAuth.swift` | Shared ID token + App Check headers |
| `ios-src/ViewModels/SuggestionsModel.swift` | City, selected interests, rows, cache |
| `ios-src/ViewModels/ItineraryChatModel.swift` | Conversation state, streaming, errors |
| `ios-src/Views/ExploreView.swift` | The Explore tab |
| `ios-src/Views/ItineraryChatView.swift` | The planner screen |
| `ios-src/Views/Theme.swift` | Brand violet, gradient and press style from the shared UI guide |

## Setup

No new secrets. The app finds the chat function by swapping the function name in
`Secrets.backendStreamURL` (`streamplacecontent` → `itinerarychat`), which works for both Cloud
Functions URL styles. Deploy the backend with `firebase deploy --only functions` so
`itineraryChat` exists.

## Ideas for later

* "Save this plan" into a to-do list (the places are already known to the app).
* Photos on suggestion cards (Places photos are billed separately).
* Make the chat reply structured (a list of stops) so stops can be tapped and drawn as a route.

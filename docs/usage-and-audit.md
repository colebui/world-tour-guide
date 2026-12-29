# Usage, cost and audit logging

The backend records **what every user costs** and **every admin-relevant action**, so the separate
admin console can show a per-user spending dashboard and an audit trail. This page is the contract
between the two. Code: `usage.ts`, `pricing.ts`, `budget.ts`, `tokens.ts`, `plans.ts`, `purses.ts`, `tokenRoutes.ts`,
`audit.ts` and `admin.ts` in `functions/src/`, `trending/admin.ts` for the hot meter and local events, `risk/` for the risk
score, and `journeys.ts` for the steps people take in the app.

```
iOS app ──► api, lookAround (Cloud Functions) ──► Anthropic, OpenAI, ElevenLabs, Google
                    │  one row per paid call                     │
                    ▼                                            │
          Firestore usage_events/{id}  ◄─────────────────────────┤
          Firestore spend/{YYYY-MM}    ◄── what really has to be paid, added up for the spending ceilings
          Firestore token_months/{YYYY-MM}_{uid}  ◄── what each account used in a month, new or there already
          Firestore token_purses/{id}  ◄── how many tokens each person has used of those they got or bought
          Firestore audit_log/{id}     ◄── account deletion, purchases, trial resets, token limits,
                    │                      hidden events, guides written ahead, points for the risk score,
                    │                      spending ceilings
          Firestore risk/{uid}         ◄── what each account's risk score goes by
          Firestore alert_stats/{day}  ◄── Walk mode's anonymous totals
          Firestore journeys/{id}      ◄── the steps people take in the app, without who it was
          Firestore hot_places, local_events, job_runs  ◄── hot meter and local events
                    │
                    ▼  GET /usage, /audit, /users, /tokens, /budget, /journeys, /hot…  (Bearer ADMIN_API_KEY)
              adminApi (Cloud Function)
                    │  pulled on a schedule, upserted by id
                    ▼
          Admin console (Next.js + Postgres)
```

## What gets logged

A row is written only when the backend actually calls a paid provider. Cache hits cost nothing and write
nothing here. They are counted in [someone's month](#tokens).

| When | provider | model | operation | Billed by |
|---|---|---|---|---|
| Guide text generated (cache miss) | `anthropic` | `claude-sonnet-5-6` | `place_content` | `inputTokens`, `cachedInputTokens`, `outputTokens` (two rows per guide: the beginning and the rest) |
| Guide text generated: looking the place up on the web for its pop culture | `anthropic` | `claude-haiku-5-5` | `place_content` | Tokens, as above |
| Narration, standard tier | `openai` | `tts-1-hd` | `tts` | `characters` (one row per guide; `requests` = chunks) |
| Narration, premium tier | `elevenlabs` | `eleven_multilingual_v2` | `tts` | `characters` |
| Review-count lookup for tiering | `google` | `places-details-enterprise` | `place_details` | `requests` |
| Trip planner reply (itinerary chat) | `anthropic` | `claude-sonnet-5-6` | `itinerary_chat` | `inputTokens`, `cachedInputTokens`, `outputTokens` (one row per reply and model; `placeId` and `tier` are null) |
| Map: more places, after a tap | `google` | `places-nearby-pro` | `map_pins` | `requests` |
| Discover: more places with ratings, after a tap | `google` | `places-nearby-enterprise` | `popular_places` | `requests` |
| Walk mode: food and the like around a walker who picked that | `google` | `places-nearby-enterprise` | `walk_nearby` | `requests` |
| Search by name | `google` | `places-text-search-pro` | `place_search` | `requests` |
| Transit directions | `google` | `routes-essentials` | `transit_route` | `requests` |
| Hot meter: finding places in recent articles, and why readers rose | `anthropic` | `claude-sonnet-5-6` | `trend_discovery` | Tokens, as above. One row per turn and model |
| Hot meter: counting who else wrote about a place | `anthropic` | `claude-haiku-5-5` | `trend_discovery` | Tokens, as above |
| Local events: what's on in an area for one day or for weeks, and everything at one venue | `anthropic` | `claude-sonnet-5-6` | `event_discovery` | Tokens, as above |
| Local events: weekly nights in an area | `anthropic` | `claude-haiku-5-5` | `event_discovery` | Tokens, as above |
| The web searches in those four and for guides | `anthropic` | `web-search` | same as the tokens | `requests` (searches) |
| Matching a venue's name to its Google place ID | `google` | `places-text-search-pro` | `place_match` | `requests` |
| Facts and website of one venue, before looking up its events | `google` | `places-details-enterprise` | `place_details` | `requests` |

The well-known places that the map, Discover and Walk mode start with leave no row, because finding them costs nothing.

Only guides have a `tier`. Map pins, searches and routes also have a null `placeId`. App version 2.0 and older
ask Google for those themselves, so their calls don't show up here. The hot meter and local events are looked
up once for everybody, so their rows have the uid `"system"`. So do Walk mode's, because a row has a time, and
with a name it would say when someone was out walking. So do those of a guide that was written
[ahead of time](#admin-api), before anyone asked. The console counts these in the total and leaves them out of
the per-person list.

Not logged, on purpose: **Wikipedia, Wikipedia page views and Wikimedia Commons** calls, which are free,
and **Apple's** maps, walking and driving directions, which are free too and never reach the backend.

All calls made for one guide generation share a `requestId`, so the console can show "this guide cost $0.031"
as well as per-call rows. A guide whose text a batch [wrote ahead](#admin-api) has no `place_content` row,
only the lookup and the narration. So a new guide is a `requestId` with a `place_content` or a `tts` row. What
the batch itself cost isn't logged here. Its import hands that in, and `GET /guides/batches` has it.

When Claude Sonnet declines a request, another model answers instead. Anthropic bills both, so there is a
row for each model. Claude Haiku has no stand-in, so then that search failed. A reply that broke off has
a row too, with its tokens and searches estimated from what had arrived.

## `usage_events/{id}`

| Field | Type | Notes |
|---|---|---|
| `id` | string | UUID, same as the doc id. Use it to dedupe. |
| `uid` | string | Firebase Auth uid, `"deleted"` after the user deletes their account, or `"system"` for background lookups, "Look it up", Walk mode and guides that an admin had written. |
| `occurredAt` | timestamp | Server time of the call. ISO 8601 string in the API. |
| `provider` | `"anthropic"` \| `"openai"` \| `"elevenlabs"` \| `"google"` | |
| `model` | string | See table above. |
| `operation` | string | See table above. New ones get added, so show an unknown one as it is. |
| `inputTokens` | number | Includes cached tokens. 0 for non-LLM calls. |
| `cachedInputTokens` | number | Subset of `inputTokens` billed at the cached rate. |
| `outputTokens` | number | |
| `characters` | number | TTS characters sent. 0 otherwise. |
| `requests` | number | Provider calls this row covers (TTS chunks, Places requests). |
| `costUsd` | number | Estimate at call time, 6 decimal places. |
| `priceVersion` | string | Date of the price table used, e.g. `"2026-12-24"`. |
| `requestId` | string | Groups the calls of one guide generation. |
| `placeId` | string \| null | Google place id the call was for. |
| `tier` | `"standard"` \| `"premium"` \| null | Null on the review-count lookup (it decides the tier). |
| `anonymizedAt` | timestamp | Only present after an account delete. |

### How cost is estimated

`functions/src/pricing.ts` holds list prices, read 2026-12-03 (Claude 2026-12-25, Google and web search
2026-12-24):

| Model | Price |
|---|---|
| `claude-sonnet-5-6` | $2.00 / 1M input, $0.10 / 1M cached input, $10.00 / 1M output ([Anthropic](https://platform.claude.com/docs/en/about-claude/pricing)) |
| `claude-haiku-5-5` | $0.10 / 1M input, $0.01 / 1M cached input, $0.50 / 1M output. Five times as much for a request that reads more than 100,000 tokens, cached ones included |
| `claude-sonnet-5-5`, `claude-sonnet-5` | As `claude-sonnet-5-6`, except that `claude-sonnet-5` charges $0.20 for cached input. Used only when Anthropic retries a declined request |
| `gpt-4o` (rows before the December 2026 switch) | $2.50 / 1M input, $1.25 / 1M cached input, $10.00 / 1M output ([OpenAI](https://developers.openai.com/api/docs/pricing)) |
| `tts-1-hd` | $30.00 / 1M characters ([OpenAI](https://developers.openai.com/api/docs/pricing)) |
| `eleven_multilingual_v2` | $0.08 / 1K characters ([ElevenLabs](https://elevenlabs.io/pricing/api)) |
| `places-details-enterprise` | $20.00 / 1K requests, 1,000 a month free ([Google](https://developers.google.com/maps/billing-and-pricing/pricing)) |
| `places-nearby-pro`, `places-text-search-pro` | $32.00 / 1K requests, 5,000 a month free each |
| `places-nearby-enterprise` | $35.00 / 1K requests, 1,000 a month free |
| `routes-essentials` | $5.00 / 1K requests, 10,000 a month free |
| `web-search` | $10.00 / 1K searches, on top of the tokens ([Anthropic](https://platform.claude.com/docs/en/about-claude/pricing)) |

These are estimates. They ignore Google's free calls each month (the [spending ceilings](#spending-ceilings)
don't) and ElevenLabs plan credits, so they lean high. Input that Claude saves to its cache costs 25% extra,
which is in `costUsd` but not in a field of its own. When a price changes, edit the table **and** bump
`PRICE_VERSION`; old rows keep their original `costUsd` and can be re-priced from their token and character
counts.

## Spending ceilings

The backend adds up what it spends in `spend/{YYYY-MM}`, separately for `ai` (Claude, narration) and
`google`, per UTC day and month. Once a ceiling is reached, new paid work gets 503 `budget_reached`
until the next day or month; guides that are already written still open. The ceilings are $20 a day
and $200 a month for each, unless `functions/.env` says otherwise (see `functions/.env.example`).
The hot meter and local events count toward them, and have a smaller daily budget of their own inside
them (`trending/budget.ts`).

This is meant to be real money, so Google's free calls each month are counted here as $0. The rows in
`usage_events` have the list price for them, so their sum can be higher.

Two shares keep one person with a script from using up the money for everyone else (`gate.ts`):

* Requests that can't show they come from the real app, because they have no valid App Check token, are
  refused from half of a ceiling on. The rest is left for the app.
* One network can use half of a day's ceiling within 24 hours, at list prices. After that it gets 429
  `network_limit`. Each server counts this in its own memory, and no address is stored.

The audit log gets a `budget.warning` at 50% and at 80%, and a `budget.reached` at 100%, once per ceiling
and period. `GET /budget` returns where each one stands right now:

```json
{
  "date": "2026-12-24",
  "ai":     { "day": { "spentUsd": 1.27, "limitUsd": 20 }, "month": { "spentUsd": 14.6, "limitUsd": 200 } },
  "google": { "day": { "spentUsd": 0.9, "limitUsd": 20 }, "month": { "spentUsd": 6.1, "limitUsd": 200 } }
}
```

## Tokens

What each person uses is counted in tokens, one for each cent that something costs on average. How many they get goes
by their plan, and they can buy more. Once they are used up, new work gets 429 `monthly_limit_reached` until there are
new ones. The rules are in [section 9 of the design doc](DESIGN.md#tokens), and the code is in `functions/src/`:
`plans.ts` says what everyone gets, `purses.ts` keeps what's left, and `tokens.ts` counts.

**Where someone stands** is `tokens` in each row of `/users`. Accounts of [one
person](DESIGN.md#one-person-several-accounts) have the same numbers there, except for a paid month, which only the
accounts with the subscription have. So don't add them up.

| Field | Type | Notes |
|---|---|---|
| `plan` | `"free"` \| `"plus"` \| `"pro"` | |
| `used`, `limit` | number | Of this month's tokens. What counts is the tokens, or the real cost in cents if that is more |
| `extra` | number | What's left of the tokens to start with and of bought ones. They never expire |
| `resetsAt` | string | When the month is over. For a paid month that's the day of the next payment, otherwise the 1st, in UTC |

`GET /token-prices` returns what everything takes, what comes with each plan and what there is to buy:

```json
{
  "version": "2026-12-29",
  "usdPerToken": 0.01,
  "startTokens": 250,
  "actions": [
    { "action": "guide", "label": "New guide", "tokens": 17, "usd": 0.17, "basis": "Text and web search 7 cents, voice 9, Google up to 2." }
  ],
  "plans": [{ "plan": "plus", "name": "World Guide Plus", "tokens": 400, "usd": 4.99 }],
  "packs": [{ "product": "worldguide.tokens.500", "name": "500 tokens", "tokens": 500, "usd": 6.99 }]
}
```

`usd` is what an action costs us, and what a plan or a pack costs in the App Store.

| `action` | Tokens | What it is |
|---|---|---|
| `guide`, `famous_guide` | 17, 38 | A new guide |
| `ready_guide`, `famous_ready_guide` | 11, 29 | A new guide whose text a batch had written |
| `venue_search` | 12 | "Look it up" at one venue |
| `trip_plan` | 1 | A reply from the trip planner |
| `map_pins`, `popular_places`, `place_search`, `transit_route`, `walk_nearby` | 3, 4, 3, 1, 4 a request | Google's calls. With a plan, none while the month's free ones last |

When a price changes, bump `TOKEN_PRICES_VERSION`. Months keep the tokens they were counted with.

**TokenMonth object** from `/tokens`, one for each account and calendar month in which it did something. It says what
the tokens went to, and nothing about limits, because a paid month begins on another day:

| Field | Type | Notes |
|---|---|---|
| `uid`, `month` | string | `month` is `"2026-12"`. The document's id is `2026-12_{uid}` |
| `used` | number | The tokens, or the real cost in cents if that is more |
| `costUsd` | number | What was made for them really cost, also when it failed. Google's free calls count as $0, so it can be less than their `usage_events` add up to. It can also be more, because it includes venues and Walk mode, whose rows belong to `"system"` |
| `savedUsd` | number | What it would have cost to make the things that were there already |
| `days` | `{ [date]: tokens }` | Without `venue_search` and `walk_nearby`, see below. So it can add up to less than `used` |
| `actions` | `{ [action]: { new, saved, tokens, costUsd, savedUsd } }` | The same for each kind of thing. `new` is how many were made, `saved` how many were there already |
| `limitReachedAt` | string \| null | When something was first refused this month, because there were too few tokens for it |
| `updatedAt` | string | When something was last made for them, apart from those two. The 1st of the month when nothing was |

A guide that is written already, or is being written for someone else, counts as `saved` each time it's opened, also
when it was on the phone before the tap.

No month says which place or area something was for. For venues and Walk mode there is no day either: the rows of
those searches have a time and no name, and with the day here one could tell whose they are.

**Set someone's limit** with `/users/{uid}/token-limit`. Body: `{ "actor": { "id": "<admin id>", "email": "<admin
email>" }, "limitUsd": 40, "reason": "optional" }`. It takes the place of what their plan gives them each month, from
0 to 1,000 dollars, and `null` gives them that again. Extra tokens stay as they are. It holds from the next request
on, for all accounts of the same person.

## Risk score

How much each account looks like a bot, or like someone who gets around the limits, from 0 to 100. What counts is in
[section 9 of the design doc](DESIGN.md#risk-score), and the code is in `functions/src/risk/`. For now nothing
happens because of a score. It's only there to be looked at.

`GET /risk` returns everyone who asked for a guide or a trip plan in the last four weeks, whoever did last first, and
the rules that the scores were worked out with. The numbers here are made up:

```json
{
  "accounts": [{
    "uid": "…", "seenAt": "2026-12-26T18:04:00.000Z",
    "score": 12, "level": "none",
    "reasons": [{ "sign": "burst", "points": 12, "text": "9 new guides within an hour", "on": "2026-12-26" }],
    "highest": { "score": 12, "level": "none", "reasons": [], "on": "2026-12-26" }
  }],
  "rules": {
    "points": { "burst": { "5": 7, "9": 12 }, "regular": { "60": -3 } },
    "most": { "behavior": 50 },
    "levels": { "check": 40, "block": 70, "review": 95 },
    "blockNeeds": 20
  },
  "nextCursor": null
}
```

| Field | Notes |
|---|---|
| `score`, `level`, `reasons` | As of now. `level` is `none`, `check`, `block` or `review`: what the score would lead to |
| `reasons` | Most points first. `text` says what was found, in English and without a name, a place or an address. `on` is the day it goes by, in UTC, or null when it isn't about one day. `sign` can be a new one, so show an unknown one with its text |
| `highest` | The same for the day with the highest score of the last four weeks |
| `rules.points` | For each sign, from which number on it gives how many points. The highest number that is reached counts. Below zero, it takes points away |
| `rules.most` | The most points that all signs of one kind give together |
| `rules.levels` | From which score on each level begins |
| `rules.blockNeeds` | An account with fewer points than that for what it does never gets past `check`, and neither does one that pays |

The points of the reasons can add up to more than the score, because of `most` and because it ends at 0 and 100.

**Set the rules** with `/risk/rules`. Body: `{ "actor": { "id": "<admin id>", "email": "<admin email>" }, "rules":
{ … }, "reason": "optional" }`, with all of the rules, in the format above. A sign that isn't in `points` counts for
nothing. Until there are rules, `/risk` returns no accounts, and null for `rules`. **The real ones don't belong in this
repository,** because whoever knows them can stay just below.

## `audit_log/{id}`

| Field | Type | Notes |
|---|---|---|
| `id` | string | Same as the doc id: a UUID, or `budget-…` for a spending ceiling. |
| `occurredAt` | timestamp | ISO 8601 string in the API. |
| `action` | string | See the next table. New ones get added, so show an unknown one as it is. |
| `actor` | `{ type: "user" \| "admin" \| "system", id, email? }` | Who did it. |
| `targetUid` | string | The user it was done to. Missing when it isn't about a user. |
| `source` | `"app"` \| `"admin_api"` \| `"revenuecat"` \| `"backend"` | Where it came from. |
| `details` | object | Per action, below. |

| Action | Written by | `actor` | `details` |
|---|---|---|---|
| `account.delete` | `deleteUserData` (in-app Delete account) | the user | `listsDeleted`, `usageRowsAnonymized`, `tracesAnonymized` |
| `trial.reset` | `adminApi` `POST /users/{uid}/reset-trial` | the console admin | `previousUsedDays`, `reason` |
| `trial.deny` | `/appStoreAccount`, when a new guest had their free days before, with an account that is deleted now | `system` / `backend` | none |
| `tokens.limit` | `adminApi` `POST /users/{uid}/token-limit` | the console admin | `limitUsd`, `previousLimitUsd` (null for what their plan gives them), `reason` |
| `tokens.buy`, `tokens.refund` | `revenuecatWebhook`, when someone bought a pack, or got their money back for one | `system` / `revenuecat` | `productId`, `tokens`, `store`, `environment` |
| `subscription.update` | `revenuecatWebhook` | `system` / `revenuecat` | `eventType`, `active`, `productId`, `store`, `environment` |
| `guide.write` | `adminApi` `POST /guides` | the console admin | `placeId`, `replacing` (whether it already had a guide), `tier`, `narrated`, `characters`, `credits` |
| `guide.prepare` | `adminApi` `POST /guides/prepare` | the console admin | `count` |
| `guide.batch` | `adminApi` `POST /guides/batches` | the console admin | `batch`, `count`, `costUsd` |
| `risk.rules` | `adminApi` `POST /risk/rules` | the console admin | `rules`, `reason` |
| `event.hide`, `event.unhide` | `adminApi` `POST /local-events/{id}/hide` | the console admin | `eventId`, `placeId`, `title`, `reason` |
| `budget.warning`, `budget.reached` | the backend, at 50% and 80%, and at 100% of a ceiling | `system` / `backend` | `purse` (`"ai"` or `"google"`), `period` (`"day"` or `"month"`), `percent`, `spentUsd`, `limitUsd` |

A trial reset done by hand in the Firebase console (the old way) is **not** audited, and the days come back
from the person's other accounts. Use the API or the admin console instead.

## Account deletion

When a user deletes their account, everything under `users/{uid}` is deleted, then their months in
`token_months`, their tokens in `token_purses` unless the person has another account, what their risk score goes by and
[their steps in the app](funnels.md), if the app says with `journey` which ones they are. Their login goes last, if the app
asked for that with `deleteLogin: true` (older builds delete it themselves afterwards).
Their `usage_events` rows are kept but unlinked: `uid` becomes `"deleted"` and `anonymizedAt` is set.
Totals stay correct and nothing points back to the person. Their traces are unlinked the same way.
The `account.delete` audit row keeps the old uid as a record that the deletion happened. If a rewrite
fails, the delete still succeeds and the audit row shows `usageRowsAnonymized: -1` or
`tracesAnonymized: -1` so it can be redone.

A guide or a trip plan that was still being written at that moment unlinks its own rows and trace when
it's done. A phone's sign-in token also stays valid for up to an hour. To unlink the rows of a call made
with it after the deletion, repeat the rewrite for the uid in the audit row. Only `/appStoreAccount`, which
would tie the account to its person again, asks Firebase first whether the account still exists.

The console only pulls new rows, so it will not see the rewrite. **When the console syncs an
`account.delete` audit event it must do the same to its own copy**: set `uid` to `"deleted"` on that
user's usage rows and traces, and drop the user's months, risk score, email, name and `person`.

## Admin API

`adminApi` is one HTTPS Cloud Function. Every request needs `Authorization: Bearer <ADMIN_API_KEY>`. Errors
are JSON `{ error, message }` with 400, 401, 404 or 500. A 500 and an unknown path have no `message`.
`POST /guides` can also answer 409, 429, 502 or 503, and `POST /guides/find` 502 or 503.

| Method and path | Returns |
|---|---|
| `GET /usage?cursor=&limit=` | `{ events: UsageEvent[], nextCursor: string \| null }`, oldest first |
| `GET /audit?cursor=&limit=` | `{ events: AuditEvent[], nextCursor: string \| null }`, oldest first |
| `GET /users?cursor=&limit=` | `{ users: User[], nextCursor: string \| null }`, by uid |
| `GET /traces?cursor=&limit=` | `{ events: Trace[], nextCursor: string \| null }`, oldest first. OpenTelemetry traces, see [tracing.md](tracing.md) |
| `GET /timings?cursor=&limit=` | `{ events: Timing[], nextCursor: string \| null }`, oldest first. How long things took on phones, see [tracing.md](tracing.md#how-long-it-takes-on-the-phone) |
| `GET /journeys?cursor=&limit=` | `{ events: Report[], nextCursor: string \| null }`, oldest first. What people do in the app, step by step, see [funnels.md](funnels.md#what-the-backend-keeps) |
| `GET /alert-stats?cursor=&limit=` | `{ days: AlertDay[], nextCursor: string \| null }`, oldest first |
| `GET /budget` | Spent and allowed so far, see [Spending ceilings](#spending-ceilings) |
| `GET /tokens?cursor=&limit=` | `{ months: TokenMonth[], nextCursor: string \| null }`, by month and then by uid, see [Tokens](#tokens) |
| `GET /token-prices` | What everything takes, and what comes with each plan and pack, see [Tokens](#tokens) |
| `GET /risk` | `{ accounts: Risk[], rules, nextCursor: null }`, see [Risk score](#risk-score) |
| `GET /jobs?cursor=&limit=` | `{ events: JobRun[], nextCursor: string \| null }`, oldest first |
| `GET /hot?cursor=&limit=` | `{ places: HotPlace[], nextCursor: string \| null }`, by id |
| `GET /local-events?cursor=&limit=` | `{ events: LocalEvent[], nextCursor: string \| null }`, by id |
| `GET /guides/batches` | `{ batches: GuideBatch[], nextCursor: null }`, oldest first |
| `POST /users/{uid}/reset-trial` | `{ ok: true, previousUsedDays }` and an audit row |
| `POST /users/{uid}/token-limit` | `{ ok: true, limitUsd, previousLimitUsd }` and an audit row |
| `POST /risk/rules` | `{ ok: true }` and an audit row |
| `POST /local-events/{id}/hide` | `{ ok: true, hidden }` and an audit row |
| `POST /guides/find` | `{ place_id, name, address, famous, saved }` |
| `POST /guides` | `{ name, tier, narrated, characters, credits, guide }` and an audit row |
| `POST /guides/prepare` | `{ saved }` and an audit row |
| `POST /guides/batches` | `{ ok: true }` and an audit row |

`limit` defaults to 200 and is capped at 500 (100 for `/users`).

**Syncing.** Store the last `nextCursor` you got per collection. Call again with it until
`nextCursor` is `null`, then on the next run start from the last non-null cursor you stored. Rows are
immutable apart from the anonymize rewrite above, and re-reading is safe because `id` is stable.

Traces and background lookups are sorted by when they started, but written when they end, which can be
minutes later. So don't store a cursor whose last row is less than ten minutes old, or the slow ones are
never read. The same rule covers `/journeys`: a report says only on which day it came, by having the coming midnight
(UTC) as its time. So today's are read again on every sync, and nothing is lost.

Six lists work differently, because their rows change in place:

* `/hot` and `/local-events` hold what is stored now. Read them from the start on every sync, and delete rows
  that are gone. A row can stay for about a day after its `expiresAt`, so leave those out.
* `/guides/batches` is short. Read all of it on every sync.
* `/risk` holds the last four weeks, up to 2,000 accounts. Read all of it on every sync, and delete rows that are
  gone. Someone's score can change without a request of theirs: what they did gets older, and rules change.
* `/tokens` has the id of a month as its cursor (`2026-12_{uid}`, not included in the answer). A month alone works
  too: `cursor=2026-11` starts with the first one of November. Read the current month again on every sync, and the
  one before it as well for a day, because work that began before midnight counts there.
* `/alert-stats` has a day as its cursor (`YYYY-MM-DD`, not included in the answer). The latest days are
  still filling up, so read again from two days back.

**User object** from `/users`: `uid`, `email`, `displayName`, `providers` (e.g. `["apple.com"]`),
`isAnonymous`, `authDeleted` (true if the Auth account is gone), `plan` (`"free"` or `"subscriber"`),
`usedDays`, `person`, `createdAt`, `lastSignInAt`. Emails and names are real; the console masks them with
`***` in the UI. `person` is the same for all accounts that came with one Apple Account, a hash of 64 characters,
and `null` when we don't know. Those accounts share their free days, so all of them have the same `usedDays`. For
someone who had them with an account that is deleted now, those are five days in January 2000, because nobody knows
any more which ones they were.

**AlertDay object** from `/alert-stats`, Walk mode's totals for everyone together. Code:
`functions/src/walk.ts`. There is no uid, place or location in it. `day` is in UTC.

| Field | Type | Notes |
|---|---|---|
| `day`, `updatedAt` | string | |
| `usersOn` | number | Phones that reported that day |
| `sessions`, `minutesOn` | number | Times Walk mode was turned on, and for how long |
| `sent`, `opened` | `{ favorite, popular, hot, event }` | Alerts, by the reason they were sent |
| `muted` | number | Times someone chose "Don't suggest this again" |
| `ended` | `{ user, timer }` | Who turned Walk mode off |
| `settings` | object | How many phones use each choice of distance, frequency, quiet hours, auto-off and alert kinds |

**HotPlace object** from `/hot`: `id`, `placeId`, `name`, `city`, `category`, `score` (0 to 100), `level`
(`none`, `warming_up`, `hot`, `on_fire`), `trend` (`{ weekPct, monthPct }`, Wikipedia readers), `reasons`
(short texts, strongest first), `signals` (`{ source, label, value }`), `sourceName`, `sourceUrl`,
`computedAt`, `firstSeenAt`, `expiresAt`. The score is as of `computedAt`. For the app, the backend works it
out again in every `/nearbyNow` answer.

**LocalEvent object** from `/local-events`: `id`, `placeId`, `placeName`, `city`, `title`, `category`,
`recurrence` (`{ kind: "weekly", weekday, startTime, endTime }` with 0 for Sunday, or `{ kind: "once", date,
startTime, endTime }`), `timeZone`, `source`, `sourceName`, `sourceUrl`, `confidence` (0 to 1),
`firstSeenAt`, `lastVerifiedAt`, `expiresAt`, `hidden`. Times are local to the venue. Something that runs for
days or weeks, such as an exhibition, is `once` too. It also has `lastDate`, its last day, and `weekdays` when
a page names the days it is open. Without `weekdays` it is open every day, or no page said. Either kind can
have `notOn`, a list of dates when it is off although the rest says otherwise, such as January 7. A weekly
night is also off on December 24, 25 and 31 and January 1, whether `notOn` names them or not, unless `listedOn`
has that date. `listedOn` holds the dates for which a page lists the night, and one of those four only when it's
the venue's own page. Whether something is on that day follows `isOn()` in
[`recurrence.ts`](../functions/src/trending/recurrence.ts). The app also leaves out a weekly night when a special
one takes its place that evening, such as a Christmas quiz, and then gives that one the usual time when its page
has none. That is `withoutKnownDates()` in [`localEvents.ts`](../functions/src/trending/localEvents.ts).

**JobRun object** from `/jobs`, one for each part of a background lookup (`area`, `sights`, `articles`,
`publishers`, `karaoke`, `trivia`, `nights`, `events`) and for each "Look it up" search (`venue_events`):
`id`, `job`, `occurredAt`, `durationMs`, `ok`, `itemsRead`, `itemsWritten`, `costUsd`, `error`, `expiresAt`.
`costUsd` is what Claude's search cost, for a failed one as far as that is known. The same money is in
`usage_events`, so don't add the two up.

**Hide an event** body: `{ "actor": { "id": "<admin id>", "email": "<admin email>" }, "hidden": true, "reason":
"optional" }`. `false` shows it again. The backend stops sending it right away, and later lookups leave it
hidden. A phone that already has it shows it until it asks again, which can take 15 minutes or more.

**Write a guide ahead of time**, so a place opens at once for its first visitor too. First find it with
`{ "query": "Eiffel Tower, Paris" }` and check the answer: Google can know one sight under several IDs, and
only a `famous` one (over 10,000 reviews) gets the ElevenLabs voice. Then send
`{ "actor": { "id": "<admin id>" }, "place_id", "name" }` to `/guides`, one place at a time. It takes up to a
minute and costs what any new guide costs. If a batch has written a text for the place already (see below),
that one is used, and only the narration is new. It counts toward the same
[spending ceilings](#spending-ceilings), and is refused once half of one is used, like every request without a
valid App Check token. A place that already has a guide answers 409, unless you add `"replace": true`. Then
readers keep the old guide until all of the new one is ready, narration included, and the old one is kept in
the collection `guides_replaced`. A text from a batch isn't used up: with `"replace": true` the new guide gets
the same one again, with a new narration. To get other words, hand in a new text about the article first (see
below). `credits` is what ElevenLabs says it charged. Code: `functions/src/writeAhead.ts`.

**Hand in texts that a batch wrote** ([how to make them](../functions/batch/README.md)) with
`/guides/prepare`, up to 100 at once. Body: `{ "actor": { "id": "<admin id>" }, "guides": [{ "title", "reply",
"pages", "model", "promptVersion" }] }`. `title` is the name of the Wikipedia article, `reply` is what Claude
wrote, labels included, and `pages` are the web pages that its part about pop culture refers to by number. If
one of the texts isn't a whole guide, the answer is a 400 that says which one and why, and nothing is saved. A
text about the same article is replaced. This costs nothing. The texts wait in `prepared_guides`, and each is
used when somebody is the first to open its place. Code: `functions/src/prepared.ts`.

**What a batch made and cost** goes to `/guides/batches` after its texts, because its scripts ask Claude
themselves and `usage_events` has nothing about it. Body: `{ "actor": { "id": "<admin id>" }, "batch": GuideBatch }`.
The import sends it by itself. The same `id` again replaces what was there. A GuideBatch has:

| Field | Type | Notes |
|---|---|---|
| `id` | string | The name of the folder it was made in, such as `world-guide-batch` |
| `startedAt`, `endedAt` | string | When its first and its last guide was written |
| `guides` | number | Texts that were handed in |
| `leftOut` | number | Whole guides that weren't handed in, such as one about an organization |
| `failed` | number | Replies that were paid for and can't be used |
| `costUsd` | number | All of it, with looking places up on the web and what failed |
| `model`, `promptVersion` | string | |
| `cities` | `{ city, guides }[]` | How many of `guides` are in which city, the most first |

**Reset trial** body: `{ "actor": { "id": "<admin id>", "email": "<admin email>" }, "reason": "optional" }`.
`actor.id` is required so every reset is attributable. It sets `usedDays` to `[]`, for all accounts of the same
person, and fills their extra tokens up to 250.

```bash
FN=https://<region>-<project>.cloudfunctions.net/adminApi
curl -s -H "Authorization: Bearer $ADMIN_API_KEY" "$FN/usage?limit=50"
curl -s -X POST -H "Authorization: Bearer $ADMIN_API_KEY" -H "Content-Type: application/json" \
  -d '{"actor":{"id":"cole","email":"***"},"reason":"demo"}' "$FN/users/<uid>/reset-trial"
```

## Security

* All of these collections are server-only. `firestore.rules` denies all client reads and writes; only
  the Functions (Admin SDK) touch them.
* `ADMIN_API_KEY` is a Functions secret. The console keeps it server-side and never sends it to a
  browser. Rotate it with `firebase functions:secrets:set ADMIN_API_KEY` and redeploy.
* The key is compared as a SHA-256 digest in constant time.
* Logging never blocks or fails a user request: a failed write is logged and dropped.

## Turning it on (production)

The first version went live on 2026-12-03, and the one that this page describes on 2026-12-25. When something
here isn't live yet, [section 2 of the design doc](DESIGN.md#2-status) says so. To set it up on another
Firebase project:

1. `firebase functions:secrets:set ADMIN_API_KEY` with a long random value
   (`openssl rand -base64 32`). Give the same value to the admin console.
2. `npm run deploy` in `functions/` (the functions, the database and storage rules, and the database's
   expiry settings).
3. Open one uncached place in the app, then `GET /usage` to see its rows.

`usage_events`, `spend`, `audit_log` and `alert_stats` are kept for good, and `token_months` until the account is
deleted. `risk`, `traces`, `job_runs`, `app_timings`, `journeys`, `hot_places`, `local_events` and the months in
`token_purses` expire through the policies in `firestore.indexes.json`.

## Tests

`npm test` in `functions/` builds the backend and runs the tests that need nothing else: cost maths, the
event shape the console expects, cursor round-trips and limit clamping are in `src/usage.test.ts`, token
prices and months in `src/tokens.test.ts`, plans and packs in `src/plans.test.ts`, the risk score in `src/risk/`, and Walk mode's totals in
`src/walk.test.ts`. `npm run test:emulator` also runs the ones that need a database and sign-in: the ceilings,
tokens and purchases, the admin API, account deletion, the hot meter and local events.

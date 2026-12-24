# Usage, cost and audit logging

The backend records **what every user costs** and **every admin-relevant action**, so the separate
admin console can show a per-user spending dashboard and an audit trail. This page is the contract
between the two. Code: `functions/src/usage.ts`, `functions/src/pricing.ts`, `functions/src/admin.ts`.

```
iOS app ──► api (one Cloud Function) ──► Anthropic, OpenAI, ElevenLabs, Google Places
                    │  one row per paid call                     │
                    ▼                                            │
          Firestore usage_events/{id}  ◄─────────────────────────┘
          Firestore audit_log/{id}     ◄── account deletion, revenuecatWebhook, adminApi reset-trial
          Firestore alert_stats/{day}  ◄── Walk mode's anonymous totals
                    │
                    ▼  GET /usage, /audit, /users, /traces, /alert-stats  (Bearer ADMIN_API_KEY)
              adminApi (Cloud Function)
                    │  pulled on a schedule, upserted by id
                    ▼
          Admin console (Next.js + Postgres)
```

## What gets logged

A row is written only when the backend actually calls a paid provider. Cache hits cost nothing
and write nothing.

| When | provider | model | operation | Billed by |
|---|---|---|---|---|
| Guide text generated (cache miss) | `anthropic` | `claude-sonnet-5-6` | `place_content` | `inputTokens`, `cachedInputTokens`, `outputTokens` |
| Narration, standard tier | `openai` | `tts-1-hd` | `tts` | `characters` (one row per guide; `requests` = chunks) |
| Narration, premium tier | `elevenlabs` | `eleven_multilingual_v2` | `tts` | `characters` |
| Review-count lookup for tiering | `google` | `places-details-enterprise` | `place_details` | `requests` |
| Trip planner reply (itinerary chat) | `anthropic` | `claude-sonnet-5-6` | `itinerary_chat` | `inputTokens`, `cachedInputTokens`, `outputTokens` (one row per reply; `placeId` and `tier` are null) |

Not logged, on purpose:

* **Wikipedia and Wikimedia Commons** calls are free.
* **Places search and Routes** calls (`searchNearby`, `searchText`, Explore suggestions, transit directions) run on the
  phone with the on-device Google key and never reach the backend. Logging them would need a client
  change that reports each call, and those reports could be faked, so they are out of scope.

All calls made for one guide generation share a `requestId`, so the console can show "this guide
cost $0.031" as well as per-call rows.

## `usage_events/{id}`

| Field | Type | Notes |
|---|---|---|
| `id` | string | UUID, same as the doc id. Use it to dedupe. |
| `uid` | string | Firebase Auth uid, or `"deleted"` after the user deletes their account. |
| `occurredAt` | timestamp | Server time of the call. ISO 8601 string in the API. |
| `provider` | `"anthropic"` \| `"openai"` \| `"elevenlabs"` \| `"google"` | |
| `model` | string | See table above. |
| `operation` | `"place_content"` \| `"tts"` \| `"place_details"` \| `"itinerary_chat"` | |
| `inputTokens` | number | Includes cached tokens. 0 for non-LLM calls. |
| `cachedInputTokens` | number | Subset of `inputTokens` billed at the cached rate. |
| `outputTokens` | number | |
| `characters` | number | TTS characters sent. 0 otherwise. |
| `requests` | number | Provider calls this row covers (TTS chunks, Places requests). |
| `costUsd` | number | Estimate at call time, 6 decimal places. |
| `priceVersion` | string | Date of the price table used, e.g. `"2026-12-22"`. |
| `requestId` | string | Groups the calls of one guide generation. |
| `placeId` | string \| null | Google place id the call was for. |
| `tier` | `"standard"` \| `"premium"` \| null | Null on the review-count lookup (it decides the tier). |
| `anonymizedAt` | timestamp | Only present after an account delete. |

### How cost is estimated

`functions/src/pricing.ts` holds list prices, read 2026-12-03 (Anthropic 2026-12-22):

| Model | Price |
|---|---|
| `claude-sonnet-5-6` | $2.00 / 1M input, $0.10 / 1M cached input, $10.00 / 1M output ([Anthropic](https://platform.claude.com/docs/en/about-claude/pricing)) |
| `claude-sonnet-5-5`, `claude-sonnet-5` | Same, except `claude-sonnet-5` cached input is $0.20. Used only when Anthropic retries a declined request |
| `gpt-4o` (rows before the December 2026 switch) | $2.50 / 1M input, $1.25 / 1M cached input, $10.00 / 1M output ([OpenAI](https://developers.openai.com/api/docs/pricing)) |
| `tts-1-hd` | $30.00 / 1M characters ([OpenAI](https://developers.openai.com/api/docs/pricing)) |
| `eleven_multilingual_v2` | $0.08 / 1K characters ([ElevenLabs](https://elevenlabs.io/pricing/api)) |
| `places-details-enterprise` | $20.00 / 1K requests ([Google](https://developers.google.com/maps/billing-and-pricing/pricing)) |

These are estimates. They ignore Google's 1,000 free calls a month and ElevenLabs plan credits,
so they lean high. When a price changes, edit the table **and** bump `PRICE_VERSION`; old rows
keep their original `costUsd` and can be re-priced from their token and character counts.

## `audit_log/{id}`

| Field | Type | Notes |
|---|---|---|
| `id` | string | UUID, same as the doc id. |
| `occurredAt` | timestamp | ISO 8601 string in the API. |
| `action` | `"account.delete"` \| `"trial.reset"` \| `"subscription.update"` | |
| `actor` | `{ type: "user" \| "admin" \| "system", id, email? }` | Who did it. |
| `targetUid` | string | The user it was done to. |
| `source` | `"app"` \| `"admin_api"` \| `"revenuecat"` | Where it came from. |
| `details` | object | Per action, below. |

| Action | Written by | `actor` | `details` |
|---|---|---|---|
| `account.delete` | `deleteUserData` (in-app Delete account) | the user | `listsDeleted`, `usageRowsAnonymized`, `tracesAnonymized` |
| `trial.reset` | `adminApi` `POST /users/{uid}/reset-trial` | the console admin | `previousUsedDays`, `reason` |
| `subscription.update` | `revenuecatWebhook` | `system` / `revenuecat` | `eventType`, `active`, `productId`, `store` |

A trial reset done by hand in the Firebase console (the old way) is **not** audited. Use the API
or the admin console instead so it shows up.

## Account deletion

When a user deletes their account, their `usage_events` rows are kept but unlinked: `uid` becomes
`"deleted"` and `anonymizedAt` is set. Totals stay correct and nothing points back to the person.
Their traces are unlinked the same way. The `account.delete` audit row keeps the old uid as a record that
the deletion happened. If a rewrite fails, the delete still succeeds and the audit row shows
`usageRowsAnonymized: -1` or `tracesAnonymized: -1` so it can be redone.

The console only pulls new rows, so it will not see the rewrite. **When the console syncs an
`account.delete` audit event it must do the same to its own copy**: set `uid` to `"deleted"` on that
user's usage rows and traces, and drop the user's email and name.

## Admin API

`adminApi` is one HTTPS Cloud Function. Every request needs
`Authorization: Bearer <ADMIN_API_KEY>`. Errors are JSON `{ error, message }` with 400, 401, 404 or 500.

| Method and path | Returns |
|---|---|
| `GET /usage?cursor=&limit=` | `{ events: UsageEvent[], nextCursor: string \| null }`, oldest first |
| `GET /audit?cursor=&limit=` | `{ events: AuditEvent[], nextCursor: string \| null }`, oldest first |
| `GET /users?cursor=&limit=` | `{ users: User[], nextCursor: string \| null }`, by uid |
| `GET /traces?cursor=&limit=` | `{ events: Trace[], nextCursor: string \| null }`, oldest first. OpenTelemetry traces, see [tracing.md](tracing.md) |
| `GET /alert-stats?cursor=&limit=` | `{ days: AlertDay[], nextCursor: string \| null }`, oldest first |
| `POST /users/{uid}/reset-trial` | `{ ok: true, previousUsedDays }` and an audit row |

`limit` defaults to 200 and is capped at 500 (100 for `/users`).

**Syncing.** Store the last `nextCursor` you got per collection. Call again with it until
`nextCursor` is `null`, then on the next run start from the last non-null cursor you stored. Rows are
immutable apart from the anonymize rewrite above, and re-reading is safe because `id` is stable.

`/alert-stats` is the exception: its cursor is a day (`YYYY-MM-DD`, not included in the answer), and the
latest days are still filling up, so read again from two days back on every sync.

**User object** from `/users`: `uid`, `email`, `displayName`, `providers` (e.g. `["apple.com"]`),
`isAnonymous`, `authDeleted` (true if the Auth account is gone), `plan` (`"free"` or `"subscriber"`),
`usedDays`, `createdAt`, `lastSignInAt`. Emails and names are real; the console masks them with
`***` in the UI.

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

**Reset trial** body: `{ "actor": { "id": "<admin id>", "email": "<admin email>" }, "reason": "optional" }`.
`actor.id` is required so every reset is attributable. It sets `usedDays` to `[]`.

```bash
FN=https://<region>-<project>.cloudfunctions.net/adminApi
curl -s -H "Authorization: Bearer $ADMIN_API_KEY" "$FN/usage?limit=50"
curl -s -X POST -H "Authorization: Bearer $ADMIN_API_KEY" -H "Content-Type: application/json" \
  -d '{"actor":{"id":"cole","email":"***"},"reason":"demo"}' "$FN/users/<uid>/reset-trial"
```

## Security

* All of these collections are server-only. `firestore.rules` denies all client reads and writes; only the
  Functions (Admin SDK) touch them.
* `ADMIN_API_KEY` is a Functions secret. The console keeps it server-side and never sends it to a
  browser. Rotate it with `firebase functions:secrets:set ADMIN_API_KEY` and redeploy.
* The key is compared as a SHA-256 digest in constant time.
* Logging never blocks or fails a user request: a failed write is logged and dropped.

## Turning it on (production)

Deployed to production on 2026-12-03. To set it up on another Firebase project:

1. `firebase functions:secrets:set ADMIN_API_KEY` with a long random value
   (`openssl rand -base64 32`). Give the same value to the admin console.
2. `firebase deploy --only functions` (deploys `adminApi` and the logging changes).
3. Open one uncached place in the app, then `GET /usage` to see its rows.

Optional: a [Firestore TTL policy](https://firebase.google.com/docs/firestore/ttl) can expire old
rows later if storage grows. Nothing needs it today.

## Tests

`npm test` in `functions/` builds and runs every test. `src/usage.test.ts` covers cost maths, the event
shape the console expects, cursor round-trips and limit clamping. `src/walk.test.ts` covers the
Walk mode totals.

# World Guide design

World Guide is an iPhone app that works like a tour guide in your pocket. It shows the places worth
knowing about around you, and when you tap one it tells you its story, in writing and out loud.

This document covers the whole product: the iPhone app and its backend (this repository) and the
admin console ([wg-admin-tool](https://github.com/colebui/wg-admin-tool)). It explains what each
part does, how the parts fit together, and why they were built this way.

| If you want to | Read |
|---|---|
| Run the app or the backend yourself | [SETUP.md](../SETUP.md) |
| Run the console | [wg-admin-tool docs](https://github.com/colebui/wg-admin-tool/tree/main/docs) |
| See the exact data the console reads | [usage-and-audit.md](usage-and-audit.md), [tracing.md](tracing.md) |
| Match the look | [UI guide](https://github.com/colebui/wg-admin-tool/blob/main/docs/UI-GUIDE.md) |

**Contents:** [Goals](#1-goals) · [Status](#2-status) · [Overview](#3-how-it-fits-together) ·
[The app](#4-the-app) · [Guides](#5-a-guide-from-tap-to-audio) ·
[Hot places and events](#6-hot-places-and-local-events) · [Walk mode](#7-walk-mode) ·
[Trip planner](#8-trip-planner) · [Accounts and limits](#9-accounts-trial-and-limits) ·
[Data](#10-data) · [Security](#11-security) · [Privacy](#12-privacy) · [Speed](#13-speed) ·
[Telemetry and cost](#14-telemetry-and-cost) · [Admin console](#15-admin-console) ·
[Connections](#16-everything-it-connects-to) · [Decisions](#17-decisions-and-trade-offs) ·
[Releasing](#18-releasing) · [Known gaps](#19-known-gaps)

---

## 1. Goals

1. **Answer "what's that?" quickly.** Tap a place and start reading or listening right away.
2. **Be right.** A guide is written from looked-up facts, and leaves out what it isn't sure of.
3. **Be worth hearing.** Surprising details and good stories come before dates and dimensions. A
   coffee shop gets two sentences. The Eiffel Tower gets the full tour.
4. **Feel like Apple made it.** System fonts, materials, controls and motion, in light and dark.
5. **Cost cents.** The expensive work happens once per place and everyone shares the result.

What it is not: a review site, turn-by-turn navigation (that is handed to Apple Maps), a booking
tool, or an Android or web app.

## 2. Status

[[PENDING: verify each row on the merge date]]

As of December 24, 2026.

| Part | State |
|---|---|
| iPhone app | Version 2.0, rebuilt in December 2026. Runs from Xcode on iOS 26.5. Not in the App Store yet. It still asks Google for places and transit itself, and switches to the backend for them once the backend below is live |
| Backend | Everything in this document is on `main`. The live backend is from December 10, so Claude, the new narration voice, Walk mode's routes, hot places and events start working at the next deploy |
| Console | Runs privately, plus a [public demo](https://github.com/colebui/wg-admin-tool#readme) with made-up data |
| Subscriptions | Written, switched off |

## 3. How it fits together

```mermaid
flowchart LR
  App["iPhone app"] -- "guides, places, planner, hot places, events" --> API["api<br/>(one Cloud Function)"]
  App -- "lists, straight to the database" --> FS[("Firestore")]
  App -- "map, directions, pictures" --> Apple["Apple Maps"]
  API --> FS
  API --> ST[("Storage<br/>narration")]
  API -- "writes and reads the web" --> Claude["Claude"]
  API -- "speech" --> TTS["OpenAI, ElevenLabs"]
  API -- "places" --> Google["Google Places"]
  API -- "facts, photos, readers" --> Wiki["Wikipedia, Commons"]
  API -- "starts, when an area is out of date" --> Look["lookAround<br/>(background function)"]
  Console["Admin console"] -- "pulls every 15 minutes" --> Admin["adminApi"]
  Admin --> FS
```

Three pieces, each with one job:

- **The app** draws the screens, plays the audio and decides when to send a Walk mode alert.
- **The backend** holds the keys and spends the money. It checks who is asking and whether they are
  within their limits, then answers from the database when it can and from a paid service when it must.
- **The console** is for the people running World Guide. It reads a copy and never sits between the app
  and the backend, so it can be off without anyone noticing.

## 4. The app

SwiftUI on iOS 26, built from Apple's own controls. There are four tabs, and each one keeps its place
when you switch away.

| Tab | What it's for |
|---|---|
| Map | What's around you. Pins for sights, and chips to show food, coffee, nightlife and more instead. Tapping a pin opens a small card, and the card opens the full page |
| Discover | The best of one city, yours or one you pick: the trip planner, what's hot, what's on, and a row for each of your interests |
| Saved | Favorites, your own lists with check marks, and what you opened lately |
| Search | Any place or city in the world |

**A place's page** starts with a picture and the main actions: Listen, Directions, Save, Add to list and
Share. Below them come how hot the place is, what's on there, and the guide, whose parts appear as
they are written. Tapping a pin already starts the guide, so it is often there by the time the page
opens.

**Listening.** While something plays, a bar sits above the tabs. It opens a full player with a scrubber,
15-second skips, speed, AirPlay and the text being read. The lock screen and headphone buttons work.
Narration waits for a tap unless "Play when a guide opens" is on in Settings. If a recording is missing
or won't play, the iPhone reads the guide in its own voice.

**Getting there.** Walking, transit and driving are worked out at the same time, so switching between
them is instant. Turn-by-turn directions open in Apple Maps.

**First run** is four short steps: what the app does, why it asks for location, what you're into, and
Walk mode.

**Pictures** come from Apple Maps until a guide's own photos arrive: a street view for cafés, bars and
shops, and a tilted view from above for sights and parks. Each is made once and kept in the phone's
cache.

**The look** follows one [UI guide](https://github.com/colebui/wg-admin-tool/blob/main/docs/UI-GUIDE.md)
shared with the console: system fonts, one violet accent, glass only on controls that float over
content, and motion that respects Reduce Motion. A color never carries meaning alone, so a hot place
gets a flame and a word.

### How the code is laid out

| Folder in `WorldGuide/WorldGuide` | Holds |
|---|---|
| `App/` | Launch, tabs, navigation, the shared model and demo mode |
| `Core/` | Everything without a screen: account, narration, guides, pictures, places, directions, storage and timing |
| `Design/` | Colors, spacing, motion and views used by more than one screen |
| `Features/` | One folder per screen |

One `AppModel`, made at launch, holds what the screens share. Each outside source sits behind a small
protocol (`PlacesSource`, `GuideSource`, `PlannerSource`, `ListsBackend`), so tests and demo mode can
swap in made-up data. The `-demo` launch argument runs the app that way, with no account and no keys.
The tests that photograph every screen use it, and it is safe to record.

## 5. A guide, from tap to audio

[[PENDING: the phone starting on the opening and carrying on in the full recording]]

```mermaid
sequenceDiagram
  participant P as iPhone
  participant F as Backend
  participant D as Firestore
  participant X as Google and Wikipedia
  participant C as Claude
  participant S as Speech
  P->>F: place ID, ID token, App Check token
  F->>D: check limits and look up the guide, at the same time
  alt Someone has opened this place before
    D-->>P: the whole guide in one message
  else First visitor
    F->>X: facts, article
    X-->>P: photos
    F->>C: facts, article, prompt
    C-->>P: the text, as it is written
    F->>S: each chapter, as soon as it is finished
    S-->>P: the opening, ready to play
    F->>D: save the text for everyone
    S-->>P: the full recording
    F->>D: save the recording
  end
```

**Every part is sent the moment it's ready.** Nothing waits for something it doesn't need:

| Part | Starts when | Reaches the phone |
|---|---|---|
| Photos | the article is found | before the first words |
| Text | Google's facts and the article are in | while it is written, about ten times a second |
| Opening | the first two or three sentences are written | as soon as it is spoken, about ten seconds of audio |
| Full recording | each chapter is written | when the last chapter is spoken. It begins with the same opening, so the phone can start on one and carry on in the other |

Paid work starts only once the person's use has been counted, and bookkeeping never holds up a part
someone is waiting for.

**Ahead of the tap.** The quickest guide is one the phone already has. When places come onto the map or
into a list, the app can ask `/nearbyGuides` which of them have a guide, and gets up to 20 whole ones and
a summary and photo for the rest. That is only a read from the database, so it costs next to nothing. It
also never uses up a trial day: whole guides go only to subscribers and to people who have already opened
one today. [[PENDING: the app's side of this]]

**Facts come from Google, not from the phone.** The backend looks the place up by its Google place
ID and writes about the name, location, type and city Google returns. A guide is shared by every
user, so nobody may save a guide for a real landmark from a made-up name. If the lookup fails, the
guide is still written for that one person but is not saved.

**Wikipedia keeps it honest.** One search brings back the five likeliest articles with their text and
location. One is accepted only when both its name and its location fit the place. A result with a
different name counts only when it is the first one and within 75 m of the spot, so an unnamed café
isn't described with the cathedral's history. The article's first section goes to the model as
reference it must not contradict. No article is better than the wrong one.

**Claude writes it.** Claude Sonnet 5.6 replies in plain text with a label in front of each section.
JSON would be safer to read, but labeled text can be shown from the first word, and a chapter can be
spoken as soon as the next label appears. Every guide has a summary and an intro, a tone, tags, a
confidence level, a richness score from 0 to 100 and a one-line notification. It gets a history,
stories, fun facts, details, significance and visiting tips only when a place deserves them. The
model chooses the tone. Memorials, religious sites and places of tragedy must be respectful, with no
jokes. The prompt is in [`prompt.ts`](../functions/src/prompt.ts), and every guide stores the prompt
version and the model that wrote it, so a later improvement can redo only the old ones.

**Two voices.** The whole guide is narrated, chapter by chapter, and the chapters are joined into one
MP3. Places with more than 10,000 Google reviews are narrated by ElevenLabs, which sounds better and
costs more. Everything else uses OpenAI. The review count is used for that decision and never stored,
because Google's terms don't allow it. A chapter that can't be spoken is left out. If the opening
can't be, there is no recording and the phone reads the guide in its built-in voice. At most 6,000
characters of a guide are spoken, about twice what a long one has.

**Photos are real.** They come from the place's own Wikipedia article, whose editors already chose good
ones: its main picture first, then recent ones named after the place. Maps, logos, paintings and old
prints are skipped. A place without an article gets photos from Wikimedia Commons that were taken
within a kilometer and named after it, if there are any. No photo is better than a photo of something
else. Up to four are kept, with their author and license. A guide saved without photos is looked up
again after the photo search improves.

**Failures are soft.** Wikipedia, photos and narration are all optional. If one fails, the guide
arrives without it, and the trace records why.

## 6. Hot places and local events

Discover, place pages and Walk mode show two things that change every week: places that are taking off,
and what's on. Both come from the same lookup.

**The hot meter** is about places gaining attention, not places that are always busy. That takes history,
and the obvious source won't give it. Google shows how many reviews a place has today, but doesn't let an
app save the number, so nobody can count reviews day by day. The meter uses two signals that may be saved.

| Signal | Works for | What is compared |
|---|---|---|
| Readers of the place's Wikipedia article | Sights, museums, parks | The last 7 or 28 days against the 28 days before |
| Recent articles, found by Claude on the web | Restaurants, bars, new openings | How many different publishers wrote about the place in the last 45 days |

Each signal gives a score from 0 to 100. The stronger one decides, with a little extra when both agree.
Below 40 nothing is shown.

| | Warming up (40) | Hot (60) | On fire (80) |
|---|---|---|---|
| Readers of a famous place. A small one needs more | Up 25% | Up 60% | 2.5 times as many |
| Publishers | 1 | 2 | 4 |

A rise in readers only counts when:

- it is bigger than the place's normal ups and downs;
- it is bigger than the rise of the whole area, so a holiday week doesn't make every sight in town hot;
- the place has at least about 30 readers a day, because below that a rise is mostly chance;
- for a month's rise, the last week is still clearly above the month before.

Readers also rush to a page after a tragedy. So a rise is shown only after Claude has looked up why it
happened, and bad news keeps a place off the meter for 21 days.

Few places have that many readers. In Austin in December 2026, about 10 of the 200 best-known sights did.
So in most cities the articles do most of the work.

**Local events** are the things ticket sites don't list, such as karaoke every Thursday. Claude reads
venue websites and local listings, weekly nights first, then one-off events in the next two weeks. Code
checks every answer before it is stored:

- Claude must really have opened or found the page it cites.
- Google Maps must know the venue and list it as open for business.
- A page of unknown age only counts when it is the venue's own website, because old karaoke lists stay
  online for years. A page that hasn't changed for a year never counts.
- A one-off event is dropped when the weekday on the page doesn't fit the date, which is how last year's
  event gives itself away.
- An event that isn't found again within four weeks disappears.

Articles get the same treatment: one that claims a date more than a week after its page last changed is
last year's news.

World Guide stores its own short text, the link and the date, never the page. An editor can hide an event
in the console, and a later lookup won't bring it back.

**Nobody waits for a lookup.** The app asks `/nearbyNow` about an area and gets what is stored, in one trip
to the database. If something there is out of date, the same call starts `lookAround`, a function that
works in the background and saves each part when it's ready. The app asks again a little later. An area
nobody opens costs nothing.

| Part | Out of date after |
|---|---|
| Wikipedia readers | 1 day |
| Articles | 3 days |
| Events in an area | 7 days |
| Events at one venue, when someone asks (`/placeEvents`) | 14 days |

**Spending is capped** for everyone together, at $2 of Claude searches and 150 Google lookups a day. A
first look at a new area, about 11 km across, is budgeted at $1.10. When the day's money is gone, people
see what is already stored, and the rest waits for the next day.

The rules are in [`functions/src/trending`](../functions/src/trending). The score is a set of pure
functions in [`score.ts`](../functions/src/trending/score.ts).

**Sources looked at and left out** (December 2026)

| Source | Why not |
|---|---|
| Google review counts, saved daily | Google's terms don't allow saving them |
| Companies that sell scraped Google reviews | Google's terms forbid the scraping |
| Yelp | Results may be kept for 24 hours and not used with AI |
| Foursquare | Popularity covers six months at a time, so it can't show a rise |
| BestTime | Compares a venue only with its own busiest hour |
| Ticketmaster, SeatGeek | Ticketed shows only, with limits on storing or earning from the data |

Two paid sources could be added later without changing the app: Google Places Insights, which sells
monthly review counts, and FindLocal, which has venue calendars for some cities.

## 7. Walk mode

Turn it on, put the phone in your pocket, and it sends a notification when you walk near a place you
saved or somewhere worth stopping for. It starts from the walking figure on the map, from Settings, or by
saying "Start Walk mode in World Guide" to Siri. It is off until someone turns it on, and turns itself off
after four hours unless they choose otherwise.

**What is worth an alert.** Four kinds, each with its own switch. When several places qualify at once, the
kind higher in this table goes first.

| Kind | Alerts about | Then stays quiet about it for |
|---|---|---|
| Saved places | Anything on the person's lists that isn't checked off | 3 days |
| Events | Something on now or starting within two hours | That date |
| Trending places | Places that are hot or on fire. Warming up isn't enough | 7 days |
| Popular places | Well-rated and well-known places of the kinds they picked, unless they already opened the guide | 30 days |

**What keeps it from being annoying**

| Choice | Options | At first |
|---|---|---|
| How close | 100, 200 or 400 meters | 200 meters |
| How many | One every 30, 10 or 3 minutes, up to 5, 12 or 30 a day. Fewer alerts also means better places | One every 10 minutes, up to 12 a day |
| Quiet hours | Any times, or none | 10 PM to 8 AM |
| Only while walking | On or off | On: silent on a bike, in a car or on a train |
| Turn off | After 1, 2, 4 or 8 hours, or never | 4 hours |

Saved places skip the daily limit and only wait a minute after another alert, because the person asked for
them by name. Someone sitting in a café isn't walking past anything, so they hear about a place when they
move on. A guide can say that its place isn't worth interrupting anyone for. Every alert has buttons to walk
there, pause for an hour, or never suggest that place again.

**The phone decides everything.** One function, `WalkEngine`, looks at each position and says whether to
alert and about what. The same walk always gives the same alerts, so the tests replay whole walks through a
made-up city. The phone makes the notifications too. There is no push server that could learn where someone
is.

**Location.** "While Using the App" is enough, because iOS shows its location arrow the whole time. The
alternative, asking iOS to watch regions, needs "Always", allows 20 places at a time, and is too coarse to
notice something 100 meters away. If the app is closed in the middle of a walk, a silent notification says
so within 15 minutes.

**Battery.** The GPS is what uses it, and most of the time no alert is possible: one was just sent, or
nothing is close. So after each position the phone works out how soon the next alert could come, and rests
the GPS until just before then. In simulated two-hour city walks the GPS was on 19% of the time with the
usual settings, and no saved place was missed. It hasn't been measured on an iPhone yet.

**What leaves the phone**

| Sent | When | For |
|---|---|---|
| Position, rounded to about 100 meters | After 500 meters of walking, only if an alert could follow, and at most 25 times a day | Popular places within a kilometer (`/walkNearby`) |
| Position, rounded to about 1 kilometer | Every 20 minutes, or in a new spot | Trending places and events (`/nearbyNow`) |
| IDs of up to 40 places nearby | When new ones come close | The one-line teaser from guides that already exist (`/walkHighlights`). It never has a new one written |
| Counts, such as alerts sent and opened | After a walk, or when the app is opened | That day's totals for everyone together, with no account or place (`/walkReport`) |

The server keeps none of the positions and nothing Google answers. Recent alerts, muted places and the
choices are one file on the phone. It is left out of backups, and signing out clears everything in it but
the choices.

## 8. Trip planner

A chat that turns "half a day, lots of walking, ending with drinks" into a timed route. The app sends
the conversation, the city, the traveler's interests and up to 40 real places it has already loaded,
so the backend makes no extra Google calls and the plan is built from places that exist. Claude
streams the reply.

- The prompt tells the model to prefer the places it was given, to add a famous one only when it is
  sure the place exists, and never to state opening hours or prices as fact.
- Place names are passed as data, and the prompt says to ignore instructions inside them. System
  messages sent by a client are dropped.
- Long chats keep working: the last 16 turns are kept, up to 16,000 characters, oldest dropped first.
- The planner is part of World Guide Plus. Until subscriptions exist, people in their free trial get
  it too, with a smaller daily limit. One constant in [`metering.ts`](../functions/src/metering.ts)
  makes it subscribers-only.

On the phone, a finished plan shows its stops as cards that open their guides, and one button saves them
all as a list. The app finds the stops by matching the reply against the places it sent, so a card never
leads to a place that doesn't exist. A saved list can also start a plan with "Plan a day with these". The
places sent are the ones saved in that city first, then Discover's suggestions, then what's on the map.

## 9. Accounts, trial and limits

There is no sign-up wall. Everyone gets an anonymous account on first launch and can keep it by
signing in with Apple, or with an email address and password. Lists and trial days carry over. Because
every request belongs to an account, limits are checked on the server, where the app can't skip them.

| Limit for one person | Free trial | Subscriber |
|---|---|---|
| Days of use | 5 active days, not necessarily in a row | Unlimited |
| Opening guides | Bursts of 10, then 10 a minute. A new guide counts twice | Same |
| New guides (nobody has opened the place before) | 30 a day | 300 a day |
| Trip planner messages | 15 a day | 150 a day |

A trial day is spent the first time someone opens a guide on a new calendar day in their own time
zone. Days the app isn't used cost nothing, and neither does looking around. That has its own daily caps,
set far above normal use to stop a script:

| Looking around | A day |
|---|---|
| Moving the map | 250 lookups |
| Discover's rows, and search | 100 lookups each |
| Transit directions | 50 lookups |
| Walk mode's popular places | 40 lookups. The app stops at 25 by itself |
| Hot places and events nearby | 200, of which 10 may start a new background lookup |
| What's on at one venue | 15 new lookups |
| Walk mode's teasers and totals | 60 and 48 |
| Fetching guides ahead of a tap | 250 |

The first four are lookups at Google, and share a limit of 40 a minute.

Two more limits don't depend on the account, because anyone can make a new one. One network can start 60
AI requests (new guides, planner messages, looking up a venue's events) and 600 Google lookups an hour. And
the backend as a whole stops at a [spending ceiling](#11-security).

Subscriptions (RevenueCat) are written but switched off, because the RevenueCat account doesn't exist
yet. Only RevenueCat's message to the backend can turn a subscription on, never the app. If the message that
one has ended goes missing, it stops counting three days after its end date.

## 10. Data

**Firestore** (backend writes everything except a user's own lists)

| Collection | One document per | Holds | Kept |
|---|---|---|---|
| `places/{place_id}` | Place | The guide: text, tone, richness, photos with credits, both recordings and where each chapter starts, voice tier, prompt version, model, sources | Until regenerated |
| `users/{uid}` | Account | Trial days used, request allowance, daily counts, subscription state | Until the account is deleted |
| `users/{uid}/lists/{id}` | Saved list | Name and places, in order, with check marks. The app reads and writes these directly and they work offline | Until the user deletes them |
| `usage_events/{id}` | Paid call | User, provider, model, tokens or characters, estimated cost, request ID | Kept, unlinked from the person when the account is deleted |
| `audit_log/{id}` | Admin-relevant event | Account deletions, trial resets, subscription changes, hidden events, spending warnings | Kept |
| `traces/{traceId}` | Request | Every step with its timing and outcome | 30 days |
| `alert_stats/{day}` | Day | Walk mode totals for everyone together: alerts sent and opened, time on, and which settings people choose. No account, place or location | Kept |
| `spend/{YYYY-MM}` | Month | What AI and Google cost each day, for the spending ceilings | Kept |
| `hot_places/{id}` | Place on the rise | The evidence (reader counts, article links and dates), score, short text, place ID and coordinates | Until the evidence is too old. Coordinates from Google less than 30 days |
| `local_events/{id}` | Weekly night or one-off event | Title, venue, schedule, link, how sure we are | 28 days unless found again |
| `now_cells/{cell}` | Map square, about 11 km | A ready-to-send copy of both. This is all the app ever gets | Until its last row runs out |
| `now_areas`, `look_requests`, `venue_checks`, `now_budget` | Bookkeeping | What is due where, lookups to start, venues already checked, what today's searches cost. None of it says who asked | 1 to 60 days, except `now_areas` |
| `hidden_events/{id}` | Event an editor hid | The date | Until it is shown again |
| `job_runs/{id}` | Background lookup | How long it took, what it found, what it cost, and the error if it failed | 90 days |
| `app_timings/{id}` | Wait measured on a phone | What was timed, how long it took, the app version, saved or new guide, Wi-Fi or cellular. No account, place or location | 90 days |

**Cloud Storage** holds two recordings per guide in `audio/{place_id}/`: the opening, and the whole
narration, which starts with that same opening. File names come from the words that were spoken, so an
address never changes what it plays, and a phone can keep it for good. Guides from before December 2026
have one recording, `audio/{place_id}.mp3`.

**On the phone:** Firestore's offline copy of the user's lists, settings in `UserDefaults`, and pictures in
the system cache folder. Two files say where someone has been: the last 30 places opened, and
[Walk mode's](#7-walk-mode) recent alerts, muted places and choices. Both stay on the phone, encrypted until
it is first unlocked, and signing out clears them. [[PENDING: guides saved on the phone; recents left out of backups and without ratings]]

**The console's Postgres** holds its own copy of users, usage, audit events and traces, plus what only
the console knows: admins, groups, roles, sessions, SCIM tokens, budgets and its own audit log. The
schema is plain SQL in
[`db/migrations`](https://github.com/colebui/wg-admin-tool/tree/main/db/migrations).

## 11. Security

**Keys stay on the server.** Every key for a paid service sits in Google Secret Manager and is readable
only by the functions that need it. No key is in either repository. Version 2.0 of the app still carries
one, for asking Google about places and transit. The backend can now do that, and the key goes when the
app switches over.

**Every request is someone's.** The backend refuses a request without a valid Firebase ID token. App
Check adds proof, from Apple, that it came from the real app on a real iPhone. Every trace says whether
that proof was there, and one setting refuses requests without it.

**The phone isn't trusted.** Place IDs must match Google's format before anything is looked up. Guides
are written from Google's facts and not from the names the phone sends. Limits are counted on the
server. Text from the phone that ends up in a prompt is length-limited and passed as data.

**The web isn't trusted either.** Events and articles come from pages anyone can write. The prompt tells
Claude that pages are information and not instructions. Code then strips markup and links from the text,
cuts it to length, keeps only web links to pages Claude really saw, and works out the score itself.

**Spending has a ceiling.** Every paid call adds its estimated cost to a running total. At $20 a day or $200
a month for AI, and the same again for Google, new guides, plans and lookups stop until the next day or
month. Guides that are already written still open. The audit log gets an entry at 80% and at 100%. The
amounts are settings in [`functions/.env`](../functions/.env.example). A flood of requests can't start
more than ten servers for the app, so it gets slow instead of expensive.

**Clients can touch almost nothing in the database.** Firestore rules let someone read their own account
document, and read and write their own lists, in the shape the app writes them and at most 300 places
long. Everything else is denied, and so is the whole storage bucket. The rules have their own tests.

**The admin door is narrow.** `adminApi` needs a long random key, compared in constant time. It can
read users, costs, spending totals, audit events, traces, Walk mode totals, hot places, events and
background lookups. It can change two things: reset a trial, and hide or show an event. Both are audited
with the admin's name.

**Deleting an account** removes everything stored under the person, and unlinks their cost rows and traces,
so totals stay right and nothing points back to them. The login goes last, so a deletion that fails halfway
can be repeated from the app.

## 12. Privacy

- No ads, no analytics SDK and no crash reporter in the app.
- When the app looks for places, the point it sends is rounded to about 100 meters. Directions need the exact
  starting point, which goes to Apple, or to Google for transit.
- Walk mode compares positions with places on the phone, so the exact ones are never sent, and nothing
  records the route.
- Traces and logs leave out prompts, replies, place names, coordinates and query strings.
- Asking what is nearby says where someone is. So the trace of a map, search, directions, hot place, event
  or Walk mode request never says who asked, or where, and neither does the trace of fetching guides ahead.
  What is kept about an area is when it was last looked up.
- The times a phone reports say how long something took, and never who waited or for which place.
- Network addresses are only used for the hourly limit. They are hashed with a key that exists only in the
  server's memory, and our code never logs or stores them. Google's own logs for the server may contain them.
- Background searches send Claude the name and middle of an area, never anything about the person who opened
  it.
- The console masks names, emails, IDs and IP addresses by default.
- Recently viewed places stay on the phone and can be cleared in Settings.
- What the app collects is declared to Apple in
  [`PrivacyInfo.xcprivacy`](../WorldGuide/WorldGuide/PrivacyInfo.xcprivacy). The policy ships inside the app and
  reads the same in the repository: [PRIVACY.md](../WorldGuide/WorldGuide/Features/Settings/PRIVACY.md).

## 13. Speed

[[PENDING: add the phone side, and say which numbers come from a real phone]]

The goal was ten times faster. These are the waits a person notices, before and after the rewrite:

| What a person waits for | Before | After | Faster |
|---|---|---|---|
| New guide: photos | 14.1 s | 0.6 s | 23x |
| New guide: listening can start | 14.1 s | 3.9 s | 3.6x |
| New guide: all the text | 14.1 s | 4.1 s | 3.4x |
| New guide: first words | 1.8 s | 1.1 s | 1.6x |
| Opening a saved guide | 1.1 s | 0.6 s | 1.7x |

**Where these numbers come from.** `functions/bench/replay.mjs` takes 11 requests recorded from the
live backend in December 2026, seven new guides and four saved ones, and runs them through the old and
the new code. Every outside service is a stand-in that takes exactly as long as it took that day, so
the only thing that differs is our code. The old code's replay lands within 4% of what production
really took. The numbers are medians, in server time, without the phone's own network. They are saved in
[`results.json`](perf/results.json), and anyone can repeat the test, for free and without keys:

```bash
cd functions && npm ci && npm run build
node bench/replay.mjs --before /path/to/an/older/functions   # built the same way
```

**Why not ten times everywhere.** Writing the text took the model 3 to 6 seconds in those requests, and
nothing in our code can shorten that. Ten times faster than 14 seconds is 1.4 seconds, less than the
writing alone. The first words can't come before the model has read the facts and started, which took
0.5 to 1.6 seconds. So a guide nobody has opened before can't be ten times faster from tap to last
word. The way past that limit is to have the guide ready before the tap. [[PENDING: guides ready before
the tap, saved on the phone]]

**What changed**

- One function serves every route, so a server that is awake for one request is awake for all of them.
- The sign-in check, the limits and the saved guide are fetched at the same time, in one trip to the
  database where there used to be four.
- Photos, text and narration overlap, and each is sent when it is ready ([section 5](#5-a-guide-from-tap-to-audio)).
- One Wikipedia search replaced two or three calls, and photos take two calls where they took four.
- Cost rows and saves run in the background, and finish before the server can be frozen. An answer no
  longer waits until its own trace is saved, which took 60 to 170 ms.
- A new server connects to the database while it starts, and loads big libraries only when a request
  needs them. Most of what is left of the wait for a saved guide is that first connection: on a server
  that is already awake, the replay takes 0.07 seconds.

**What the replay can't show.** It can't show a service getting faster or slower. The recorded requests
are from before the switch to Claude, so Claude's own speed, and with it the real wait for the first
words and the full text, has to be read from traces after the next deploy
([section 14](#14-telemetry-and-cost)).

## 14. Telemetry and cost

**Traces.** Every request from the app is one OpenTelemetry trace with a span for each step, such as the
sign-in check, limits, Google, Wikipedia, Claude, photos and narration. Model calls use the standard
GenAI attributes, including time to first text. Traces expire after 30 days, and
[tracing.md](tracing.md) lists every field.

Cloud Functions can freeze a server the moment it has answered, which would lose a trace that is still
being sent. So the end of an answer waits for its trace. Guides and plans are streamed, so the person
already has everything, and the stream closes once the trace is saved, 60 to 170 ms later. Any other
answer goes out after 25 ms, because by then the trace has left the server and only its confirmation is
missing.

**On the phone.** A trace ends where the server does. It can't see the phone's connection, or a guide that
was already on the phone. So the app times five waits itself: opening the app until there are pins, a tap
until the first words, the photo and the whole guide, and Listen until a voice is heard. It sends them a
few at a time, without an account or a place, and the console shows them next to the traces.

**Background lookups** aren't traced. Each one writes a row to `job_runs` with how long it took, what it
found, what it cost and why it failed, so a source that stops working shows up in the console.

**Costs.** Every paid call writes one row with the user, model, tokens or characters, and an estimated
price from the list prices in [`pricing.ts`](../functions/src/pricing.ts). Rows for one guide share a
request ID with its trace, so the console can show what a slow request also cost.
[usage-and-audit.md](usage-and-audit.md) has the prices and every field.

**Before and after.** Each trace also notes the four moments a person waits for: first words, photos,
listening can start, and all the text. It names the backend release that produced it
(`service.release`), so a speed change is judged by comparing real traces and not by feel.

What is never recorded: prompts and replies, narration text, place names, Google review counts,
query strings, headers and stack traces.

[[PENDING: app-side telemetry if the speed thread adds it; measured cost per guide]]

## 15. Admin console

[[PENDING: check against the merged version]]

A private web app (Next.js and Postgres) for the people who run World Guide. It shows what is spent,
what's trending, whether things are fast and working, and who did what.

```mermaid
flowchart LR
  Entra["Microsoft Entra ID"] -- "sign-in (OIDC)" --> Console["Admin console"]
  Entra -- "accounts and groups (SCIM)" --> Console
  Console --> PG[("Postgres")]
  Console -- "pull every 15 minutes" --> API["adminApi"]
  API --> FS[("Firestore")]
```

| Screen | What it answers |
|---|---|
| Overview | What do we spend, and on what? How many ElevenLabs credits are left this month? Did the background lookups run? |
| Discover | Which places are hot, and what is the evidence? What's on this week? How is Walk mode used? An editor can hide a wrong event here |
| Performance | Is the newest release faster than the old one? Which step is slow, what fails, and what happened inside one request? |
| Users | What does one person cost, call by call? An editor can set a budget or give the free trial back |
| Connections | Which outside services are there, which keys do they need, and are their calls working? |
| Admins, Audit, Settings | Who has access, what they did, the sync, privacy mode and the SCIM tokens |

⌘K searches users, places, events, requests and admins from any screen.

**Who gets in.** Entra ID proves who someone is. SCIM says who exists and which groups they are in. The
console maps groups to three roles, each with everything the one before it can do:

| Role | Can |
|---|---|
| Viewer | See every screen except the audit log, with personal data masked |
| Editor | Also unmask data, read and export the audit log, set budgets, give trials back, hide events and run a sync |
| Owner | Also change roles and manage SCIM tokens. The last owner can't be removed |

The list lives in one file, `src/lib/rbac.ts`, and the server checks it for every page, action and route.
The role is worked out again on every request, so removing someone in Entra locks them out at once. A
session ends after an hour without activity, and after 12 hours in any case.

**Masking.** Privacy mode is on for every new session, and viewers can't turn it off. Names, emails, IDs
and IP addresses are replaced on the server, so they never reach the browser, an export or a screen
recording. While it is on, a user can only be found by ID, because searching for an email would show
whether that person uses the app.

**Audit log.** Every sign-in, change, export, viewed user and refused attempt is written down, and a change
and its entry are saved together or not at all. Each row carries a hash of the row before it, and Postgres
refuses edits and deletes, so tampering shows when the chain is checked. Someone with full control of the
database could still rewrite the whole chain, so a company would also copy the log to storage that can't
be rewritten.

**Sync.** The console pulls nine lists from the backend:

- Costs, account events, traces, background lookups and phone timings continue where the last pull stopped.
- Users are read in full. So are hot places and events, and what the backend has dropped goes here too.
- Walk mode totals are read again from two days back, because the latest days are still filling up.

A list that the live backend doesn't have yet is noted and skipped, and a row that can't be read doesn't
stop the rest. When someone deletes their account, the next pull takes their name and email out of the
console too, and unlinks their costs and traces.

**Speed.** Every request starts with one query for the session, the role and a counter that the database
raises with every change to the data. Results stay in the server's memory until that counter moves, so a
screen can open without asking the database again and still never shows numbers older than the last sync.
A page is fetched as soon as the pointer reaches its link, except a person's or a request's page, because
opening those is recorded. The console times its own screens and shows the result under Performance.

**Judging "faster".** Performance compares the typical (median) wait on the newest release with the one
before the rewrite: for the backend, requests from before traces named their release, and for the phone,
the oldest version that sent timings. It calls a result early below 20 requests on either side, and says
so when Claude's own time is already longer than a tenth of the old wait.

**Public demo.** A copy with made-up data runs on Vercel and Neon, resets every night, and has no
connection to the real backend. Its sign-in without a password only works on a database that the demo
itself filled, so a console with real data never offers it.

## 16. Everything it connects to

No part of World Guide uses an MCP connector. The services marked $ cost money. There is no push service:
Walk mode's notifications are made on the phone.

**Databases and storage**

| Service | Holds |
|---|---|
| Cloud Firestore | Guides, accounts, lists, hot places, events, costs, audit events, traces |
| Firebase Storage | Narration audio |
| Postgres | The console's data |
| Neon | The public demo console's made-up data |

**The phone calls**

| Service | For | Signs in with |
|---|---|---|
| World Guide backend | Everything that needs a key: guides, trip planner, map pins, search, transit, hot places and events, Walk mode's popular places and teasers | Firebase ID token and App Check token |
| Google Places and Routes $ | Map pins, Discover, search and transit, until the app asks the backend for them | A Google key in the app |
| Apple MapKit | Map, walking and driving directions, search suggestions, addresses | Nothing |
| Firebase Authentication, Sign in with Apple | Accounts | Firebase config file |
| Firebase App Check with App Attest | Proof the request comes from the real app | Nothing |
| Wikimedia | Loading photos | Nothing |
| RevenueCat (off) | Subscriptions | Public SDK key |

**The backend calls**

| Service | For | Secret |
|---|---|---|
| Anthropic $ | Guides, trip planner. With web search and web fetch: recent articles and local events | `ANTHROPIC_API_KEY` |
| OpenAI $ | Standard narration | `OPENAI_API_KEY` |
| ElevenLabs $ | Premium narration | `ELEVENLABS_API_KEY` |
| Google Places $ | Map pins, Discover and Walk mode (Nearby Search), search and matching a venue's name (Text Search), place facts, review count and website (Place Details) | `GOOGLE_API_KEY` |
| Google Routes $ | Transit directions | `GOOGLE_API_KEY` |
| Wikipedia | Facts, sights in an area, daily readers | None |
| Wikimedia Commons | Photo search | None |

**The console calls**

| Service | For | Setting |
|---|---|---|
| `adminApi` | Reads users, costs, audit events, traces, hot places, events, job runs and Walk mode totals. Resets a trial, hides an event | `WORLD_GUIDE_ADMIN_API_KEY` |
| Microsoft Entra ID | Sign-in. SCIM provisioning is built but not connected | `ENTRA_CLIENT_ID`, `ENTRA_CLIENT_SECRET`, `ENTRA_TENANT_ID` |
| Vercel | Hosts the public demo and its nightly reset | `CRON_SECRET` |

**Two services call us:** RevenueCat's webhook (`REVENUECAT_WEBHOOK_SECRET`, unused until subscriptions
exist) and Entra's provisioning service (a token made in the console's settings).

## 17. Decisions and trade-offs

| Decision | Why | What it costs |
|---|---|---|
| Save each guide once and share it with everyone | The slow, paid work happens once per place, and every later visitor gets it from the database | The first visitor waits, and a bad guide would be seen by everyone, so facts come from Google and Wikipedia and never from the phone |
| One Cloud Function, `api`, serves everything the app calls | Each function runs on its own servers, so one function per endpoint meant a separate cold start for each screen. Now one warm server answers them all | One slow route could affect the others. Old app builds still call the old names, which stay as aliases for now |
| Tabs instead of one map with a sheet over it | Every screen has a home, and going back always works | The map isn't always in view |
| Narration waits for a tap | Nobody wants a phone to start talking in a museum. A setting turns autoplay on | One more tap |
| Pictures from Apple Maps until a guide's photos arrive | They are free. Google charges for every place photo shown | A street or satellite view is plainer than a photo |
| One place in the code calls Claude | Refusals, cut-off replies, tracing and cost are handled the same way for every feature | None worth noting |
| Two speech providers | ElevenLabs costs $80 per million characters against OpenAI's $30, so it is kept for the places most people open | Two voices in one app |
| Use the review count to pick the voice, and never store it | It is the best single sign of a famous place, and Google's terms don't allow storing it | One paid lookup for each new guide |
| Anonymous accounts first | People see the app working before they are asked for anything, and every request still has an owner | Someone can start again with a new anonymous account, so limits per account aren't the only limits |
| A trial of five active days instead of a week | A traveler who opens the app on a Saturday and again the next month hasn't lost their trial | A slower path to paying |
| Traces go to Firestore, not to a tracing vendor | No extra account, key or service, and each trace joins to its cost. Everything but the last step is standard OpenTelemetry, so a vendor can be added later | Not suited to very high traffic |
| The console pulls data | The backend has one read-only door with one key, and doesn't know who uses it | Data is up to 15 minutes old |
| Plain SQL and a small sign-in library in the console, not an ORM or an auth framework | The schema, constraints and sign-in checks can all be read in one place | More code to write by hand |
| Sessions stored on the server, not in signed tokens | Removing an admin has to work right away | A database read on every request |
| Walk mode decides on the phone and makes its own notifications | No server learns where anyone walks, and favorites work without a signal | Some battery, and the phone shows its location indicator the whole time |
| The hot meter reads Wikipedia readership and news, not review counts | Google's terms don't allow saving review counts, and a trend needs history | A small place nobody writes about can't be hot |
| Claude reads venue websites for weekly nights | No event feed lists karaoke on Thursdays | About $1 for a first look at an area, and a venue without a web page is missed |
| An area is looked up when someone opens it, not on a schedule | Money is only spent on places people look at | The first person in an area sees results arrive over a minute or two |
| Google is asked by the backend, not by the phone | The key can't be taken out of the app, and limits and ceilings cover these calls too | One extra hop. The limits are checked in memory and counted while Google answers, so it stays short |
| Claude writes labeled text, not JSON | The first words show as they arrive, and each chapter can be spoken while the next is written | The code reads the labels itself, and forgives small slips in them |
| A short opening and a whole recording for every guide | Listening can start after about ten seconds of speech are ready, not after all of it | Two files for each guide, and the opening is stored twice |
| Photos from the place's own article | Its editors already picked good ones, and one search serves both text and photos | A place without an article rarely gets a photo |

**Decided against**

| Idea | Why not |
|---|---|
| Keep a server running all the time | It removes most slow starts, and is billed every hour of the month whether anyone opens the app or not. One setting, `MIN_INSTANCES`, turns it on |
| Save what Google answers, to look things up less often | Google's terms allow keeping place IDs and little else |
| Refuse requests without App Check right away | It would lock out the builds people have today. Traces show when everyone is on one that sends it |
| A gateway or firewall product in front of the backend | Another monthly bill. Limits per person and per network, ten servers at most and the spending ceilings cover it at this size |
| Apple's region alerts, or push notifications, for Walk mode | Regions need "Always" location access and are too coarse. Push would mean a server that knows where people are |
| Count Google reviews every day for the hot meter | [Google's terms](#6-hot-places-and-local-events) |

## 18. Releasing

| Part | How a change goes live |
|---|---|
| Backend | Merging does not deploy. Run `npm run deploy` in `functions/`, which sends the functions, the database rules and expiry settings, and the storage rules. Every secret the code names must exist first, or the deploy is refused |
| iPhone app | Build and install from Xcode |
| Console, private | Pull, run migrations, rebuild and restart |
| Console, public demo | Merging to `main` deploys to Vercel |

**Order matters when a change crosses the two.** When the backend starts sending something new, such as
a provider or an event type, update the console and its database first. The console refuses rows it
doesn't recognize, and the sync stops at the first one.

Old rows delete themselves through Firestore expiry policies in
[`firestore.indexes.json`](../firestore.indexes.json), which the same command deploys.

`lookAround` is started by a new row in Firestore. The first time such a function is deployed, Google has to
switch on the service behind it (Eventarc), so that deploy may fail and need a second try a few minutes
later.

**Settings** that aren't secret live in `functions/.env` on the computer that deploys: the four spending
ceilings, and whether App Check refuses requests or only labels them.
[`.env.example`](../functions/.env.example) lists them with their defaults.

## 19. Known gaps

[[PENDING: check each on the merge date]]

- **Subscriptions are off.** After five active days a free user sees the World Guide Plus screen, which says
  subscriptions aren't open yet, so there is no way to carry on.
- **iOS tests run only by hand.** The backend and console are tested on every pull request. The app's unit
  tests and the tests that photograph every screen need a Mac with the iOS 26.5 simulator.
- **The hot meter and events haven't met the real world yet.** They are tested with stand-ins for Claude,
  Google and Wikipedia. How good the answers are will only show after the first deploy.
- **The search budget is small.** $2 a day covers a first look at one or two new areas. It is one number in
  [`budget.ts`](../functions/src/trending/budget.ts).
- **English only.** Guides, narration and search text are in English, wherever the place is.
- **Guides don't refresh themselves.** A guide stays as written until someone regenerates it, so news about a
  place can be missed.
- **No recovery if a guide is wrong.** There is no way to report a mistake from the app yet.

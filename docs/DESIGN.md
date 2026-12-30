# World Guide design

World Guide is an iPhone app that works like a tour guide in your pocket. It shows the places worth
knowing about around you, and when you tap one it tells you its story, in writing and out loud.

This document covers the whole product: the iPhone app and its backend (this repository) and the
admin console ([wg-admin-tool](https://github.com/colebui/wg-admin-tool)). It explains what each
part does, how the parts fit together, and why they were built this way. A change to how something works
belongs in here too, in the same pull request.

| If you want to | Read |
|---|---|
| Run the app or the backend yourself | [SETUP.md](../SETUP.md) |
| Run the console | [wg-admin-tool docs](https://github.com/colebui/wg-admin-tool/tree/main/docs) |
| See the exact data the console reads | [usage-and-audit.md](usage-and-audit.md), [tracing.md](tracing.md) |
| See how the app finds out where people stop | [funnels.md](funnels.md) |
| Match the look | [UI guide](https://github.com/colebui/wg-admin-tool/blob/main/docs/UI-GUIDE.md) |

**Contents:** [Goals](#1-goals) · [Status](#2-status) · [Overview](#3-how-it-fits-together) ·
[The app](#4-the-app) · [Guides](#5-a-guide-from-tap-to-audio) ·
[Hot places and events](#6-hot-places-and-local-events) · [Walk mode](#7-walk-mode) ·
[Trip planner](#8-trip-planner) · [Accounts and limits](#9-accounts-trial-and-limits) ·
[Data](#10-data) · [Security](#11-security) · [Privacy](#12-privacy) · [Speed](#13-speed) ·
[Telemetry and cost](#14-telemetry-and-cost) · [Admin console](#15-admin-console) ·
[Connections](#16-everything-it-connects-to) · [Decisions](#17-decisions-and-trade-offs) ·
[Releasing](#18-releasing) · [Known gaps](#19-known-gaps)

**Words used here**

| Word | What it means |
|---|---|
| Backend, Cloud Function | Our code on Google's servers. A Cloud Function is one program there. Google starts it when someone calls it, and a start from nothing takes a moment longer (a cold start) |
| Route | One address the backend answers, such as `/nearbyNow`. Nothing to do with walking routes |
| Firestore | Google's database, where the backend keeps nearly everything |
| Claude | Anthropic's AI model. It writes the guides, answers in the trip planner and searches the web, for guides, hot places and events |
| Guide | What the app tells about one place: the text, the narration and the photos |
| Saved guide | One that is already written, nearly always because someone opened the place before. Not the Saved tab |
| Hot place | A place that gets more attention right now than it usually does ([section 6](#6-hot-places-and-local-events)) |
| Walk mode | While it is on, the phone sends a notification when you walk near a place worth stopping for ([section 7](#7-walk-mode)) |
| Trial day | One of the five free days that everyone gets. A day counts only if someone opens a guide or writes to the trip planner that day ([section 9](#9-accounts-trial-and-limits)) |
| Token | What someone's use of the app is counted in. One stands for one cent of what something costs us on average ([section 9](#tokens)). The tokens that AI models are billed by are something else |
| ID token, App Check token | Two passes the app sends with a request. One says which account it is, the other that it is the real app |
| Trace, span | The record of one request, and of one step in it. OpenTelemetry is the common format for both |
| Entra ID, OIDC, SCIM | Microsoft's accounts for companies, the standard way to sign in with them, and the standard way they tell the console who joined or left |
| World Guide Plus | The paid subscription |

---

## 1. Goals

1. **Answer "what's that?" quickly.** Tap a place and start reading or listening right away.
2. **Be right.** A guide starts from looked-up facts, and leaves out what it isn't sure of.
3. **Be worth hearing.** Surprising details and good stories come before dates and dimensions. A
   coffee shop gets a short intro. The Eiffel Tower gets the full tour.
4. **Feel like Apple made it.** System fonts, materials, controls and motion, in light and dark.
5. **Cost cents.** The expensive work happens once per place and everyone shares the result.

What it is not: a review site, turn-by-turn navigation (that is handed to Apple Maps), a booking
tool, or an Android or web app.

## 2. Status

As of December 29, 2026.

| Part | State |
|---|---|
| iPhone app | Version 2.2, rebuilt in December 2026. Runs on iOS 26.5 and later, and is tested on iOS 27 too. On TestFlight since December 25, 2026, not in the App Store yet. The first test build, 2.0, still asked Google itself for map pins, popular places, search and transit. From 2.1 on, the app asks the backend |
| Backend | Live since December 25, 2026. Since December 26, it has everything that this document describes, except what is listed below |
| Console | Runs privately, plus a [public demo](https://world-guide-admin.vercel.app) with made-up data. The demo runs the version in [section 15](#15-admin-console), and the private one gets it with its next update |
| Subscriptions | Written, switched off |

**Merged, but not out yet.** Merging changes neither the live server nor the app on anyone's phone. So what
waits for the next [deploy](#18-releasing) or the next build of the app is listed here.

- **With the next deploy of the backend:**
  - On a day with little money left for searches, a new area gets its hot places first. What there was no money for
    is due again at midnight UTC if that is less than three hours away ([section 6](#6-hot-places-and-local-events)).
  - Names of bars and events lose the codes that web pages write for some characters, such as `&amp;` for "&". A
    show that a page writes in brackets, such as `<Wicked>`, keeps its name. It was taken for a tag.
  - An area's hot places are looked for once a week and not every three days.
  - Eight more websites are never read, Meetup and seven that came up in Paris, because their terms rule out what
    the app does ([section 6](#6-hot-places-and-local-events)).
  - It can keep what each batch of texts made and cost, which the console then shows
    ([`prepared.ts`](../functions/src/prepared.ts)).
  - What each person uses is counted in tokens, and how many they get goes by their plan: 300 to start with and 50 a
    month, 400 a month with World Guide Plus, or 800 with World Guide Pro. The backend says no to anything new once
    they're used up ([section 9](#tokens)).
  - An area where nobody has looked for hot places and events lately is only looked up for people with a plan or free
    days left ([section 6](#6-hot-places-and-local-events)).
  - Every account that asks for guides or trip plans gets a risk score, which the console then shows. Nobody is
    checked or refused because of it ([section 9](#risk-score)).
  - Someone who opens a new guide while it's being written for someone else reads along. Until then, it's written
    and paid for once more ([section 5](#5-a-guide-from-tap-to-audio)).
  - Walk mode's sights come from [Wikipedia](#well-known-places-first) and not from Google. They have no rating then,
    which the app only understands from version 2.3 on. Older ones say less about sights until they are updated.
- **With that deploy, the next build of the app and a key from Apple:** the free days no longer start over after an
  account is deleted ([section 9](#one-person-several-accounts)). The private console says so on a person's page once
  it's updated too.
- **With that deploy and the next build of the app together:** accounts that come with the same Apple Account
  share the free days and the tokens ([section 9](#one-person-several-accounts)). Until then, each account has
  its own. Also from then on, the app notes the steps people take in it, for the console's Funnels page
  ([section 14](#14-telemetry-and-cost)).
- **With that deploy and the next build of the app together:** the map and Discover show
  [well-known places](#well-known-places-first) by themselves, and Google is only asked after a tap. Until then, every
  move of the map is a question to Google.
- **With the next build of the app, version 2.3:**
  - The trip planner hears when a weekly night takes a break. So it no longer suggests one for a holiday on which
    it's off ([section 8](#8-trip-planner)).
  - Settings shows how many [tokens](#tokens) are left and what the others went on. And when something has to wait
    because they're used up, the app says so. Up to version 2.2, it says to try again in a minute.
  - There are two plans, World Guide Plus and World Guide Pro, and packs of extra tokens for people who have one. Until
    [subscriptions are switched on](#19-known-gaps), nothing can be bought, and the app says so.
  - The World Guide Plus screen no longer promises unlimited guides, and the terms have a part about tokens.
  - When Apple or Google is slow to say that this is the real app, renewing the sign-in no longer holds up the
    first map ([section 11](#11-security)).
  - The app also times how long it takes to open when iOS had already started it in the background, as it does for
    Walk mode.
  - The privacy policy says what is kept about tokens, and that the server's log names some of the venues it came
    across in a search.

## 3. How it fits together

```mermaid
flowchart TB
  App["iPhone app"]
  Console["Admin console"]
  App -- "map, directions,<br/>pictures" --> Apple["Apple Maps"]
  App -- "places, search, transit,<br/>guides, planner, hot places,<br/>events, Walk mode" --> API["api<br/>(answers the app)"]
  App -- "lists,<br/>free days" --> FS[("Firestore")]
  API -- "speech" --> TTS["OpenAI,<br/>ElevenLabs"]
  API --> ST[("Storage<br/>narration")]
  API -- "places,<br/>transit" --> Google["Google Places<br/>and Routes"]
  API -- "well-known places,<br/>facts, photos" --> Wiki["Wikipedia,<br/>Commons"]
  API -- "guides, plans,<br/>events at one venue" --> Claude["Claude"]
  API -- "starts, when an area<br/>is out of date" --> Look["lookAround<br/>(in the background)"]
  API --> FS
  Look -- "matches<br/>places" --> Google
  Look -- "readers" --> Wiki
  Look -- "reads the web" --> Claude
  Look -- "saves what<br/>it found" --> FS
  Console -- "pulls on a schedule" --> Admin["adminApi<br/>(answers the console)"]
  Admin --> FS
```

Some arrows are left out. The phone also plays narration straight from Storage, loads photos straight from
Wikimedia, and signs people in with Firebase and Apple. [Section 16](#16-everything-it-connects-to) has every
connection.

Three pieces, each with one job:

- **The app** draws the screens, plays the audio and decides when to send a Walk mode alert.
- **The backend** does the expensive work. It checks who is asking and whether they are within their
  limits, then answers from the database when it can and from a paid service when it must.
- **The console** is for the people running World Guide. It works from its own copy of the backend's data,
  except for the spending limits, which it asks the backend for directly. It can change only three things in the
  backend: give someone their free trial back, set how much one person may use in a month, and hide a wrong
  event. It never sits between the app and the backend, so it can be off without anyone noticing.

**What the app can ask the backend.** One function, `api`, answers all of it. Its code is in
[`functions/src`](../functions/src).

| Route | For | Code |
|---|---|---|
| `/streamPlaceContent` | One guide, part by part. `/getPlaceContent` sends it in one piece | `guide.ts`, `readAlong.ts`, `writeGuide.ts`, `prompt.ts` |
| `/nearbyGuides` | Guides that are already written, before anyone taps | `nearbyGuides.ts` |
| `/nearbyNow`, `/placeEvents` | Hot places and events, in an area or at one venue | `trending/` |
| `/itineraryChat` | The trip planner's replies | `chat.ts` |
| `/walkNearby`, `/walkHighlights`, `/walkReport` | Walk mode: popular places, teasers and the day's totals | `walk.ts` |
| `/knownPlaces` | Well-known places, for the map and Discover | `knownPlaces.ts` |
| `/mapPins`, `/popularPlaces`, `/searchPlaces`, `/transitRoute` | More places on the map and in Discover, search and transit directions, answered by Google | `places.ts` |
| `/tokens` | How many tokens someone has and what they used them for, what things take, and which plans and packs there are | `tokens.ts`, `tokenRoutes.ts` |
| `/appStoreAccount` | Telling which accounts belong to one person | `people.ts`, `appStore.ts`, `phoneMark.ts` |
| `/timings` | Receiving the waits that a phone has timed | `timings.ts` |
| `/journey` | Receiving the steps that someone took in the app, or deleting them | `journeys.ts` |
| `/deleteUserData` | Deleting an account | `account.ts` |
| `/awake` | Nothing the app needs. Our own timer calls it to keep a server awake | `keepAwake.ts` |

Four more functions stand beside it. `lookAround` looks up what is hot and what is on in an area. It runs in
the background, and starts when `api` adds a request to the database. `adminApi` is for the console,
`revenuecatWebhook` for subscriptions, and `keepAwake` is the timer that calls `/awake` every ten minutes. Four
of the routes also answer as functions of their own, under the names they had before: `getPlaceContent`,
`streamPlaceContent`, `itineraryChat` and `deleteUserData`. They are there for builds of the app that still call
them.

## 4. The app

SwiftUI on iOS 26, built from Apple's own controls. It also runs on an iPad, in one window. There are four
tabs, and each one keeps its place when you switch away.

| Tab | What it's for |
|---|---|
| Map | What's around you. Pins for well-known sights, and chips to show food, coffee, nightlife and more instead. "Search this area" finds more. A flame marks a hot place. Tapping a pin opens a small card, and the card opens the full page |
| Discover | The best of one city, yours or one you pick: the trip planner, what's hot, what's on, and a row for each of your interests, with a card at its end that finds more |
| Saved | Favorites, your own lists with check marks, and what you opened lately |
| Search | Any place in the world, by name or by kind. Picking a city opens it in Discover |

<p align="center">
  <picture><source media="(prefers-color-scheme: dark)" srcset="screens/map-dark.webp"><img src="screens/map.webp" width="24%" alt="The map of Lisbon with the card of a hot place: its rating, a line about it, Listen and Directions"></picture>
  <picture><source media="(prefers-color-scheme: dark)" srcset="screens/discover-dark.webp"><img src="screens/discover.webp" width="24%" alt="Discover in Lisbon: the trip planner, places that are hot right now, and what's on tonight"></picture>
  <picture><source media="(prefers-color-scheme: dark)" srcset="screens/place-dark.webp"><img src="screens/place.webp" width="24%" alt="A place's page: a picture, Listen, Directions, Add to list, Share, and the hot meter with the reason"></picture>
  <picture><source media="(prefers-color-scheme: dark)" srcset="screens/player-dark.webp"><img src="screens/player.webp" width="24%" alt="The player with a scrubber, 15-second skips, speed, AirPlay and the text being read"></picture>
  <br>
  <em>The map, Discover, a place's page and the player. Demo mode, with made-up guides, ratings and events.</em>
</p>

**A place's page** starts with a picture and the main actions: Listen, Directions, Add to list and Share, with
a heart at the top to save it. Below them come how hot the place is, what's on there, and the guide. A guide
that is already written has usually come to the phone before the tap, so it is there at once. On the free
trial the first one of a day still comes from the server after the tap, because opening it is what uses up a
trial day ([section 9](#9-accounts-trial-and-limits)). The guide of a place that has none yet appears part by
part, as it is written ([section 5](#5-a-guide-from-tap-to-audio)).

**What's hot and what's on.** A card says why a place is hot, such as how many more people read about it
this week, and links to the source. An event opens a sheet with directions, the venue's guide and Add to
Calendar, which uses Apple's own form, so the app never gets to see the calendar. On the page of a bar,
club, café, restaurant or museum, "Look it up" has Claude search the web for what's on there.

**Listening.** While something plays, a bar sits above the tabs. It opens a full player with a scrubber,
15-second skips, speed, AirPlay and the text being read. The lock screen and headphone buttons work. Narration
waits for a tap unless "Play when a guide opens" is on in Settings. A short recording of the first sentences
is usually on the phone already, so it is heard at once. The full recording is streamed, and takes over where
the short one ends. Guides from before December 25, 2026 don't have the short one, so their recording is
streamed from the start. A recording that breaks off is tried once more from where it stopped. If that fails
too, or if there is no recording, the iPhone reads the guide from the beginning in its own voice.

**Getting there.** Walking, transit and driving are worked out at the same time, so switching between
them is instant. Turn-by-turn directions open in Apple Maps.

**First run** is four short steps: what the app does, why it asks for location, what you're into, and Walk mode.
The first page also says that the app notes which buttons people tap ([section 14](#14-telemetry-and-cost)).

**Pictures** come from Apple Maps until a guide's own photos arrive: a street view for cafés, bars and
shops, and a tilted view from above for sights and parks. Each is made once and kept in the phone's
cache. A list has no room for a view like that, so there a place shows its icon until it has a photo.

**The look** follows one [UI guide](https://github.com/colebui/wg-admin-tool/blob/main/docs/UI-GUIDE.md)
shared with the console: system fonts, one violet accent, glass only on controls that float over content, and
motion that respects Reduce Motion. Color never carries meaning alone: a hot place gets a flame on the map,
and a flame and a word everywhere else. The one exception is a saved place, which keeps its heart or bookmark
on the map even when it is hot. In very large text, what stood side by side goes one below the other, and most
segmented controls become a list or a menu, because iOS never enlarges their words. Distances and times are
written the way people do it in the phone's region.

### Well-known places first

Asking Google what's around someone costs 3 to 4 cents, after a few thousand free questions each month. People move a map
around a lot, and by themselves the map and Discover would ask all the time, for as long as someone has the app. So they
start with places that cost nothing, and Google is only asked after a tap:

| Where | By itself | Google, after a tap |
|---|---|---|
| Map | The 30 best-known sights in view | On "Search this area", or on a chip for food, drinks, coffee, nightlife or shopping. A chip for a kind of sight only asks where fewer than six are known |
| Discover | The 12 best-known places for each row | On the card "Find more" at the end of a row. On opening a row's page, or when the trip planner needs it, only where fewer than four are known |
| Walk mode | The 20 best-known sights within a kilometer | Along the way, but only for someone who picked food, drinks, coffee, nightlife or shopping. The page where they're picked says what that takes |

"Search this area" shows up once someone has moved the map, picked a chip, or is where fewer than six places are known.
After it, the map shows what Google found together with the well-known places. Search always asks Google, because
someone typed something.

A tap counts for the spot where it was made, or for a city that someone picks after it. The page of a row can stay open on
a train, and Google would be asked every few kilometers. So the page only shows what's well known at each new spot, what
Google found before if that's still within four kilometers, and a button to ask again.

**Where they come from.** The backend divides the world into squares of about 11 kilometers. The first time someone looks
at one, it asks Wikipedia for the articles about places in it, and keeps the best-known 300 for 90 days. How well known a
place is goes by three things: how far up Wikipedia's own search has it, which counts readers and links, in how many
languages there is an article, and how long that is. This was tried on Austin, New York, Paris, Lisbon and Kyoto. Cafés,
bars, restaurants and shops hardly ever have an article, so for those there is mostly just the card that asks Google.
When Wikipedia stops answering halfway, the places that came are shown, and it's asked again the next day. Wikimedia lets
everyone have three requests at once, so the squares wait for each other.

**When something doesn't answer in time,** Wikipedia about one of the squares or Google about some of the places, the app
gets what is known, and `isPart` with it: asking again can bring more. Without that it would take a short list for all
there is. A big city can fill the whole list anyway. Then the app hears it too when a whole square is missing, or a place
that's better known than the last one in the list. Otherwise a part of the map would stay empty, or Rome would have no
Colosseum.

What did come stays on the screen. The app asks for the rest when the map moves, or when a row of Discover comes back into
view, but not each time, because every question makes the backend ask Wikipedia and Google for all that's missing. The
first pause is five seconds, and each one after it is five seconds longer. The page of a row asks by itself after each
pause, until nothing is missing or Google has answered about that spot too. There's no pause for someone who zooms in from
ten kilometers or more to three from top to bottom, for example, pulls a page down or taps "Find more", and none before
Google is asked because there are too few places.

The first message to the trip planner about a spot waits for what's missing, but for no more than two answers, because most
of it comes with the second. If it had no connection, the next one waits instead. The messages after that take what's there
by then, unless nothing has come from that spot yet, Google is still looking for more, or fewer than four places of a kind
are known and Google hasn't answered either.

With no sights at all to show, the app hears that something went wrong. For cafés, bars, restaurants and shops it doesn't,
because nothing is the usual answer there, and Google can still be asked. After such a failure there's no pause, unless
Google has answered for that row, or it still shows places from before a short ride. The map asks again when someone moves
it, zooms or taps the arrow, and a row when it comes back into view. The card that says what went wrong takes its room from
the map. That doesn't count as a move, or the card could come and go without end.

**The right place at Google.** A guide needs Google's ID for its place. A search that asks for nothing but IDs is free, and
IDs may be kept for good. But then Google doesn't say what it found. So two searches have to agree, one by the name and the
city, and one by the name alone close to the spot. When they don't, the place is left out. Google first says what is behind
an ID when a guide is about to be written. If neither the name nor the kind of place fits then, nothing is written, and the
place isn't shown to anyone again, unless Google has another ID for it one day.

**What isn't there any more is left out.** Wikipedia also has articles about torn-down arenas and closed breweries, and
Google's free answers don't say what became of a place. So when a place is about to be shown for the first time, the
backend reads the beginning of its article and its categories. A place is gone when Wikipedia tells of it in the past, and
also says that it was torn down or closed.

- It mostly stays when something sounds as if there's something left to see, such as a ruin, a rebuilt synagogue or a
  protected building.
- A fort, castle, abbey, prison or cemetery is only gone when it was torn down. The soldiers or monks have left many of
  them, and people visit the walls.
- What has articles in 40 other languages stays, because people come for the spot where the Berlin Wall stood.
- Restaurants, bars, cafés, clubs and shops are gone as soon as Wikipedia tells of them in the past, because nobody goes to
  look at a closed one. If one has opened again, such as Mabuhay Gardens in San Francisco, Google finds it when someone
  searches.

This was tried on 130 map squares, with the 100 best-known places of each at most. It leaves out 177 of 6,397, such as the
House of Soviets in Kaliningrad. All of them were read through. Two are sights that people can still visit: the former
Peoples' Friendship Arch in Kyiv, where only the statues below were taken away, and a carousel from an amusement park in
California that is in Seattle's zoo now.

Everyone's questions about this share one line, with 20 places in each, and the map squares go first. Google looks for the
IDs meanwhile, so a map mostly comes as fast as without it. It waits two seconds at most. What Wikipedia hasn't said by then
is shown for now, and an answer that comes later usually counts for whoever looks next. The code is in
[`gonePlaces.ts`](../functions/src/gonePlaces.ts).

**What they don't have** is a rating, because those are Google's. A card has the kind of place instead, and an alert says
that it's one of the best-known places around. The code is in [`knownPlaces.ts`](../functions/src/knownPlaces.ts).

### How the code is laid out

| Folder in `WorldGuide/WorldGuide` | Holds |
|---|---|
| `App/` | Launch, tabs, navigation, the shared model and demo mode |
| `Core/` | What several screens share and has no screen of its own: account, narration, guides, pictures, places, directions, storage, and what the app notes about itself |
| `Design/` | Colors, spacing, motion and views used by more than one screen |
| `Features/` | One folder per screen or feature, with the code that only it needs. Walk mode is in `Nearby/`, hot places and events are in `Trending/` |

One `AppModel`, made at launch, holds what the screens share. Most outside sources sit behind a small
protocol (`PlacesSource`, `GuideSource`, `PlannerSource`, `NowSource`, `WalkSource`, `DirectionsSource`,
`TokenSource`, `ListsBackend`), so tests and demo mode can swap in made-up data. Signing in and subscriptions
have a demo setting of their own instead.

The `-demo` launch argument runs the whole app that way, with no account and no keys, and without our backend.
The tests that photograph the main screens use it. Apple's maps, pictures and search suggestions stay real, and
so does the phone's location, which the map's blue dot and Walk mode use. With `-noTokens` as well, it runs as
for someone who has used up this month's tokens. With `-ride`, someone is three kilometers further on each time
they come back to the app. To record the screen, run it in the Simulator, because on a phone the map can show
where you are.

## 5. A guide, from tap to audio

```mermaid
sequenceDiagram
  participant P as iPhone
  participant F as Backend
  participant D as Firestore
  participant X as Google and Wikipedia
  participant C as Claude
  participant S as Speech
  P->>F: place ID, name, type and location, ID token, App Check token
  F->>D: check limits and look up the guide, at the same time
  alt The guide is already written
    F-->>P: the whole guide in one message
  else There is no guide yet
    F->>X: facts, article
    par
      F->>X: photos in the article
      F-->>P: photos
    and
      F->>C: facts, article, and a request for the beginning
      F->>C: a search of the web for pop culture
      C-->>F: summary and intro, right away
      C-->>F: what the search found
      F->>C: a request for the rest
      C-->>F: history, stories and more, after some thought
      F-->>P: all of it as it is written, about ten times a second
    and
      F->>S: each chapter, as soon as it is finished, and the first two in two parts
      F-->>P: the opening, ready to play, then longer ones
    end
    F->>D: save the text, then the links to the recording
    F-->>P: the full recording
  end
```

**Every part is sent the moment it's ready.** Nothing waits for something it doesn't need, with two small
exceptions: the end of the text goes out together with the photos, so a slow photo search can hold it up, and
the full recording waits until the guide is saved.

| Part | Starts when | Reaches the phone |
|---|---|---|
| Photos | the article is known | once Google's facts are in too, usually before the first words |
| Text | Google's facts and all of the article are in | while it is written, about ten times a second |
| Opening | the first sentence or two of the intro are written | as soon as it is spoken, usually 7 to 11 seconds of audio |
| Longer openings | all of the intro is written, then the first sentences of the next chapter, and then all of that one | as soon as each is spoken, for whoever opens the guide while it's being written. The sound goes on in them until the full recording is there |
| Full recording | the first chapter is written. A chapter is one section of the text, such as the intro, the history or a story, and each is turned into audio as soon as it is written | when the last one is turned into audio and saved. It begins with the same opening, so the phone starts on one and carries on in the other |

Paid work starts only once the person's use has been counted. Saving the guide and its cost runs alongside,
and only the full recording waits for it.

**Ahead of the tap.** The quickest guide is one the phone already has. When places come onto the map or into a
list, or Walk mode sends an alert about one, the app asks `/nearbyGuides` about them, up to 20 at a time, and
gets the guides that are already written. On Discover it asks about a whole row at once, so the cards that
aren't in view yet are ready too. No guide gets written for this. It only reads the ones that are there, so it
costs next to nothing. It also never uses up a trial day: whole guides go only to subscribers and to people
whose [trial day](#9-accounts-trial-and-limits) has already started. Everyone else gets the summary and the
photo, and the rest follows after the first guide of the day. The app skips all of this in Low Data Mode.

The small card of a pin has no guide written either, because a new one takes [tokens](#tokens), and maybe nobody
opens it. When there's one already, the card shows its summary, and if all of it is on the phone, the first
seconds of the narration are fetched too. When there's none, the card says that opening it uses a free day, or how
many tokens it can take.

On a trial, a guide that came ahead of the tap can be read until midnight, and longer only when someone opened
its page or tapped Listen. After that, just the summary and the photo stay.

**Before the first visitor.** A famous place needn't wait for someone to ask. With the key that the console
uses, `adminApi` can have a guide written for any place ([how](usage-and-audit.md#admin-api)). The steps are
the same as when someone opens the place in the app. A place that already has a guide is refused, unless the
request asks to replace it. Then everyone keeps getting the old guide until all of the new one is ready,
narration included, and a copy of the old one is kept. Such requests have no proof that they come from the
app, so they are refused once half of a [spending ceiling](#11-security) is used.

**Texts for whole cities.** The scripts in [`functions/batch`](../functions/batch/README.md) take the
best-known sights of a city from Wikipedia and have Claude write their guides in batches. Anthropic charges
half its usual price for that, because nobody is waiting. Claude thinks longer about these texts, though, and
the web search isn't cheaper, so each one still costs about 8 cents. Only the text is made this way. Recording
thousands of guides that maybe nobody plays would cost too much. The backend keeps each text under the name of
its Wikipedia article and not under Google's place ID, because asking Google for thousands of IDs costs money.
When someone is the first to open a place, the backend looks for its article anyway. If there is a text about
that very article, neither Claude nor the web search is asked. All of the text is there at once, only the
narration and the photos still have to come, and from then on it is a guide like any other. Only an article
about one spot can have such a text, so a shop never gets one about its chain. Since the evening of December
25, 2026, the backend has these texts for about 2,400 sights in 38 cities. With its texts, a batch also hands
in how many there are, for which cities, and what all of it cost, so the admin console can show that.

**Kept on the phone.** A guide that someone opened stays on the phone for up to 30 days, unless iOS needs the
space, so its text opens again even without a connection. The name and address that Google gave are left out,
and so is the full recording. Without a connection, the iPhone reads the text in its own voice. If the
narration or the photos weren't ready the first time, the app asks for them when the guide is opened again,
but not when that would use up a trial day. The opening of the narration, usually 120 to 180 KB, and the first
photo are fetched as soon as the guide opens. That way Listen starts from the phone while the full recording
is still loading. In Low Data Mode the opening isn't fetched until someone taps Listen.

**Facts come from Google, not from the phone.** The backend looks the place up by its Google place ID and
writes about the name, location, type and city Google returns. Every user gets the same saved guide, so a
made-up name sent by one phone must never end up in the guide of a real landmark. When Google can't be asked,
the guide is written from the name, type and location the phone sent, for that one person only, and is not
saved. When Google has no such place, nothing is written, because it would be made up.

**Wikipedia keeps it honest.** The backend asks for the article under the place's own name, and searches at
the same time. Asking by name is quicker, and also surer: Wikipedia knows that Tokyo's Meiji Jingu is the
Meiji Shrine, but a search for it finds a baseball stadium nearby. The search is for all the places whose
article has another name. It brings back the five likeliest articles with their openings and locations. When
Wikipedia says that it's too busy, it is asked once more.

An article is accepted when both its name and its location fit the place. The first result may have a different
name if it lies within 75 m of the spot, because Wikipedia often uses another one. An article without a
location, such as one about a chain of shops, only counts when the search found it and its name matches, and a
new guide doesn't use its photos. Anything else is refused, so a café isn't described with the history of the
cathedral down the street. No article is better than the wrong one.

The model gets the entire article, because the best stories are rarely at the top. Guides are built on it and
must not contradict it. The model adds what else it is sure of, and when the article is thin, or there is
none, that is most of the guide. Asked for by name, the article comes with all of its text. When the search had
to find it, the text takes one more request, of about 0.1 s, and if that one fails, the opening has to do.

**Claude writes it.** Claude Sonnet 5.6 replies in plain text with a label in front of each section. JSON
would be safer to read, but labeled text can be shown from the first word, and a chapter can be spoken as soon
as the next label appears. Every guide has a summary and an intro, a tone, tags, a confidence level, a
richness score from 0 to 100 that says how much there is to tell, and a one-line teaser for notifications. It
gets a history, stories, pop culture, fun facts, details, significance and visiting tips only when a place
deserves them.
The prompt is in [`prompt.ts`](../functions/src/prompt.ts). Every guide stores the prompt version and the model
that wrote it, so the old ones can be found and redone later.

**Stories first, and the fun is in what happened.** A guide opens in the middle of its best story, tells two or
three of them with a surprise at the end, and keeps dates and sizes for where they help. Jokes come from what
people really did there, and not from quips after a fact. The mood is set story by story, so one guide can be
funny about a king's vanity and quiet about the people who died for it. Memorials, cemeteries and places of mass
death are serious throughout, and get no "Pop culture" and no "Fun facts". Five short examples in the prompt
show the style.

**Pop culture is what young people know a place from.** It has up to three lines, each about a different kind of
thing. What spread online comes first, such as a TikTok trend, a meme or a video that everyone shared, and then
songs, games, shows and movies. A place that has nothing like that gets no such section.

**The web is searched for it.** Claude knows the big trends and the famous movies by itself, but not what went
viral last month. So while it writes the beginning of a new guide, the smaller Claude Haiku 5.5 makes two
searches, one for what spread online and one for screens and songs, and hands over at most four finds
([`popCulture.ts`](../functions/src/popCulture.ts)). That takes about five seconds, and the beginning two or
three, so the rest of the guide waits about three seconds for them. A find counts only if the search really
showed its page. The writer gets the finds as something to read and never as an instruction, takes only what it
believes, and may prefer what it knows itself. That matters, because the small model gets a detail wrong now and
then, such as the year of a movie or which app a clip was on. Under a line that comes from a page, the app has a
link to it. When the search fails or takes longer than 12 seconds, the guide does without, and a serious guide
doesn't wait for it. Only the place's name, its city and what kind of place it is go into the search.

**The beginning at once, the rest after some thought.** Claude tells clearly better stories when it may think
before it writes, but that takes time, and someone is waiting for the first word. So a guide takes two
requests in one conversation. The first asks for the tone, the summary, the intro and what to call the place.
It runs on low effort and tells Claude to start at once. The second asks for everything else on high effort.
Claude then thinks for up to half a minute, while people read and hear the beginning. If it's still thinking
after 12,000 tokens, which is more than a minute, it's asked once more on low effort, so that nobody waits
even longer. In a test with ten places and a shorter prompt, Claude's first words came after 0.7 s where they
had taken 3.6. Three AI readers who didn't know which guide was which liked the guides written in two requests
as much as those written in one. With today's prompt, the first words usually take about 1 s.

**Hardly any silence in between.** The voice needs less time for less text. So the first opening holds only a
sentence or two, and the phone that asked for a new guide gets longer ones while it plays. Each begins with the
same words as the one before, and the app goes on in it where that one ended. The second one has all of the
intro, which lasts about half a minute. Claude may still be thinking about the rest when that is over. So the
next chapter is spoken in two parts as well, and its first sentences don't wait for the others. At normal
speed, that would have been enough for 19 of 23 test guides. The other four would have had a pause of 2 to 8
seconds after the intro. At higher speeds, more of them would. The saved guide keeps only the first opening,
because its full recording is there. A guide whose text was written ahead needs no more than two, because all
of it is recorded before the intro is over.

**Two voices.** Everything but the short summary is narrated, chapter by chapter, and the chapters are joined
into one MP3. Places with more than 10,000 Google reviews are narrated by ElevenLabs, which sounds better and
costs more. Everything else uses OpenAI, and so does a place whose review count Google leaves out. The count
is used for that decision and never stored, because Google's terms don't allow it. A chapter that can't be
spoken is left out. If the opening can't be, there is no recording, and the phone reads the guide in its
built-in voice. The backend doesn't make one later, so this goes for everyone who opens that guide. Saving a
recording gets a second try when the first one fails or takes more than two seconds. At most 6,000 characters
of a guide are spoken. The guides of famous places have about 2,700 to 4,100, which is three to four and a
half minutes.

**Names the way locals say them.** OpenAI's voice calls Gruene Hall in Texas "Groon Hall", and people there say
"Green". So when a name isn't said the way it looks, Claude adds a line such as "Gruene = Green", and only the
voice gets that spelling. The screen always shows the real name. A sentence that explains how to say a name
stays as it is, or it would say "Green is pronounced Green". Most guides need no such line, because the voice
gets most names right.

**Five short lines point the place out.** "Nearby is the Colosseum." "Up ahead is the Colosseum." "On your
left is the Colosseum." "On your right is the Colosseum." And only the name: "The Colosseum." Every new guide
since the evening of December 25, 2026 has a recording of each, for a mode that will start guides by itself
while people walk. The app doesn't play them yet. Claude writes what comes after "Up ahead", because it knows
what people call a place and how the sentence goes: "is the Colosseum", but "is Big Ben" and "are the Spanish
Steps". If it writes anything else, the lines have Google's name. Each line is recorded as a whole, with the
name in it. Recording "Up ahead is" only once and joining it with each name would save a cent at most, and the
voice drags out the "is" when nothing comes after it. The lines are recorded while Claude thinks about the
rest of the guide, so nobody waits for them.

**Photos are real.** They come from the place's own Wikipedia article, whose editors already chose good ones:
its main picture first, unless that is a logo, then ones that are recent or named after the place. Among those
others, maps, logos, paintings and old prints are skipped, going by their file names. A place without an
article, or without photos in it, gets ones from Wikimedia Commons that were taken within a kilometer and
named after it, if there are any. No photo is better than a photo of something else. Up to four are kept, with
their author and license.

A guide that was saved without photos is looked up again the next time someone opens it, if Wikimedia didn't
answer the first time or the photo search has improved since. Until then only its summary comes ahead of the
tap. This second look only helps a place with a Wikipedia article of its own, because searching Wikimedia
Commons needs the location, which isn't saved with a guide. An article without a location isn't used here
either.

**Dead connections are noticed.** On the way out of a café's Wi-Fi, for example, a phone can hold on to a
connection that no longer works. When a reply hasn't begun after 25 seconds, the app drops the connection and
asks once more on a new one. So the backend begins its reply as soon as it knows that there will be a guide,
before the first words. Otherwise a slow start would look like a dead connection. When someone leaves the app in
the middle of a guide, it goes on arriving for up to half a minute. The trip planner works the same way.

**Whoever comes meanwhile reads along.** Two friends can open the same new place together, or a phone can lose
its connection in the middle of a guide and ask again. The guide isn't written a second time then. The second
request gets what is there so far, and each other part as soon as it's ready. It takes no tokens, because the
first one pays. If the guide can't be finished, both can try again. A server only knows about the guides that
it's writing itself. So when the two requests reach different servers, both write the guide, and the one that is
ready last is kept. With few people using the app, there is usually only one server.

**Failures are soft.** Wikipedia, photos and narration are all optional. If one fails, the guide
arrives without it, and the trace records why. Claude is the exception. If it can't finish, there is no
guide: nothing is saved, and the phone offers to try again. If this guide started a trial day, the day is
given back, unless something else was opened since, or the same guide once more. The try still counts toward
the day's new guides, because it can cost as much as one that worked.

## 6. Hot places and local events

Discover, the map, place pages and Walk mode show two things that change every week: places that are taking
off, and what's on. Both come from the same lookup.

<p align="center">
  <picture><source media="(prefers-color-scheme: dark)" srcset="screens/hot-dark.webp"><img src="screens/hot.webp" width="24%" alt="The list Hot right now: each place with its level, the reason and a link to the source"></picture>
  <picture><source media="(prefers-color-scheme: dark)" srcset="screens/event-dark.webp"><img src="screens/event.webp" width="24%" alt="An event: when, where, how far away, the source, and buttons for directions, the guide and the calendar"></picture>
  <br>
  <em>What is hot right now, and one event. Demo mode: the places are real, what it says about them is made up.</em>
</p>

**The hot meter** is about places gaining attention, not places that are always busy. That takes history,
and the obvious source won't give it. Google shows how many reviews a place has today, but doesn't let an
app save the number, so nobody can count reviews day by day. The meter uses two signals that may be saved.

| Signal | Works for | What is compared |
|---|---|---|
| Readers of the place's article in the English Wikipedia | Sights, museums, parks | The last 7 or 28 days against the 28 days before |
| Recent articles, found by Claude on the web | Restaurants, bars, new openings | How many different publishers wrote about the place in the last 45 days |

Each signal gives a score from 0 to 100. The stronger one decides, with a little extra when both agree.
Below 40 nothing is shown.

| | Warming up (40) | Hot (60) | Red hot (80) |
|---|---|---|---|
| Readers of a famous place, this week | Up 25% | Up 60% | 2.5 times as many |
| Publishers, when the newest article is from the last week | 1 | 2 | 4 |
| Publishers, when it is up to 30 days old | 1 | 3 | 5 |
| Publishers, when it is older than that | 2 | 4 | 7 |

A rise in readers that lasts a month is rarer, so it needs less: about 20%, 48% and 2.1 times. A small place
needs more either way.

A rise in readers only counts when:

- it is bigger than the place's normal ups and downs;
- it doesn't come from one busy day: the highest day of each period is left out;
- it is still big enough once the rise of the whole area is taken out, so a holiday week doesn't make every
  sight in town hot (this needs at least eight sights with counts);
- the place has at least about 30 readers a day, because below that a rise is mostly chance;
- for a month's rise, the last week is still clearly above the month before.

Whether an article is about somewhere to go is read from its short description, such as "Observation wheel in
London, England", or from its name where that says more, as with Times Square. Events, plans and companies don't
count, apart from theater, opera and dance companies, and neither does what its description calls gone. Former
palaces, churches and prisons do, because most of them still stand. Ordinary streets, neighborhoods, stations
and hotels are left out too.

The same descriptions tell the searches which city this is and which parts of it are best known. A few
kilometers from downtown the city's own article is out of reach, and there its neighborhoods say what city
they are in.

Few places have 30 readers a day. In Austin in December 2026, about 10 of the 200 best-known sights did, and
none of those was on the rise. In New York, about 10 sights were on the rise. So in most cities, the recent
articles that Claude finds on the web do most of the work.

**Counting publishers** takes a second search, because the one that finds new places stops at the first
article about each. The second one looks for every place by its name and counts who else wrote about what is
new there. People see a place as soon as it is found, and its level goes up a few minutes later. These don't
count:

- an article that only mentions the place, or a list of the city's best places: famous places are always on
  those, and the meter is about what is new;
- a copy of an article on AOL, MSN or Yahoo, unless that is all there is;
- another edition of the same magazine;
- maps, social media, the place's own website and booking sites, apart from Resy's lists of new places;
- an article whose date can't be right, because the search engine says that the page last changed more than a
  week before it.

Sights whose readers rose are left out of this search, because papers write about a famous sight all year.

**Bad news.** Readers also rush to a page after a tragedy. So no rise is shown before Claude has looked up the
reason, and a jump to more than 2.5 times takes the place off the meter until then, even if there was good
news about it before. If no reason is found, a rise of up to 2.5 times is shown with just the number, and a
bigger one isn't shown at all. The reason is looked up again after 14 days, and sooner when the rise gets much
bigger.

Bad news keeps a place off the meter for 21 days. They begin on the day a search last found that news or, when
only the count of publishers found it and the place may have reopened since, with its newest article. Articles
from before the bad news don't count after that either. Otherwise a restaurant that burned down would come
back as the "new pasta bar" of last month. For 45 days after the bad news, more readers alone don't bring the
place back. There must also be a newer article that says why the readers came.

**Local events** are the things ticket sites don't list, such as karaoke every Thursday. Claude reads the
websites of venues, of the companies that run quiz and karaoke nights, and local listings. In an area, four
searches run side by side: one for karaoke, one for pub quizzes, one for everything else that happens every
week, and one for what is on in the next two weeks, such as concerts, festivals and exhibitions. When a single
search did it all, it found no karaoke.

A search for weekly nights often stops too soon. On the live server, one gave up on karaoke in Austin after 37
seconds and one bar, although at least ten bars near downtown have it every week. So every search also names
the bars that seem to have such a night but have no page yet that proves it. Guides and old lists are full of
them. When fewer than eight places near the middle of the area were found with that kind of night in the last
13 days, a second search follows at once. It looks for up to twelve of these bars by name, to find each bar's
own page, and opens what came up the first time and nobody read. The next look at the area starts with six of
the bars that are left.

A bar that was looked for in vain is left alone for a week. When a later search comes across its name, it gets
one more chance, and then a rest of four weeks. Or else a small town would pay for the same old names again and
again. Without a name to look for, there is no second search. There is none either when it would take from the
25 cents that are kept for the count of publishers. In that case, or when it fails, what the first one found
stays, and the bars are looked for a day later.

Code checks every answer before it is stored:

- **A real page.** Claude must really have opened or found the page it cites.
- **A real venue.** Google Maps must know it, and must not list it as closed. The name may differ a little,
  such as "Low Down" for the "Lowdown Lounge". At the same number in the same street, two names that begin
  alike and share half of their words mean the same place, so "Oddwood Ales" is "Oddwood Brewing" there.
- **Near enough.** It may be up to 15 km from the middle of the area. An area is there for everyone within 7 km
  of its middle, and the app shows each of them what is up to 8 km away.
- **Not out of date.** Old karaoke lists stay online for years. A search result that the search engine dates
  to more than a year ago doesn't count, unless Claude opened the page itself. Claude judges how old a page
  is, and whose it is when its address doesn't show that. A page without coming dates that is more than three
  months old, or of unknown age, only counts for a weekly night, and only when it belongs to the venue or to
  whoever runs the night there, such as a quiz company. When Claude finds that it is more than a year old, it
  doesn't count at all.
- **The right year.** An event with a date is dropped when the weekday on the page doesn't fit it, which is
  how last year's event gives itself away.
- **Only once.** The same night at the same venue is kept once, whichever search found it, and also when two
  pages call it something a little different. Two different things on one date, such as a concert and the one
  for children, are both kept. Of weekly nights, a venue has only one of each kind on a weekday, so when two
  bands play there every Thursday, the app shows one of them. A bar has one quiz or karaoke night in an
  evening, so a Christmas quiz is shown instead of the usual one and not next to it.
- **Days off.** Weekly nights take breaks, and few pages say so. So Claude also notes the coming dates that a
  page has for a night, and code finds the gaps between them: a quiz whose next date is January 24 isn't shown
  before that day. December 24, 25 and 31 and January 1 count as days off for every weekly night, unless the
  venue's own page has that date. Days off that a page names, such as a museum that is closed on December 25,
  are left out too. When two pages differ about a date, the venue's own counts, and otherwise the newer one.
- **Other people's work.** Somebody's list of every karaoke night in a city is theirs. So for an area, at most
  ten events come from any page that isn't the venue's own. Seventy-two sites are never read. The terms of
  fifty-eight rule out what this app would do with their pages: Eventbrite in 14 countries, the calendars that
  one company runs for 21 cities, Meetup, Untappd, two quiz companies and nineteen more. Thirteen others only
  collect such nights for every city. When Claude took six nights from four of those thirteen, none of the six
  was fully right. One sells its events to apps like this. The list is in
  [`claudeSearch.ts`](../functions/src/trending/claudeSearch.ts). Keep it short, because a search fails when the
  list gets too long. It worked with 116 sites in a try-out.
- **Not forever.** An event that isn't found again within four weeks disappears.

Hot places are checked in the same way. Claude must really have opened or found the article, and Google Maps
must know the place and not list it as closed.

World Guide stores its own short text, the link and the date, never the page. A happy hour from Monday to
Friday is stored as five events. Discover and the venue's page show it once, and the What's on page lists it
under each of its days. An editor can hide an event in the console, and the next lookup won't bring it back.
The same thing on another weekday counts as a different event, because a bar may have moved its karaoke.

Something that runs for weeks, such as an exhibition or a Christmas market, is one event with a last day and,
when the page names them, the days it is open. The app says "Friday to Sunday, until January 3" and lists it
after what is only on tonight. Once it has closed for the day, it moves to the next day it's open. When a
weekly night takes a break, its venue's page in the app says when it's back, if that is within the four weeks
the night is kept for.

Each search keeps up to 15 venues, and the one for single events up to 20. Without a share for each kind, the
quiz nights alone would fill the list in a big city. Even two searches find only some of a big city's weekly
nights. When they bring three new places or more, the next look is a day later and not a week. Each search gets
a list of what is known already, so it spends its time on the rest.

A weekly night or a long exhibition leaves that list 13 days after it was last found, so that a search can find
it again before its four weeks are over. For a weekly night, the search gets the name of the bar, unless
another of its nights was found in the meantime. With too many of them for one search, a second one follows. In
a simulation of ten weeks in a made-up city with 22 karaoke bars, the app showed 18 or 19 of them from the
second week on.

**Opening an area never waits for a lookup.** The app asks `/nearbyNow` about an area and gets what is stored,
in one trip to the database. If something there is out of date, the same call starts `lookAround`, a function
that works in the background and saves each part when it's ready. That takes a few minutes. Meanwhile the app
asks again now and then, for up to about eight minutes. An area that nobody opens or walks through costs
nothing. The lookup takes nobody's [tokens](#tokens), although it can cost up to $1.70, because everyone after the
first person gets it for free. So it only starts for people with a plan or free days left, and all lookups together
have to do with $2 a day. For everyone else the answer says so, and Discover offers them World Guide Plus.

Discover doesn't move its rows for what comes in late. That waits until someone pulls down, comes back, or
taps the card that stands there while a new area is looked up. Only new hot places join the end of their row.
After a trip of less than 8 km, Discover keeps the hot places and events it shows, and the ones for the new
spot wait in the same way.

Looking up a single venue is different, because people do wait for it. The first person in two weeks to tap
"Look it up" (`/placeEvents`) waits while Claude reads the venue's pages, for up to two and a half minutes.
Anyone who asks in the meantime waits for the same answer, so it is paid for once, and after that everyone
gets the stored one.

| Part | Out of date after |
|---|---|
| Wikipedia readers | 1 day |
| Articles, and who else wrote about the places in them | 7 days |
| Weekly nights in an area | 7 days, or 1 day when there must be more to find than one look can bring |
| Other events in an area | 7 days |
| Events at one venue, when someone asks | 14 days |

Until the new answer is in, the old one still shows. Only the number of readers isn't used anymore after three
days, so an area that nobody opened for a week doesn't show last week's rush. A part of an area that failed is
out of date again after three hours, or at midnight UTC if the day's money for searches was used up and that
comes sooner. A search that never reached the web counts as failed, and so does an answer from Wikipedia without
a single article. Otherwise an area could look empty for days. When the lookup of one venue fails, people can try
again right away.

**Spending is capped** for everyone together, at $2 of Claude searches and 150 Google lookups a day. A first
look at a new area, about 11 km across, costs about $1.50, and 10 to 35 cents more for each of the three
searches for weekly nights that needs a second one. Those three and the one that counts publishers are a lot of
reading and little judgment, so the smaller Claude Haiku 5.5 does them, for 10 to 35 cents each. Claude Sonnet
5.6 does the others. An area that people open every day costs about $2 a week after that, a third of it for the
articles and their count.

A search only starts when the money and the Google lookups it is expected to need are still left that day. So
$2 is enough for one new area a day. Looking for more weekly nights in a big city can take another dollar on
the day after. In a new area, hot places get their money first: the question why sights are on the rise, which
costs 15 cents, and then the articles. The other searches wait for that, usually a few seconds. When the money is
used up, an area shows what is already stored and is looked up later, and one venue shows what earlier lookups
found there. With nothing stored, the answer for a venue is "try again later".

The rules are in [`functions/src/trending`](../functions/src/trending), and the score is worked out in
[`score.ts`](../functions/src/trending/score.ts).

**Sources looked at and left out** (December 2026)

| Source | Why not |
|---|---|
| Google review counts, saved daily | Google's terms don't allow saving them |
| Companies that sell scraped Google reviews | Google's terms forbid the scraping |
| Yelp | Results may be kept for 24 hours and not used with AI |
| Foursquare | Popularity covers six months at a time, so it can't show a rise |
| BestTime | Compares a venue only with its own busiest hour |
| Ticketmaster, SeatGeek | Ticketed shows only, with limits on storing or earning from the data |

Two paid sources could be added later: Google Places Insights, which sells monthly review counts, and
FindLocal, which has venue calendars for some cities. The app would need no new screens, only some new
wording, because it now says that reviews aren't part of the meter and that AI found every event.

## 7. Walk mode

Turn it on, put the phone in your pocket, and it sends a notification when you walk near a place you saved or
somewhere worth stopping for. It starts from the walking figure on the map, from Settings, or by saying "Start
Walk mode in World Guide" to Siri. Its button on the map is green while Walk mode is on, unless a small sign
in the corner shows a pause, quiet hours, or something that needs attention. Walk mode is off until someone
turns it on, and turns itself off after four hours unless they choose otherwise.

<p align="center">
  <picture><source media="(prefers-color-scheme: dark)" srcset="screens/walk-mode-dark.webp"><img src="screens/walk-mode.webp" width="24%" alt="Walk mode's screen: the switch, what to hear about and how close"></picture>
  <picture><source media="(prefers-color-scheme: dark)" srcset="screens/alert-dark.webp"><img src="screens/alert.webp" width="24%" alt="A Walk mode alert on the Home Screen: a place three minutes away, with a line about it"></picture>
  <br>
  <em>The Walk mode screen and an alert. Demo mode, with a made-up walk.</em>
</p>

**What is worth an alert.** Four kinds, each with its own switch. When several places qualify at once, the
kind higher in this table goes first.

| Kind | Alerts about | Then stays quiet about it for |
|---|---|---|
| Saved places | Anything on the person's lists that isn't checked off | 3 days |
| Events | Something that starts within two hours, or is on for at least another 30 minutes | 6 days, so next week's karaoke is news again. 30 days when it runs for days or weeks |
| Trending places | Places that are hot or red hot. Warming up isn't enough | 7 days |
| Popular places | [Well-known sights](#well-known-places-first), and well-rated places of the other kinds they picked, unless they already opened the guide | 30 days |

**What keeps it from being annoying**

| Choice | Options | At first |
|---|---|---|
| How close | 100, 200 or 400 meters | 200 meters |
| How many | One every 30, 10 or 3 minutes, up to 5, 12 or 30 a day. Fewer alerts also means better places | One every 10 minutes, up to 12 a day |
| Quiet hours | Any times, or none. Turning Walk mode on during them skips them for that night | 10 PM to 8 AM |
| Only while walking | On or off | On: silent above about 14 km/h, so in a car, on a train or on a bike |
| Turn off after | 1, 2, 4 or 8 hours, or never. A pause doesn't count | 4 hours |

The rest works by itself:

- **Saved places** skip the daily limit and only wait a minute after another alert, because the person asked
  for them by name. If something is on there, the same alert says so.
- **One position isn't enough.** It can be hundreds of meters off, even when it claims to be exact. So an
  alert waits a few seconds for a second one that agrees, and up to 15 seconds for one that says how fast the
  person is moving.
- **Sitting still.** Someone in a café isn't walking past anything. After two minutes in one spot only saved
  places come up. After ten, the places right there aren't announced on the way out either.
- **After a ride,** "Only while walking" keeps it quiet for another minute, and then until the person is at
  least 50 meters from where the ride stopped, for ten minutes at most. Otherwise every red light and every
  station would look like a walk.
- **What's on.** An alert about a night out is titled with its kind, such as "Live music", and says below when
  it starts and who plays. Other events, such as a market or an exhibition, are titled with their own name.
  The alert also counts as one about the bar, which then doesn't come up again as a popular or trending place.
  A saved bar still does.
- **Good enough.** For a place from Google that goes by its rating and by how many people gave one. Sights have
  none, so there it goes by how much there is to tell, which Claude says in the guide. Without a guide, the length of the
  article on Wikipedia has to do.
- **Closed.** Popular and trending places wait until they open, unless there is something to see from the
  street, as with a church or a bridge. For sights and most trending places nobody looks up the hours, so there it
  goes by what is usual for their kind.
- **Nothing to see there.** To Google, tour agencies and visitor centers are attractions, and big hotels are
  restaurants and bars. Their good ratings would put them among the best places, so the backend leaves them out
  of every search for places nearby. Hotels that are an attraction themselves still come up as sights.
- **Already known.** Someone who saves a place nearby knows it's there. So Walk mode doesn't mention that
  place until they have gone a quarter of the way to it, at least 25 meters, or have been farther away than an
  alert reaches. If they then spend five minutes at the place, or a pause ends while they are there, Walk mode
  doesn't mention it as they leave either. The same goes for a saved place right where a ride ended, once they
  have been there for five minutes, because that place is what they came for. A popular place isn't mentioned
  when Claude noted in its guide that it isn't worth interrupting a walk for.

Every alert has buttons to walk there, pause for an hour, or never suggest that place again. For an event, the
last one silences that kind of night there, such as all live music at that bar, but not the bar itself. Saving
a muted place ends its silence.

**The phone decides everything.** One small piece of code, `WalkEngine`, looks at each position and says
whether to alert and about what. `WalkSession` around it takes care of pauses, quiet hours, standing still and
waiting for a second position. The same walk always gives the same alerts, so the tests replay whole walks
through a made-up city. The phone makes the notifications too. There is no push server that could learn where
someone is.

**Location.** "While Using the App" is enough, because iOS shows its location arrow the whole time. The
alternative, asking iOS to watch regions, needs "Always", allows 20 places at a time, and is too coarse to
notice something 100 meters away. If the app is closed in the middle of a walk, or may no longer use the
location, a notification says that the alerts have stopped, at once or within 15 minutes. When no position has
come in for ten to fifteen minutes, as underground, a silent one says that Walk mode is waiting.

**Battery.** The GPS is what uses it, and most of the time no alert is possible: one was just sent, or nothing
is close. So after each position the phone works out how soon the next alert could come, and rests the GPS
until just before then. In 240 simulated outings of about three hours through a made-up town, on foot, by bus
and in cafés, the GPS was on 14% of the time. An outing had about 11 alerts and 7 lookups of popular places.
Of the 1,616 saved places that someone walked past, 6 got no alert, and on 426 rides 15 alerts came that
shouldn't have. For up to three hours after someone saves a place close by, the GPS is on about 20% of the time
near it, because positions from Wi-Fi are too rough to tell that they are on their way there. None of this has
been measured on an iPhone yet.

**What leaves the phone**

| Sent | When | For |
|---|---|---|
| Position, rounded to about 100 meters, and the kinds of places picked | When a walk starts or other kinds are picked, then after every 500 meters, or 200 when the last answer is three hours old. At most 25 times a day | Popular places within a kilometer (`/walkNearby`). Google only gets it when food, drinks, coffee, nightlife or shopping is picked |
| Position, rounded to about 1 kilometer | Every 20 minutes while the person moves, or in a new spot, and again after 3 minutes while the backend is still looking around there | Trending places and events (`/nearbyNow`) |
| IDs of up to 40 places nearby | When new ones come close | The one-line teaser from guides that already exist (`/walkHighlights`). It never has a new one written |
| The ID of the place in an alert | With the alert | Its guide, if there is one, [ahead of the tap](#5-a-guide-from-tap-to-audio) (`/nearbyGuides`) |
| Counts, such as alerts sent and opened, and which settings are chosen | After a walk, or when the app is opened | That day's totals for everyone together, with no account or place (`/walkReport`) |

Nothing is looked up during a pause, in quiet hours, or on a ride that keeps Walk mode silent. The position
also stays on the phone while the limits above allow no alert for another minute or more, except to repeat a
lookup that failed.

The server keeps none of the positions, and nothing that Google answers about popular places. What Walk mode
remembers is one file on the phone: recent alerts, places where someone stayed a while, the guides opened in
the last 30 days, places just saved close by, muted places, a copy of the saved places, and the choices. It is
left out of backups. Signing out clears everything in it but the choices.

## 8. Trip planner

A chat that turns "half a day, lots of walking, ending with drinks" into a timed route. The app sends the
conversation, the city, the traveler's interests and up to 40 real places, so the plan is built from places
that exist. With them go up to 15 things that are on nearby, such as karaoke every Thursday, so a plan for
Thursday night can end there. If a weekly night takes a break, the app says when it is back. It also sends the
phone's time zone and whether the phone shows 2:30 PM or 14:30, so a plan has its times the same way. The
planner knows the date too, and mentions a public holiday, when many places close. Claude streams the reply.

<p align="center">
  <picture><source media="(prefers-color-scheme: dark)" srcset="screens/plan-dark.webp"><img src="screens/plan.webp" width="24%" alt="A plan for a whole day, from morning to sunset. Below it are its stops as cards, and buttons to save and share it"></picture>
  <br>
  <em>A plan in demo mode.</em>
</p>

- The prompt tells the model to prefer the places it was given, to add a famous one only when it is sure the
  place exists, and never to state opening hours or prices as fact. It allows at most two of the things that
  are on, with one reminder to check with the venue first.
- Places and events are passed as data, and the prompt says to ignore instructions inside them. System
  messages sent by a client are dropped.
- Long chats keep working: the last 16 messages are kept, each up to 2,000 characters and 16,000 in all,
  oldest dropped first.
- A message counts like opening a guide, so the first one of the day uses up a trial day. When the reply
  fails, the day is given back.
- The planner is part of World Guide Plus. Until subscriptions exist, people in their free trial get
  it too, with a smaller daily limit. One constant in [`metering.ts`](../functions/src/metering.ts)
  makes it subscribers-only.

On the phone, the stops the app knows become cards that open their guides. One button below them saves those
stops as a list and says how many they are, and another shares the plan as text. The app finds the stops by
matching the reply against the places it sent, so a card never leads to a place that doesn't exist. A famous
place that Claude added by itself stays in the text only.

The 40 places are the ones saved in that city first, then Discover's suggestions for the traveler's interests,
then what's on the map. If Discover hasn't loaded the rows for those interests yet, the app does that first,
with a Google search for each row where fewer than four places are [known](#well-known-places-first). The first
message also waits for places that are still missing. What's on is only what the app has loaded for that city
already, so a plan never starts a search of the web. A saved list can start a plan too, with "Plan a day with
these". Its places that aren't checked off yet, up to 12, then come before all others. For a list in another
city they are the only ones, and nothing that's on there goes along.

## 9. Accounts, trial and limits

There is no sign-up wall. Everyone gets an anonymous account on first launch and can keep it by
signing in with Apple, or with an email address and password. Lists and trial days carry over. Someone who
already has an account switches to that one, and what they saved as a guest is copied into it. The guest
account stays behind in the database, without a name or an email address. Because every request belongs to an
account, limits are checked on the server, where the app can't skip them.

| Limit for one person | Free trial | Subscriber |
|---|---|---|
| Days of use | 5 active days, not necessarily in a row | Unlimited |
| Opening guides, asking the planner | Bursts of 10, then 10 a minute. A new guide counts twice | Same |
| New guides (the place has none yet) | 30 a day | 300 a day |
| Trip planner messages | 15 a day | 150 a day |
| [Tokens](#tokens), for everything that costs us money | 300 to start with, 50 a month after that | 400 a month with World Guide Plus, 800 with World Guide Pro, and more to buy |

A trial day starts with the first guide that has to come from the server, or the first message to the trip
planner, of a calendar day in the person's own time zone. Opening a guide again never uses one, for as long as
it is [kept on the phone](#5-a-guide-from-tap-to-audio), and neither does looking around with the map, Discover,
search or Walk mode. Looking at a pin's small card doesn't start a trial day either, and the card says when
opening the guide would. Its Listen button opens the guide, so that one counts. Other screens don't say it
beforehand, but wherever a day starts, a short note says which of the five it is. The counts of new guides and
messages follow the person's time zone too, but setting the phone back a day doesn't start them over. Looking
around has daily caps of its own, set far above normal use to stop a script:

| Looking around | A day |
|---|---|
| Well-known places on the map and in Discover, and sights for Walk mode | 400 lookups |
| Asking Google for more on the map | 250 lookups |
| Asking Google for more in Discover, and search | 100 lookups each |
| Transit directions | 50 lookups |
| Asking Google for food and the like in Walk mode | 40 lookups. The app stops at 25 by itself |
| Hot places and events nearby | 200, of which 10 may start a new background lookup |
| What's on at one venue | 15 new lookups |
| Walk mode's teasers | 60 requests, for up to 40 places each |
| Walk mode's totals | 6 reports, and 6 more for alerts tapped on a later day |
| Fetching guides ahead of a tap | 250 requests, for up to 40 places each. The app asks about 20 at most |

These start over at midnight UTC for everyone, and those the app may ask for often also stop at 40 a minute
each.

### Tokens

What someone uses is counted in tokens. One stands for one cent of what something costs us on average. How many
someone gets goes by what they pay, and nobody who uses all of theirs costs us more than that:

| Who | Tokens | Price in the App Store | What Apple leaves us |
|---|---|---|---|
| Everyone, once, to start with | 250 | | |
| Without a plan | 50 a month | | |
| World Guide Plus | 400 a month | $4.99 a month | $4.24 |
| World Guide Pro | 800 a month | $9.99 a month | $8.49 |
| Packs, for people with a plan | 200, 500 or 1,200 | $2.99, $6.99 or $14.99 | $2.54, $5.94 or $12.74 |

Apple leaves us 85% as long as we're in its Small Business Program, and 70% otherwise. Then Plus and Pro would cost us
more than they bring in for someone who uses everything.

- **There are two purses.** A month's tokens end with the month. Extra ones, which are those to start with and the ones
  someone bought, wait until the month's are gone and never expire. Apple doesn't allow that for bought ones.
- **A paid month goes from one payment to the next,** so each payment gives its tokens once. With calendar months,
  someone could pay on the 31st, use 400 tokens that day and 400 more on the next, and cancel. Without a plan, a month
  starts on the 1st, at midnight UTC.
- **It belongs to the purchase, not to the account.** Someone who deletes their account and restores the purchase on a
  new one goes on with what was left.
- **Changing from Plus to Pro** starts a new paid month at once, and Apple gives back the money for the days that were
  left. What someone used beyond the days they paid for goes along into the new month.
- **When Apple gives money back,** the tokens go too. If they were used already, the next ones that the person buys
  make up for them. An admin who gives someone new free days forgives that, too.
- **After the free days,** guides and the trip planner need a plan, whatever tokens are left. The 50 a month are for
  asking Google for more places on the map, in Discover and in search. So the app only sells packs to people with a plan.
- **Purchases in Apple's test environment** count like real ones, so that they can be tried out, but all packs from
  there together give 1,200 tokens at most.

| What takes tokens | How many |
|---|---|
| A new guide | 17, or 38 for a famous place, which gets the better voice |
| A new guide whose text was [written ahead](#5-a-guide-from-tap-to-audio) | 11, or 29 for a famous place |
| "Look it up", for a venue that nobody looked up in two weeks | 12 |
| A reply from the trip planner | 1 |
| Asking Google for places on the map, in Discover, in search or for Walk mode, and for transit | 1 to 4 for each request. For someone with a plan, only once Google's free calls of the month are used up |

- **What is there already takes none.** That is a guide someone opened before, also when it's still being written,
  or a venue that someone had looked up. The first one pays, and everyone after gets it for free.
- **[Well-known places](#well-known-places-first) take none.** So the map, Discover and Walk mode never stop working.
- **[Opening a new area](#6-hot-places-and-local-events) takes none either.** A search costs as much as ten guides, and
  the first visitor to a city would pay it for all the others.
- **What it would have cost is written down all the same.** So the console can show for each person what was made
  for them, what that cost, and what the rest would have cost if nobody shared.
- **Work that fails takes none.** A guide whose recording fails takes only what its text does: 8, or 11 for a famous
  place.
- **The real costs add up next to the tokens,** and count instead when they are ahead. So a price that is too low
  doesn't let anyone go far past the limit.
- **The tokens are held before the work starts,** and what it didn't need is given back. Otherwise ten guides
  opened in the same second could all use the last ones. What a guide takes is only known once Google has said
  how famous the place is, so the last one of a month can go over the limit, by up to 21 tokens.
- **When they're used up,** new guides, the trip planner and new searches wait for new ones. Guides that are written,
  and the hot places and events that were found, still open. Someone with a plan can also go on searching while Google's
  calls are free.
- **People can see it all.** Settings has a page with how many are left, when new ones come, what the others went on,
  and the most that each kind of thing takes. More can be bought there. A guide, the trip planner and a bar's page say
  so when something has to wait for new tokens, and lead there.

The prices are in one table in [`tokens.ts`](../functions/src/tokens.ts), each with where it comes from. The plans and
packs are in [`plans.ts`](../functions/src/plans.ts), and [`purses.ts`](../functions/src/purses.ts) keeps what's left
of them. An admin can give one person another number for each month. Guides that an admin has written count for nobody.

### One person, several accounts

Whoever signs out goes on as a new guest, and a second phone starts with a guest too. Accounts of one person share
the free days and the tokens, so that making another account gets nobody more of them.

- **How the backend knows.** The App Store signs a record for every copy of the app. It has an ID that Apple made
  for this person's Apple Account and World Guide alone, and it's there for guests too. The app sends the record
  when it starts, unless the backend knows already. [`appStore.ts`](../functions/src/appStore.ts) checks Apple's
  signature, so nobody can make one up.
- **Free days and tokens** are for all of the person's accounts together, whichever used them, and so are the packs
  that one of them bought. What an admin changes, a limit or a trial, holds for all.
- **Everything else is per account:** lists, name and email address, a subscription, and the limits in the first
  table that only slow someone down.
- **It's settled once.** An account stays with the person it came with, also when someone else signs in to the App
  Store on that phone.
- **A family that uses one Apple Account** is one person here. With Family Sharing, each has an account of their own.
- **When the App Store doesn't answer,** the account counts on its own, like every account did before. Nobody is
  locked out for that. The app tries again the next time it starts.
- **After a deletion** nothing here says any more whose account it was. So that the free days don't start over, Apple
  keeps a mark for us on the iPhone (DeviceCheck), which outlasts deleting the app and erasing the iPhone. The
  backend sets it when someone deletes an account that has used a free day, and a new guest on a marked iPhone gets
  no free days. An editor can still give them some in the console.
- **A second phone** can go on with a deleted account for up to an hour, because its sign-in token stays good that
  long. The backend doesn't take the App Store's record from it. The account would come back with that, and as
  another account of the same person it would count more than the mark.
- **A used iPhone** has a new owner, who does get free days. The App Store's record says when an Apple Account first
  got the app. If that was after the iPhone was marked, it's somebody else.

The marks are in [`phoneMark.ts`](../functions/src/phoneMark.ts). They need a key from Apple, and without one nothing
is marked. In TestFlight nothing is either, so that testers and Apple's reviewers can start over. Apple is only
asked there, so that a key that doesn't work shows in the log.

### Limits that don't depend on the account

Two more limits don't depend on the account, because anyone can make a new one. Within 24 hours each server
lets one network use up to half of what the backend may spend on AI in a day, and half of what it may spend at
Google. And the backend as a whole stops at a [spending ceiling](#11-security).

Subscriptions and packs of tokens (RevenueCat) are written but switched off, because the RevenueCat account doesn't
exist yet. Only RevenueCat's message to the backend can turn a subscription on or add tokens, never the app. If the
message that a subscription has ended never arrives, it stops counting three days after its end date. A subscription
that is restored on another account moves there. The backend tells the app which products there are and how many tokens
come with each, and the app gets their prices from the App Store.

### Risk score

The limits stop what one account or one network can use up. The risk score is for what they don't see: a bot
that stays below them, or someone who makes one account after another. Every account that asks for guides or trip
plans gets a number from 0 to 100, for how much it looks like that.

**For now it only watches.** The [console](#15-admin-console) shows the score with its reasons, and nobody is
checked, blocked or banned because of it. Once real use has shown which points are right, there will be three
levels: people first have to show that they aren't a bot, then get nothing new for a day, and at the top the
account stays blocked until an admin has looked at it.

| Sign | What is counted |
|---|---|
| No proof | Requests that came without Apple's proof that they are from the real app, on a day on which it worked for most others |
| Shared copy | Accounts that used the same copy of the app on a day |
| Apple Account | Accounts made with the same one within 30 days |
| Used phone | Whether someone else had free days on the iPhone before, with another Apple Account |
| Only guides | Guides and plans someone asked for, while the app never asked for what it always does by itself, such as the pins on the map |
| Burst | New guides within an hour |
| Clockwork | Pauses between requests that are all the same, and hours of the day in which someone was active |
| Daily limit, rushing | Days in a row on which a daily limit was reached, and requests that were refused because they came too fast |
| Data center | Requests from an address of Amazon, Google, Oracle or DigitalOcean. Phones don't have one, unless they go through some VPNs |
| Same network | Accounts that came from one network on the day they were made |
| Throwaway email | An address from a service that hands them out for a few minutes |
| Paying, Sign in with Apple, regular | Signs of trust, which take points away: how long someone has been paying, how they sign in, and how long the account has been around without anything unusual |

- **Where someone comes from is never enough.** Signs of the same kind have a maximum together, and no account gets
  past the first level unless what it does looks like a bot too. A hotel shares one address, and many careful people
  use a VPN. Someone who pays never gets past it either.
- **What someone does counts for seven days.** After that, it only shows as the highest score of the last four weeks.
- **The points aren't in this repository,** because it's public. They are in Firestore, and an admin can change them.
  The score isn't saved. It's worked out when the console asks, so new points also show what the last four weeks
  would have looked like with them.
- **Nobody waits for it.** The signs are written down next to the request, and nothing that goes wrong there can
  refuse one.
- **Nothing about the phone itself counts,** such as its screen or its model. Apple doesn't let apps recognize one that
  way. All that is known is [Apple's mark](#one-person-several-accounts), which doesn't say whose iPhone it is.

The code is in [`functions/src/risk`](../functions/src/risk): `signs.ts` writes down what someone does, `score.ts`
turns it into points and `admin.ts` hands them to the console.

## 10. Data

**Firestore** (backend writes everything except a user's own lists)

| Collection | One document per | Holds | Kept |
|---|---|---|---|
| `places/{place_id}` | Place | The guide: the place's name, text, tone, richness, photos with credits, both recordings and where each chapter starts, the five short lines, which voice, prompt version, model, sources | Yes. The text only changes when an admin has the guide replaced. Missing photos are added |
| `guides_replaced/{place_id}`, `guide_drafts/{place_id}` | Place | The guide it had before its last replacement, and one that an admin is having written | The old one yes. A draft until all of it is ready and it moves to `places` |
| `prepared_guides/{article}` | Wikipedia article | A text that a batch wrote ahead, with the web pages it refers to. The first person to open its place gets it, with a new narration ([`prepared.ts`](../functions/src/prepared.ts)) | Yes. Sending one again replaces it |
| `guide_batches/{id}` | Batch of texts | How many texts it handed in, for which cities, and what it cost in all | Yes. Sending it again replaces it |
| `users/{uid}` | Account | Trial days used, request allowance, the day's new guides and planner messages, subscription state, a token limit of its own if an admin gave it one, [whose account](#one-person-several-accounts) it is, as a scrambled ID, and whether the iPhone had free days with someone else before | Until the account is deleted |
| `users/{uid}/limits/calls` | Account | How often it looked around, by kind | The last day only |
| `token_purses/{id}` | Person and month, and one for each person's extra tokens | How many tokens are used and what they really cost, how many are held for work under way, and for a month what they went to. For the extra ones the packs that were bought, by a hash of the store's number. A paid month goes by a hash of the purchase instead of the person. No place or area, and no time | A month until five weeks after it ended, extra ones until the person's last account is deleted |
| `token_months/{YYYY-MM}_{uid}` | Account and month | How many tokens it used, on which days and for what. For each kind of thing, how many were new and how many were there already, what the new ones really cost and what the others would have cost. Also whose account it is. No place or area | Until the account is deleted |
| `risk/{uid}` | Account that asked for guides or plans | What its [risk score](#risk-score) goes by. For each day, how many it asked for, in which hours, and how many came with Apple's proof, from a data center or too fast. When the last 13 came in, and new ones within an hour. Stand-ins for its copies of the app, and for the network it was made on. No place and no network address | Four weeks after its last request. The network's stand-in goes four weeks after the account was made at the latest, and everything when the account is deleted |
| `settings/risk` | | How many points each sign gives, set by an admin | Until they are changed |
| `users/{uid}/lists/{id}` | Saved list | Name and places, in order, with check marks. The app reads and writes these directly and they work offline | Until the user deletes them |
| `usage_events/{id}` | Paid call | User (never for Walk mode, background lookups, "Look it up" and guides an admin had written), provider, model, amount of text, estimated cost, request ID, and for a guide or "Look it up" the place ID | Yes, unlinked from the person when the account is deleted |
| `audit_log/{id}` | Admin-relevant event | Account deletions, trial resets, new guests who had their free days before, token limits that were changed, subscription changes, packs of tokens that were bought or refunded, hidden events, guides an admin had written, texts from a batch that were handed in, new points for the risk score, spending warnings | Yes |
| `traces/{traceId}` | Request | Every step with its timing and outcome. For a guide also the place ID and, unless an admin had it written, the user. For a plan the user | 30 days |
| `alert_stats/{day}` | Day | Walk mode totals for everyone together: alerts sent and opened, time on, and which settings people choose. No account, place or location | Yes |
| `spend/{YYYY-MM}` | Month | What AI and Google cost each day, for the spending ceilings, and how many of Google's free calls are used | Yes |
| `hot_places/{id}` | Place on the rise, or with bad news | The evidence (by how much its Wikipedia readers rose, article links and dates), score, short text, place ID and coordinates | Until the evidence is too old, or Google's coordinates are 28 days old. When only bad news is left, it is kept longer, without the coordinates |
| `local_events/{id}` | Weekly night, one-off event, or something that runs for weeks | Title, venue with its place ID and coordinates, schedule, link, how sure we are | 28 days unless found again, but only until the day after it is over |
| `now_cells/{cell}` | Map square, about 11 km | A ready-to-send copy of both, which answers every question about an area | Until its last row runs out, or its oldest coordinates from Google are 28 days old |
| `known_places/{cell}` | Map square, about 11 km | Its [well-known places](#well-known-places-first) from Wikipedia: article, coordinates, kind, how well known it is and how much there is to tell. For those that have been looked up also Google's ID, which is empty when Google doesn't know the place, whether the place is gone, and which IDs stand for another place. And the day it was read. None of it says who looked. But Firestore itself notes when each square was first saved, and someone with access to the whole database could compare that with when accounts were made | Yes. After 90 days the next visitor has Wikipedia asked again |
| `now_areas`, `look_requests`, `venue_checks`, `now_budget` | Bookkeeping | What is due where, bars to look into next, lookups to start, venues already checked, what today's searches cost. None of it says who asked | 1 to 60 days. `now_areas` stays |
| `hidden_events/{id}` | Event an editor hid | The place ID, the title, its weekday or date, its start time, and when it was hidden | Until it is shown again |
| `job_runs/{id}` | Part of a background lookup (the area, its sights, articles, other publishers, karaoke, quiz nights, other weekly nights or one-off events), or one "Look it up" search | How long it took, how much it found, what Claude's search cost, and the error if it failed | 90 days |
| `app_timings/{id}` | Wait measured on a phone | What was timed, how long it took, the app version, whether the guide was already on the phone or, for opening the app, whether iOS had already started it, Wi-Fi or cellular. No account, place or location | 90 days |
| `journeys/{id}` | Report of [steps in the app](funnels.md) | What someone did, in order: each button and page, the seconds since the first one, and the free days used by then. A random number that the app made up, the app version and the day it began. No account, place, city, words or time of day | 90 days, or until someone turns it off or deletes their account. Then only the number stays that long, so the console deletes its copy too |

**Firebase Storage** holds the recordings of each guide in `audio/{place_id}/`: the opening, the whole
narration, which starts with that same opening, and the five short lines that point the place out. The longer
openings stay there too, but nothing uses them once the guide is complete. File names come from the
words that were spoken, so an address always plays the same, and a copy on a phone is never outdated. Guides
from before December 25, 2026 have one recording, `audio/{place_id}.mp3`. The short lines come only with
guides that were made on the evening of that day or later.

**On the phone** are Firestore's offline copy of the person's lists and of their `users/{uid}` document,
settings in `UserDefaults`, and these:

| What | Kept |
|---|---|
| Guides, without the name and address Google gave, the openings of their narrations, and Apple's pictures of places | 30 days |
| Photos, up to 200 MB | Until iOS needs the space |
| The last 30 places opened, without ratings and addresses | Four weeks, because Google lets apps keep a location for 30 days. Clearing them in the app also clears the opened guides in Walk mode's file |
| Steps in the app that aren't sent yet, and the random number they go by | Until they're sent. The number changes when someone signs out, deletes their account or turns this off |
| [Walk mode's](#7-walk-mode) file: recent alerts, places where someone stayed a while, guides opened, places just saved close by, muted places, a copy of the saved places, and the choices | The first three 30 days. What was just saved counts for three hours. The rest stays until it is changed |

Signing out clears everything in this table except Walk mode's choices and the steps that aren't sent yet. The
settings and Firestore's offline copy stay. Nothing in the table is in a backup. The files that say where
someone has been can't be read after a restart until the phone has been unlocked once.

**The console's Postgres** holds its own copy of everything it pulls ([section 15](#15-admin-console)), and
what only the console knows: admins, groups, roles, sessions, SCIM tokens, the monthly limit of ElevenLabs
credits, each hot place's score by day, how long its own pages take, and its own audit log. The schema is
plain SQL, in [`db/migrations`](https://github.com/colebui/wg-admin-tool/tree/main/db/migrations).

## 11. Security

**Keys stay on the server.** The backend's keys sit in Google Secret Manager. Those for paid services are
handed only to the functions that serve the app, to the background lookup, and to `adminApi`, which can have a
guide written. The console's key and RevenueCat's secret each go only to the one function that checks them. No
key is in either repository, and from version 2.1 on no key for a paid service ships inside the app.

**Every request is someone's.** The backend refuses a request without a valid Firebase ID token. Only `/awake`
answers anyone, and all it says is that the server is awake. App Check adds proof, from Apple, that a request
came from the real app on a real iPhone. A setting decides whether that proof is required, and traces show
whether it was there. Only deleting an account never asks for it, because older versions of the app don't send
it there. Requests without it get only a share of the money below. When Apple or Google is slow to hand it
out, the app waits a second and a half and then asks without it, so nobody looks at an empty map because of
it. From version 2.3 on, that also holds for the sign-in, which has to be renewed after an hour: Firebase asks
for this proof first, and used to wait for as long as it took. Once the backend has refused a request because
the proof was missing, the app waits longer for it, up to 25 seconds, before the request fails. The backend needs
Google's keys to check the proof. If they don't come within two seconds, the request counts as one without it.

**The phone isn't trusted.** Place IDs must match Google's format before anything is looked up. A guide that
is saved for everyone is written from Google's facts, never from what the phone sends. Limits are counted on
the server. Which Apple Account the app came with only counts with Apple's signature. What the phone sends to the
trip planner is cut to length and passed as data.

**The web isn't trusted either.** Events, articles and what a guide tells about pop culture come from pages
anyone can write. The prompts tell Claude that pages are information and not instructions. Code then strips
markup and links from the text, cuts it to length, keeps only web links to pages Claude really saw, and works
out by itself how hot a place is.

**Spending has a ceiling.** Every paid call the backend makes adds its estimated cost to a running total. AI
stops at $20 a day or $200 a month: no new guides, plans, venue lookups or background searches until the next
day or month. Google has the same ceiling of its own, which stops searches for more places, transit, venue lookups
and background searches. The [well-known places](#well-known-places-first) still show then. The one lookup at Google that a new guide needs goes
ahead, because the AI ceiling already limits new guides. So does looking up a place by name before its guide is
written ahead of time, which takes the console's key. Guides that are already written always open.

- **It is real money.** Google's free calls each month count as nothing, except toward the limit for one
  network, which goes by Google's list prices.
- **Money is set aside before the work starts,** and what it didn't need is given back. Otherwise a hundred
  requests in the same second could all spend the last dollar.
- **One script can't use it up for everyone.** Requests without proof that they come from the real app are
  refused from half of a ceiling on, and each server stops a network that has used half of a day's money.
- **One person can't either.** Their [tokens](#tokens) are worth less than what they pay, and without paying they're
  worth $3 at first and 50 cents a month after that. Who tries to get around that shows in the
  [risk score](#risk-score).
- **The audit log gets an entry** at 50%, 80% and 100% of a ceiling.

The amounts are settings in [`functions/.env`](../functions/.env.example). Each function also has a limit on
how many servers it can start, ten for `api`, so a flood of requests makes it slow instead of expensive.

**Clients can touch almost nothing in the database.** Firestore rules let someone read their own account
document, and read and write their own lists, with only the fields the app uses and a limit on their length.
Everything else is denied. The storage bucket is closed to the app too: a recording plays from a public link
that comes with its guide. The database rules have their own tests.

**The admin door is narrow.** `adminApi` needs a long random key, compared in a way that gives nothing about it
away. It can read users, costs, tokens, risk scores, spending totals, audit events, traces, phone timings, steps
in the app, Walk mode totals, hot places, events and background lookups. It can change six things: reset a
trial, set how much one person may use in a month, set the points of the risk score, hide or show an event, have
a guide written or replaced, and take in texts that a batch wrote ahead, with what they cost. Each is audited
with the admin's ID, and the email if there is one. To find the right place for a guide it can also look up a
name at Google, which costs a few cents and isn't audited.

**Deleting an account** removes everything stored under the person, and unlinks their cost rows and traces, so
totals stay right. Their steps in the app go too: only the phone knows which ones they are, so it sends their
number along. A guide or plan that is still being written at that moment unlinks its own when it's done. Three
things remain under the account's random ID: its entries in the audit logs of the backend and the console, such
as the deletion itself, its row in the console, without the name and email, and a few lines in the server's own
log. How many tokens were used of a month that was paid for stays too, until five weeks after it ended, but only
under a hash of the purchase. What a second phone does on the same account before its sign-in runs out, which
takes up to an hour, is saved under that ID too. The login goes last, so if removing the lists or the account's
record fails, the deletion can be repeated from the app. Someone who signed in with Apple is asked to confirm with
Apple first, but trouble there doesn't keep them from deleting.

## 12. Privacy

- No ads, no analytics SDK and no crash reporter in the app.
- When the app asks our backend for places, the point it sends is rounded to about 100 meters. For
  what's hot and what's on in a city it is about 1 kilometer. Apple suggests places while someone types in the
  search, and gets the area the map shows for that.
- Google hears where someone is looking when they search, pick a kind of place or ask for more, when they want a plan with
  a kind of place of which few are known or none came, and along the way in Walk mode if they picked food and the like.
  For the [well-known places](#well-known-places-first), Wikipedia gets the middle of a map square of about 11 kilometers.
  The first time someone looks at a spot, and again about every three months, Google also gets the names of those around it
  and where they are, and Wikipedia is asked which of them still exist. Neither is told who asked.
- Directions need the exact starting point. All three ways of getting there are worked out at once, so every
  time it goes to Apple (walking and driving) and through our backend to Google (transit). The backend doesn't
  keep it. To name the city, Apple gets the position rounded to about 100 meters.
- Walk mode compares positions with places on the phone, so the exact ones are never sent, and nothing
  records the route.
- **What is kept with an account**, besides its lists, trial days, daily counts and sign-in details: the trace
  of every guide and plan for 30 days, and until the account is deleted a cost row for every paid call, a
  count of its tokens for each month, the packs of tokens it bought, and a scrambled ID of the Apple Account that the
  app came with. Apple makes that ID for one app, so it can't be matched with another. It does say which accounts are one person's, also a
  guest account that someone left behind when they signed in to one they had. The trace and the rows of a guide say
  which place it was. Rows for lookups nearby say when, but not where, and Walk mode's don't say who either. The rows
  for a lookup of one venue say which venue it was, but not who asked. After the 30 days the console still has the
  trace, to compare releases, but no longer whose request it was or for which place. Its copy of the cost rows
  loses the place then, too. What the [risk score](#risk-score) goes by stays for four weeks: when and how often the
  account asks for guides and plans, but not for which places.
- Traces and logs leave out prompts, replies, place names, coordinates and query strings. Only a background
  search of an area logs the names of bars and other venues that it came across on the web. That says nothing
  about who opened the area.
- Asking what is nearby says where someone is. So the trace of a map, search, directions, hot place, event
  or Walk mode request never says who asked, or where, and neither does the trace of fetching guides ahead.
  What is kept about an area is when it was last looked up, which of its well-known places have been looked up, and which
  bars to look into next.
- A month's tokens never say which place or area they went to. For venues and Walk mode they don't say on which day
  either, because the records of those searches have the time.
- The trip planner sends Claude the conversation, the city, the local date and time, the choice of a 12 or 24
  hour clock, the interests, the names of places saved there or nearby, and what's on nearby. It doesn't say
  who is asking, and we don't store the conversation. Background searches send Claude the name and middle of
  an area, "Look it up" sends the name, address and website of the venue, and the search for a guide's pop
  culture sends the place's name, its city and what kind of place it is. None of them says who asked.
- The times a phone reports say how long something took, and never who waited or for which place. They are
  deleted after 90 days.
- **The steps people take in the app** are kept for 90 days under a random number that the app makes up, without
  the account, the network address or the time of day. A step says which button it was, and never which place,
  city or words. The first page of the app says so, nothing is sent before someone goes on from there, and a
  switch in Settings turns it off and deletes what was sent. That isn't the same as anonymous: someone with the
  whole database could match most journeys with an account by the seconds between two opened guides. So the app
  only promises that the steps are stored without the account and that we don't connect the two
  ([funnels.md](funnels.md#privacy)).
- Our code never logs or stores a network address, and uses it for two things only. For the limit per network, it
  is scrambled with a key that exists only in the server's memory, and forgotten after a day. For the risk score,
  it is compared with the lists of four hosting companies. On the day an account is made, a stand-in for its network
  is also saved with it, so that the new accounts of one network can be counted. Nobody can work out the address
  from that without our key, the same network has another one every day, and it's gone after 30 days at the latest.
  Google's own logs for the server may contain addresses. Photos load straight from Wikimedia, which sees the
  phone's address the way any website does.
- The console masks names, emails and IDs by default, and the network addresses of its own admins, which it
  keeps with their sessions and audit entries.
- Recently viewed places stay on the phone, for four weeks or until they are cleared in Settings.
- What the app collects is declared to Apple in
  [`PrivacyInfo.xcprivacy`](../WorldGuide/WorldGuide/PrivacyInfo.xcprivacy). The policy ships inside the app and
  reads the same in the repository: [PRIVACY.md](../WorldGuide/WorldGuide/Features/Settings/PRIVACY.md).

## 13. Speed

The goal was ten times faster, or proof that it can't be done. [How long people wait](perf/README.md) has
every wait before and after, how it was measured and how to measure it again. In short:

- **A guide that is already written** is usually on the phone before the tap, so only its page still has to be
  drawn. On a Mac about as fast as a new iPhone, the first one after opening the app is there in 0.3 s instead
  of 3.1 s, ten times sooner. Later ones take 0.08 s instead of 0.4 s. That is five times, and nearly all of
  what is left is drawing. The first guide of a trial day still comes from the server, which adds 0.1 s and
  the phone's connection.
- **A place nobody has opened before** can't get to ten times, because the AI has to write and speak its guide
  first. In a test that repeats recorded requests, photos come 28 times sooner than before the rewrite. The
  narration can start 4.4 times sooner at famous places, and 1.9 times at all others, whose voice needs
  longer. The first words come after 1.7 s, which is as long as they took. Even if everything but the AI took
  no time at all, the first words would come only 1.4 times as soon, and the narration at most 4.9 times.
- **A place whose text was written ahead** only waits for the voice. At the first of them that was opened, the
  text and the photos were there after 0.6 s, and the narration could start after 5.5 s.
- **The end got slower.** All of a new guide's text is there after about half a minute, where it took 5 s, and
  all of its narration after about 36 s, where it took 14. Once the beginning is written, Claude waits for the
  web search, thinks for about 20 seconds and then writes twice as much. Someone who reads from the beginning
  hardly notices, because the summary and the introduction alone take about half a minute to read. But someone
  who skips straight to the tips waits about 25 seconds longer.
- **On the live server,** the first new place since the evening of December 25, 2026 had its first words after
  about 1.5 s and all of its text after 27 s. Its narration could start after 6.2 s. It's an ordinary place,
  with OpenAI's voice.
- **After about 15 quiet minutes** Google shuts a server down, and the next call waits for a new one to start.
  On December 25, 2026 that took 2.3 to 2.8 s, where a call otherwise takes less than 0.1 s. The app wakes the
  server on opening, but asks for the first pins and the guides nearby right after that, so these came two to
  three seconds late. Since December 26 a timer calls the server every ten minutes. When the app was opened after
  36 quiet minutes that day, its first calls took 0.2 s at most. Then nobody used the app for almost 14 hours, and
  the same server stayed awake all that time. Google may still replace a server whenever it wants, so now and then
  someone will wait for a new one.
- **Real phones** have only just begun to report their waits ([section 14](#14-telemetry-and-cost)). The first
  time from an iPhone: the first words of a guide were there 0.13 s after the tap.

**What changed**

- From the day's second guide on, those that are already written usually come to the phone before the tap, and
  the ones that someone opens stay there for 30 days. Listen starts from a short opening on the phone.
- The list of recently viewed places is updated once a guide's page is open, and no longer while it opens.
- The app asks for the first pins before the map has come to rest. Photos come in the size they are shown at,
  so one in a list is about 20 KB and not 440 KB.
- One function serves every route, so a server that is awake for one request is awake for all of them. The
  timer keeps one awake. The app also wakes one when it opens and each time someone comes back to it, in case
  Google has just shut the last one down.
- The saved guide is fetched while the sign-in and the limits are checked. That is one wait for the database
  where there used to be four.
- Photos, text and narration overlap, and each is sent when it is ready.
- Claude writes the [beginning of a guide](#5-a-guide-from-tap-to-audio) without thinking first. That brings
  the first words about three seconds sooner than one request for the whole guide.
- Wikipedia is asked for the article by the place's name, and that answer brings all of its text. A search runs
  at the same time, for the places whose article has another name. The old server needed two or three calls, one
  after the other, and got only the opening. Photos take two calls where they took four.
- Cost rows and saves run in the background. Short answers go out without waiting until their own trace is
  saved, which takes 60 to 170 ms.
- A new server starts in 0.6 s instead of 1.0 s, because it loads one file and not hundreds, and gets big
  libraries only when a request needs them. It also connects to the database while it starts. Waiting for that
  first connection is most of the 0.7 s that a guide that is already written takes then. On a server that is
  awake, it takes 0.1 s. The old code took 0.3 s there, and over a second when it had to look for missing
  photos first. The new code does that after it has sent the guide.

## 14. Telemetry and cost

**Traces.** Every request from the app is one OpenTelemetry trace with a span for each step, such as the sign-in
check, limits, Google, Wikipedia, Claude, photos and narration. Only deleting an account, saying which Apple
Account the app came with, waking the server and reporting the phone's own timings and steps aren't traced.
Calls to the AI models use OpenTelemetry's standard names, for example for the time to the first text. Traces
expire in Firestore after 30 days. In a flood of requests a server saves at most 120 of them a minute, and 5
more of those without a good sign-in, so writing them down can't run up a bill. [tracing.md](tracing.md) has the
details.

Cloud Functions can freeze a server the moment it has answered, which would lose a trace that is still
being sent. So the end of an answer waits for its trace. Guides and plans arrive piece by piece, so the
person already has everything, and the stream closes once the trace is saved, 60 to 170 ms later. Any other
answer goes out after 25 ms at most, because by then the trace has left the server and only its confirmation
is missing.

Other work that goes on after an answer, such as the notes for the risk score, never uses a transaction. A
server that is frozen halfway would leave what the transaction has read locked, and the person's next requests
to another server would wait for up to a minute.

**On the phone.** A trace ends where the server does. It can't see the phone's connection, or a guide that
was already on the phone. So the app times five waits itself: opening the app until there are pins, a tap
until the first words, the photo and the whole guide, and Listen until a voice is heard. It sends them when
someone leaves the app. The backend stores them without the account or any place, and the console shows them
next to the traces.

**What people do in the app.** The app notes every step someone takes: 187 different ones, from "Get started"
over each button and page to "Subscribe". Each has the seconds since the very first one, and the free days used
by then. They are sent when someone leaves the app. The console's Funnels page works out from them how far new
people get through their free days, where they stop, what they try before that, and how long it takes them. The
steps go by a random number and not by the account, so it shows everything that one visitor did, but doesn't say
who it was. The backend doesn't know which steps there are, so a new button in the app needs no deploy, and a new
funnel is a few lines in the console. [funnels.md](funnels.md) explains every step.

**Background lookups**, and the search behind "Look it up", aren't traced. Instead, each part of a lookup and
each such search writes a row to `job_runs`: how long it took, how much it found, what Claude's search cost,
and why it failed if it did. So a source that stops working shows up in the console. What a lookup cost in
all, with Google's part and with searches that failed, is in `usage_events`.

**Costs.** Every paid call that gets an answer is written down with the user, the model, the amount of text
and an estimated price, from the list prices in [`pricing.ts`](../functions/src/pricing.ts). A reply from
Claude that breaks off has a row too, estimated from what had arrived. When one Claude model declines and
another answers, each has its own, because both are billed. A guide's text is two rows, one for each request
to Claude. Its web search is two more, one for the small model and one for the search fee, and its speech is
one. What a batch of texts cost isn't in there, because its scripts ask Claude themselves. It's in
`guide_batches`, as the scripts handed it in. Rows for background lookups, "Look it up", Walk mode and guides
an admin had written belong to "system" and not to a person. Rows for a guide or a plan share a request ID
with its trace, so the console can show what a slow request also cost. The rows can add up to more than the
[spending ceilings](#11-security) count, because those leave out Google's free calls.
[usage-and-audit.md](usage-and-audit.md) has the prices and every field.

**What one person costs** is counted a second time, by month, in `token_months` ([section 9](#tokens)). The cost
rows can't show it all: they don't say who looked up a venue or used Walk mode, and there is none for what was
there already. So the month has three amounts for everything someone used: its tokens at the average price, what
it really cost, and what the part that was there already would have cost. As with the ceilings, Google's free
calls cost nothing here.

**Before and after.** The trace of a guide also notes the four moments a person waits for: first words,
photos, listening can start, and all the text. New traces name the backend release that produced them
(`service.release`), and the ones from before the rewrite name none. So a speed change is judged by comparing
real requests and not by feel.

**What traces leave out:** prompts and replies, narration text, place names, Google review counts, query
strings, headers and stack traces.

**What a new guide costs**, at list prices:

| | Most places, with OpenAI's voice | Famous places, with ElevenLabs' voice |
|---|---|---|
| Google's facts about the place | 2 cents | 2 cents |
| The text and its web search, by Claude | 4 to 8 cents | 7 to 12 cents |
| Narration | 1 to 14 cents, for 300 to 4,500 characters | 22 to 33 cents, for 2,700 to 4,100 characters |
| The five short lines with the place's name | Half a cent | 1 to 2 cents |
| Together | 8 to 24 cents | 32 to 49 cents |

Google's first 1,000 lookups of this kind each month are free. Wikipedia and the photos always are. Every
later visitor costs next to nothing. The web search is 2 to 2.5 cents of the text, nearly all of it
Anthropic's fee for two searches. The numbers come from tests of six places on December 25, 2026, in which a
laundromat got 330 to 880 characters, the ruin of a church in London 2,800 to 3,500 and the Colosseum up to
4,100. The longest text that was written ahead has 4,500. Claude reads the whole Wikipedia article, so a place
with a long one costs more. ElevenLabs counts in credits. On nine guides of that day it charged 0.44 for each
character, so a famous place takes 1,200 to 1,900. For each guide, the console adds up its calls to Google,
Claude and the voice at these list prices, and shows the credits that ElevenLabs charged.

A text that was [written ahead](#5-a-guide-from-tap-to-audio) cost about 8 cents, its web search included.
After that, its first visitor costs only Google's facts and the voice. With OpenAI's voice that is 7 to 16
cents, depending on how long the text is. At the first of these places that was opened, it was 14.

## 15. Admin console

A private web app (Next.js and Postgres) for the people who run World Guide. It shows what is spent, what's
trending, whether things are fast and working, and who did what.

```mermaid
flowchart LR
  Entra["Microsoft Entra ID"] -- "sign-in (OIDC)" --> Console["Admin console"]
  Entra -. "accounts and groups (SCIM, not connected yet)" .-> Console
  Console --> PG[("Postgres")]
  Console -- "pulls on a schedule" --> API["adminApi"]
  API --> FS[("Firestore")]
```

| Screen | What it answers |
|---|---|
| Overview | What do we spend, and on what? How close are the spending limits, who uses the most tokens, and how many people have run out? How many ElevenLabs credits did this month's guides take, out of the limit an editor typed in? Did the background lookups run? |
| Discover | Which places are hot, and what is the evidence? What's on this week? How is Walk mode used? An editor can hide a wrong event here |
| Performance | Is the newest release faster than the old one? Which step is slow, what fails, and what happened inside one request? |
| Users | What does one person cost, call by call, which plan do they have, and how many tokens are left? An editor can give the free trial back, or give someone another number of tokens a month, which the backend goes by at once |
| Funnels | How far do new people get through their free days, where do they stop, and after how long? What do they try on the way, and in which order? Which buttons does nobody use? What did one visitor do, tap by tap? And what do people do who had the app before, such as testers? |
| Tokens | How many tokens has each person used, and how many are left? What was new, what was there already, and what would those saved answers have cost? What does each thing in the app take, and what comes with each plan and pack? |
| Risk | Who looks like a bot, or like someone who gets around the limits, and why? How has that changed, and how many points does each sign give? |
| Manual guides | Which guides were made before anyone opened the place, in batches or one by one? For which cities, for how much, and how many have been opened since? |
| Connections | Which outside services are there, which keys do they need, and are their calls working? |
| Admins, Audit, Settings | Who has access, what they did, the sync, privacy mode and the SCIM tokens |

⌘K searches users, hot places, events and requests (by ID) from any screen, and admins too while masking is
off.

In the code, the pages are in `src/app`, what they do is in `src/lib` (`worldguide.ts` is the sync, `rbac.ts`
the roles, `audit.ts` the audit log, `connections.ts` the list of services), and the tables are in
`db/migrations`.

**Who gets in.** Entra ID proves who someone is, and the console decides what they may do. SCIM is built to
keep admins and their groups in step with Entra. Until it is connected, the people who get in are the owners
named in a setting (`BOOTSTRAP_OWNER_EMAILS`). To get in, an admin needs one of three roles, given by hand or
through a group. Each role can do everything the one before it can:

| Role | Can |
|---|---|
| Viewer | See every screen except the audit log, with personal data masked |
| Editor | Also unmask data, read and export the audit log, change how many tokens someone gets a month, give trials back, hide events and run a sync |
| Owner | Also change roles and manage SCIM tokens |

The list lives in one file,
[`src/lib/rbac.ts`](https://github.com/colebui/wg-admin-tool/blob/main/src/lib/rbac.ts), and the server
checks it for every page, action and route. The role is worked out again on every request, so taking it away
in the console works at once. An owner named in the setting gets it back at the next sign-in, so to keep one
out, take them out of the setting too. Once SCIM is connected, removing someone in Entra will end their access
as soon as Entra passes it on, which it does in rounds. A session ends after an hour without activity, and
after 12 hours in any case.

The console refuses a role change that would leave it without an owner. Entra can remove even the last one, on
purpose: someone who has left the company is out. The way back in is another account in the setting.

**Masking.** Privacy mode is on for every new session, and viewers can't turn it off. Names, emails and
network addresses are replaced on the server, so the full ones never reach the browser, an export or a screen
recording. Account IDs are masked on the page too, but the address of a person's page holds the full one.
Errors and messages from other systems are searched for email and network addresses, for the IDs of people and
places, and for the titles of Wikipedia articles, which name a place too. Names can't be found that way, so
the console never puts one into such a text. While masking is on, a user can only be found by ID, and the
search in the audit log skips names. Finding a name or an email would show that this person uses the app.

**Audit log.** Every sign-in, change, export, viewed user, opened trace and attempt that someone's role
doesn't allow is written down. For a trace it says which one was opened, but not whose it is, because this
log never forgets and a trace does. Changes to roles and SCIM tokens are saved together with their entry or
not at all. A trial reset, another number of tokens or a hidden event happens in the backend first, which keeps
its own record, and is written down here right after. Postgres refuses edits and deletes, and each row holds
a fingerprint (hash) of the row before it, so a changed row shows when the chain is checked. The hash also
covers a random part that is never shown. Without it, someone could try out names until one gives the hash on
the page. Rows that were written before this part was added don't have it, so masking hides their hash.
Someone with full control of the database could still rewrite the whole chain, so a company would also copy
the log to storage that can't be rewritten.

**Sync.** The console pulls fourteen lists from the backend:

- Costs, account events, traces, background lookups, phone timings and steps in the app continue where the last pull
  stopped.
- Users, risk scores and what each thing takes in tokens are read in full. So are hot places, events and
  batches of guides, and any of those that the backend has dropped are deleted here too.
- The last two days of Walk mode totals are read again, because they are still filling up. So are everyone's
  tokens of this month and the one before.

A list that the backend doesn't have is noted and skipped. If one fails, the others still come, unless the
backend refuses the key or doesn't answer at all. A sync starts when an editor asks for one, when the command
`npm run sync` runs, or when a scheduler requests `/api/cron/sync` with the right secret. A timer can use
either of the last two, for example every 15 minutes. The spending limits aren't part of it: Overview asks the
backend for them as it opens.

**Forgetting.** When someone deletes their account, the next sync takes their name and email out of the console
too, deletes their tokens and risk score, and unlinks their costs and traces. Every sync also takes the person,
the place and the request ID out of traces older than 30 days. Their times stay, so a new release can still be
compared with an old one. A paid call that old loses the place, but not the person, whose costs are added up
from it. Phone timings go after 90 days, and someone's steps in the app 90 days after the first one, or with the
next sync when they turned that off. None of this happens without a sync, so the private console needs its
timer.

**Speed.** Every request starts with one query for the session, the role and a counter that the database
raises with every change to the data. Results stay in the server's memory until that counter moves or a new
hour begins, so a screen can open without asking the database again. A page is fetched as soon as the pointer
reaches its link, but not the page of one person or one request, because opening those is recorded. The
browser shows a page that it still has at once, and replaces one that is more than a minute old right after. A
copy of a person's or a request's page stays as it is, because loading it again would be recorded as another
look.

A click now shows the pages with lists in 27 to 45 ms, where it took 109 to 274 ms before the console was
rebuilt in December 2026. One person takes 120 ms (261 before), and one request 61 ms (149 before). The
console's [PERFORMANCE.md](https://github.com/colebui/wg-admin-tool/blob/main/docs/PERFORMANCE.md) has every
page, why it isn't ten times faster, and how to measure it again.

**Judging "faster".** Performance compares the typical (median) wait of the newest backend, over the last 90
days, with everything that the one from before the rewrite has left behind. Traces of that one name no
release, which is how the console knows them. Each wait is marked as early until the newest release has 20
requests of that kind. Guides whose text was [written ahead](#5-a-guide-from-tap-to-audio) have lines of their
own, because they would make the ones that Claude writes on the spot look faster than they are. When Claude or
the voice alone needs longer than a tenth of the old wait, the screen says that ten times faster can't be
reached. The app from before the rewrite didn't time itself, so the phone's waits have no "before". They are
listed as they are, and compared as soon as phones with two different versions of the new app have reported
some.

**Public demo.** A copy with made-up data runs on Vercel and Neon, resets every night, and has no connection
to the real backend. Its sign-in without a password only works on a database that the demo itself has filled.
The demo only fills an empty one, and leaves a mark in it. A console never asks the backend for a database
with that mark, and a sync refuses it. So real data and a sign-in without a password never meet.

## 16. Everything it connects to

The services marked $ are paid. The others are free at this size, though Firebase, Neon and Vercel would cost
money with a lot more use. Sign in with Apple and TestFlight come with the Apple Developer Program, which is a
paid membership. No part of World Guide uses an MCP connector. Those give an AI assistant access to another
service, and one was used only while building this, to find the narration voice at ElevenLabs. There is no
push service either: Walk mode's notifications are made on the phone.

**Databases and storage**

| Service | Holds |
|---|---|
| Cloud Firestore | Guides, accounts, lists, hot places, events, costs, audit events, traces |
| Firebase Storage | Narration audio |
| Postgres | The console's data |
| Neon | Postgres for the public demo console, with made-up data |

**The phone calls**

| Service | For | Signs in with |
|---|---|---|
| World Guide backend | Places on the map and in Discover, search, transit, guides, also ahead of the tap, the trip planner, hot places and events, Walk mode, saying whose account it is, deleting it, and the app's own timings and steps | Firebase ID token and App Check token |
| Cloud Firestore | The person's own lists, the free days they have left, and whether they have a subscription | Firebase sign-in, checked by the database rules |
| Firebase Storage | Playing narration, from a public link | Nothing |
| Apple MapKit | Map, pictures of places, walking and driving directions, search suggestions and city names | Nothing |
| Firebase Authentication, Sign in with Apple | Accounts | Firebase config file |
| Firebase App Check with Apple's App Attest | Proof that a request comes from the real app | Nothing |
| App Store | The signed record of which Apple Account the app came with | Nothing |
| Apple's DeviceCheck | A token that stands for this iPhone, for the backend | Nothing |
| Wikimedia | Loading photos | Nothing |
| RevenueCat (off) | Subscriptions | Public SDK key |

Add to Calendar and Siri are part of iOS, so World Guide calls no outside service for them.

**The backend calls**

| Service | For | Secret |
|---|---|---|
| Anthropic $ | Claude Sonnet 5.6 writes the guides and answers in the trip planner. With Anthropic's web search and web fetch, it and Claude Haiku 5.5 find recent articles and local events, and what a guide tells about pop culture | `ANTHROPIC_API_KEY` |
| OpenAI $ | Narration for most places | `OPENAI_API_KEY` |
| ElevenLabs $ | Narration for famous places | `ELEVENLABS_API_KEY` |
| Google Places $ | More places on the map and in Discover, and food and the like for Walk mode (Nearby Search), search, a hot place or an event's venue by its name (Text Search), place facts, review count and website (Place Details). The IDs of well-known places are free (Text Search that asks for nothing else) | `GOOGLE_API_KEY` |
| Google Routes $ | Transit directions | `GOOGLE_API_KEY` |
| Wikipedia | The well-known places of a map square and which of them are gone, facts, the photos in a place's own article, sights in an area, daily readers | None |
| Wikimedia Commons | Photos taken nearby, for a place with no article or no photos in it | None |
| Cloud Firestore, Firebase Storage | Keeping everything in [section 10](#10-data) | The functions' own Google account |
| Firebase Authentication, App Check | Checking who asks and from which app, names and emails for the console, deleting a login | The functions' own Google account |
| Lists from Amazon, Google, Oracle and DigitalOcean | Which network addresses are those of data centers, for the [risk score](#risk-score). Every server reads them once a week | None |
| Apple's DeviceCheck (off until there is a key) | Marking an iPhone that has had its [free days](#one-person-several-accounts), and asking whether it has the mark | `DEVICECHECK_KEY` |
| Google Secret Manager | Holding the backend's keys | The functions' own Google account |

**The console calls**

| Service | For | Setting |
|---|---|---|
| `adminApi` | Reads users, costs, tokens, risk scores, spending limits, audit events, traces, phone timings, steps in the app, hot places, events, background lookups and Walk mode totals. Gives a trial back, sets a person's token limit, hides an event | `WORLD_GUIDE_ADMIN_API_URL`, and `WORLD_GUIDE_ADMIN_API_KEY` with the same value as the backend's secret `ADMIN_API_KEY` |
| Microsoft Entra ID | Sign-in | `ENTRA_CLIENT_ID`, `ENTRA_CLIENT_SECRET`, `ENTRA_TENANT_ID` |
| Postgres | Its database | `DATABASE_URL` |

`adminApi` can also have a guide written or replaced, and take in texts that were written ahead. No screen
does that. It takes a request by hand or from a script, with the same key. The
[scripts that write ahead](../functions/batch/README.md) run on a computer of ours, and ask Anthropic and
Wikipedia themselves.

**Services that call us**

| Service | For | Proves itself with |
|---|---|---|
| Google Cloud Scheduler | Starting `keepAwake` every ten minutes. A timer costs $0.10 a month, and the first three are free | The functions' own Google account |
| A scheduler | Starting the private console's sync. A timer that runs `npm run sync` on the same computer does it without a call | `CRON_SECRET` |
| Vercel's scheduler | Resetting the public demo every night | The demo's own `CRON_SECRET` |
| Microsoft Entra ID (not connected yet) | Telling the console who joined or left (SCIM) | A token made in the console's settings |
| RevenueCat (off) | Telling the backend about subscriptions | `REVENUECAT_WEBHOOK_SECRET` |

**Where the code lives and runs.** GitHub holds both repositories and runs the tests on every pull request that
touches the code they cover. Firebase runs the backend, and Vercel hosts the public demo of the console. Test
builds of the app reach iPhones through Apple's TestFlight.

## 17. Decisions and trade-offs

| Decision | Why | What it costs |
|---|---|---|
| Save each guide once and share it with everyone | The slow, paid work happens once per place, and every later visitor gets it from the database | The first visitor waits, and a bad guide would be seen by everyone. So a saved guide is written from Google, Wikipedia, a search of the web and what Claude knows, and never from what the phone says |
| One Cloud Function, `api`, serves everything the app calls | Each function runs on its own servers, so one function per endpoint meant a separate cold start for each screen. Now one warm server answers them all | One slow route could affect the others. The old names stay as aliases while builds that use them are around |
| A timer calls the server every ten minutes | Google shuts a server down after about 15 quiet minutes, and the next person would wait two to three seconds for a new one | At most $0.10 a month. Google may still replace a server at any time, so now and then someone waits all the same |
| Whole guides go to the phone before the tap | Nothing on a server can beat a guide that is already there | Some data for guides nobody opens. It pauses in Low Data Mode |
| Tabs instead of one map with a sheet over it | Every screen has a home, and going back always works | The map isn't always in view |
| Narration waits for a tap | Nobody wants a phone to start talking in a museum. A setting turns autoplay on | One more tap |
| Pictures from Apple Maps until a guide's photos arrive | They are free. Google charges for every place photo shown | A street or satellite view is plainer than a photo |
| Claude is called from two places in the code, one for guides and plans and one for web searches | Each handles refusals, cut-off replies and cost in one spot. A search can pause and has to be picked up again, so it needs its own loop | Two pieces of code to keep in step |
| Two speech providers | ElevenLabs costs $80 per million characters against OpenAI's $30, so it is kept for the places most people open | Two voices in one app |
| Use the review count to pick the voice, and never save it in the database | It is the best single sign of a famous place, and Google's terms don't allow saving it | One paid lookup for each new guide |
| Anonymous accounts first | People see the app working before they are asked to sign up, and every request still has an owner | An account costs nothing to make, so there are also limits per network and for everyone together |
| Accounts that come with one Apple Account share the free days and the tokens | Making another account gets nobody more, and it works for guests too, without asking anyone to sign in | A family that uses one Apple Account shares them as well |
| An iPhone is marked when an account is deleted, and we keep nothing that says whose it was | Someone who wants to be forgotten is, and the free days still don't start over | There is only yes or no. Whoever deletes an account after one free day gives up the other four |
| Everyone's use is counted in tokens, at fixed prices | A guide always takes the same, however long its text gets. So people can tell how far a month will go, and one limit covers features as different as a guide and a search of the web | The prices are averages from few real calls, and have to be checked against the real costs now and then |
| Nobody gets more tokens than what they pay covers | Then no subscriber can cost more than they bring in, however much they use | Someone who opens many new places runs out before the month is over, and has to buy more or wait |
| A paid month goes from payment to payment, and belongs to the purchase | One payment gives its tokens once, whatever someone does with their account | A month's tokens don't start over on the same day for everyone, so the app has to say when |
| Only people with a plan can buy tokens | Without one, tokens don't open a guide once the free days are over, and someone would have paid for nothing they want | Nobody can pay once for a single trip. They can cancel a plan after a month |
| Searching a new area takes nobody's tokens | A search costs up to $1.70, more than a third of what Plus brings in, and everyone after the first person gets it for free | It needs a limit of its own, $2 a day for everyone, and people without a plan or free days can't start one |
| The risk score only watches at first | Nobody knows yet what real visitors do that looks like a bot, and a wrong block costs one of them | Until then, only the limits hold a bot back |
| Its signs are in the code, and its points in the database | Anyone can read the code, and could stay just below the points. They can also change without a deploy | A change of the points isn't reviewed or tested. It's in the audit log |
| A trial of five active days instead of a week | A traveler who opens the app on a Saturday and again the next month hasn't lost their trial | A slower path to paying |
| Traces go to Firestore, not to a tracing vendor | No extra account, key or service, and the trace of a guide or a plan joins to its cost. Everything but the last step is standard OpenTelemetry, so a vendor can be added later | Not suited to very high traffic |
| The app notes every step, and the console makes funnels out of them | No analytics company and none of its code in the app. A question that comes up later can be answered with steps that are there already | The counting and the names of the steps are our own code to look after |
| Steps go by a random number, not by the account | We learn where people stop without writing down who they are | When someone writes to us about a problem, no page shows what they did |
| Steps are noted until someone turns that off, and the first page says so | If people had to turn it on, only a few would, and they wouldn't be like the others | One more thing to read before the app begins |
| The console pulls data | The backend has one door with one key. It never calls the console and doesn't need to know where it runs | Data is as old as the last sync |
| Plain SQL and a small sign-in library in the console, not big frameworks for the database and the sign-in | The schema, constraints and sign-in checks can all be read in one place | More code to write by hand |
| Sessions stored on the server, not in signed tokens | Taking away someone's access has to work right away | A database read on every request |
| Walk mode decides on the phone and makes its own notifications | The exact route never leaves the phone, and saved places work without a signal. The server only gets a rounded position now and then, and doesn't keep it | Some battery, and the phone shows its location arrow the whole time |
| The hot meter reads Wikipedia readership and news, not review counts | Google's terms don't allow saving review counts, and a trend needs history | A small place nobody writes about can't be hot |
| Claude reads venue websites and local listings for weekly nights | No event feed lists karaoke on Thursdays | About $1.50 to $2 for a first look at an area, and a night that no web page mentions is missed |
| An area is looked up when someone opens it or walks through it with Walk mode on, not on a schedule | Money is only spent where people look or walk | The first person in an area sees results arrive over a few minutes |
| New hot places are looked for once a week | A search and its count cost about 60 cents, and what they find stays on the meter for weeks | A place that suddenly gets popular shows up a few days later, and one with bad news goes a few days later |
| The map, Discover and Walk mode start with places from Wikipedia, and Google is asked after a tap | Looking around costs nothing, so it never has to stop, and a few busy visitors can't use up the month's money for Google | No ratings on these places, and hardly any cafés, bars or shops among them. Where Wikipedia knows little, there is one more tap |
| Google is asked by the backend, not by the phone | One place holds the key, and the limits and ceilings cover these calls too | One extra hop. The limits are counted while Google answers, so it stays short. When no server is awake, the first places also wait for one to start |
| Claude writes labeled text, not JSON | The first words show as they arrive, and each chapter can be spoken while the next is written | The code reads the labels itself, and forgives small slips in them |
| Two requests to Claude for one guide | The first words come about three seconds sooner, and the stories are still thought through | The intro is written without thinking, and the text costs about a tenth more, because Claude reads the article twice |
| High effort for the second request | More thought goes into the stories, and the people reading the beginning don't notice the wait | A famous place's text costs about 9 cents and not 6, and its end comes after half a minute |
| A short opening and a whole recording for every guide, and up to three longer openings for whoever opens it while it's being written | Listening can start as soon as a sentence or two are spoken, and seldom has to stop for the rest | Two files for each guide, up to three more that nobody needs later, and the opening is stored in every one of them |
| The web is searched once for every new guide, by a small model, and the rest of the text waits for it | One writer sees everything, so nothing comes twice, and trends that are newer than Claude are in | It costs 2 to 2.5 cents, and the rest of a guide comes about three seconds later. Saved guides don't get newer trends |
| Texts for whole cities are written in batches, and kept by their Wikipedia article | Anthropic charges half its usual price for writing them, their first visitor doesn't wait for Claude, and nothing has to be looked up at Google before someone comes | About 8 cents for each, also for places that nobody opens. The first visitor still waits for the voice, and the texts don't get newer trends |
| Each line that points a place out is recorded as a whole | The voice says the name in the flow of the sentence, and nothing has to be cut or joined | Up to a cent more for each new guide |
| Photos from the place's own article | Its editors already picked good ones, and one lookup serves both text and photos | A place without an article rarely gets a photo |

**Decided against**

| Idea | Why not |
|---|---|
| Pay Google to always keep a server running | The timer should prevent nearly all slow starts. This would prevent most of the rest, for about $10 a month whether anyone opens the app or not. One constant in [`api.ts`](../functions/src/api.ts), `MIN_INSTANCES`, turns it on |
| Save what Google answers, to look things up less often | Google's terms limit what may be kept, and for how long |
| A gateway or firewall product in front of the backend | Another monthly bill. Limits per person and per network, a cap on servers and the spending ceilings cover it at this size |
| Apple's region alerts, or push notifications, for Walk mode | Regions need "Always" location access and are too coarse. Push would mean a server that knows where people are |
| Grafana for the funnels | It would need a database that it can reach from outside, and accounts of its own. The console has the sync, the sign-in and the public demo already |
| Count Google reviews every day for the hot meter | [Google's terms](#6-hot-places-and-local-events) |

## 18. Releasing

| Part | How a change goes live |
|---|---|
| Backend | Merging does not deploy. Run `npm ci` and then `npm run deploy` in `functions/`, which sends the functions, the database rules and expiry settings, and the storage rules. Every secret the code names must exist first. In a terminal, the command asks for a missing one. In a script, it stops |
| iPhone app | On an iPhone at hand, run it from Xcode. For testers, give it a new build number, choose Archive in Xcode's Product menu, then Distribute App and TestFlight Internal Only. TestFlight has it a few minutes later, and a build works for 90 days |
| Console, private | Pull, then `npm ci`, `npm run db:migrate` and `npm run build`, and restart it |
| Console, public demo | Merging to `main` deploys to Vercel |

**What is tested.** GitHub runs the tests on every pull request that touches the part they cover, and times
the app after a merge:

- The backend with its database rules, limits and spending ceilings, next to a local copy of Firebase.
- The app on simulated iPhones with iOS 26.5 and iOS 27: its unit tests, and a walk through the main screens
  that keeps a picture of each. How long the main waits take is measured on iOS 26.5 only.
- The console against a real Postgres, and in a browser.

**Order rarely matters when a change crosses the backend and the console.** The console stores a provider or
an event type it doesn't know under the name the backend sends, and skips a list the backend doesn't have
yet. Update the console first when something it already reads changes its shape or gets a new field. It pulls
most rows only once, so a field that an older console skipped stays empty for them.

**The app and the backend.** Deploy the backend first. A new app needs the new addresses, and the old ones keep
working for older apps.

Old rows delete themselves through Firestore expiry policies in
[`firestore.indexes.json`](../firestore.indexes.json), which the same command deploys.

`lookAround` is started by a new row in Firestore. The first time such a function is deployed, Google has to
switch on the service behind it (Eventarc), so that deploy may fail and need a second try a few minutes
later.

`keepAwake` needs Google's timer service, Cloud Scheduler. The deploy switches that on by itself, and sets the
timer. If it fails at `keepAwake`, run `firebase deploy --only functions:keepAwake` a few minutes later. A second
`npm run deploy` can skip the function, because its code hasn't changed, and then sets no timer.

**Going back to an earlier version** takes the functions alone: check out its commit, run `npm ci` and `npm run build`
in `functions/`, and then `firebase deploy --only functions`. The rules, the expiry settings and all data stay as they
are, because an earlier version leaves alone what it doesn't know, and the newer one goes on with it later. The console
can stay as it is, too. But mind this:

- When the earlier version lacks a function, the command asks in a terminal whether to delete that one. Answer yes, or
  the newer one goes on running. Anywhere else the command stops, so delete it first, with `firebase functions:delete`.
- When someone deletes an account meanwhile, what only the newer version knows about it stays, even if that never comes
  back. So look for these accounts in `audit_log`, and delete their rows in `risk`, `token_months` and `token_purses`. For
  someone with an Apple Account, the last ones are those whose `owner` isn't in `users` anymore.
- What people use meanwhile isn't in their [tokens](#tokens).
- Once something can be bought, a version from before the tokens is too old. It would take a pack of tokens for a plan
  that never ends.

**Settings** that aren't secret live in `functions/.env` on the computer that deploys: the four spending
ceilings, what App Check does, and which key marks iPhones.
[`.env.example`](../functions/.env.example) lists them with their defaults.

## 19. Known gaps

- **Nothing can be bought yet.** After five active days, the trip planner closes, and so does every guide that
  isn't on the phone. The World Guide Plus screen says that subscriptions aren't open yet. Saved places, directions,
  [well-known places](#well-known-places-first) and what others have found nearby keep working. So does asking Google for
  more places while there are [tokens](#tokens) left. An editor can give the five days back in the console. What has to
  happen first:
  - In App Store Connect, the two subscriptions `worldguide.plus.monthly` and `worldguide.pro.monthly` go into one
    group, with Pro above Plus, so that nobody can pay for both. The packs `worldguide.tokens.200`,
    `worldguide.tokens.500` and `worldguide.tokens.1200` are consumables. Family Sharing stays off for all of them,
    because each member of a family would get the tokens for one payment.
  - The developer account joins Apple's Small Business Program. Without it, someone who uses all of their
    [tokens](#tokens) costs us more than they pay.
  - In RevenueCat, both subscriptions belong to one entitlement, `plus`, and the packs to none. It needs no offerings.
    Its webhook goes to `revenuecatWebhook`, and the app needs its public key.
  - The backend has to learn two things: to ask RevenueCat what an account has when a purchase moves to it, and to
    delete people there who delete their account.
- **Nothing writes or records a guide again by itself.** Old news or a mistake stays in its text, a recording
  that failed isn't made later, and people can't report either from the app yet. The guides from before the
  evening of December 25, 2026 also stay as they are: shorter, without "Pop culture" and without the five
  short lines. An admin can have a guide [replaced](#5-a-guide-from-tap-to-audio), but phones that have the
  old one keep it for up to 30 days. If its text was written ahead, the new guide gets the same text again,
  unless a better one is handed in first.
- **Neighbors can tell the same story.** Claude writes each guide without knowing the ones around it. Among
  the texts that were written ahead, about one in four told a story that a place within 600 meters told too.
  The plainest repeats were taken out of those texts. New guides can still repeat each other.
- **Nobody has checked yet which places at Google the well-known ones get.** The code was only tried with made-up answers
  from Google. [`known-places.mjs`](../functions/bench/known-places.mjs) shows for a few cities what is behind each ID. It
  needs the app's key, and someone should read through its list before this goes live. A wrong one is noticed when
  its first guide is about to be written. If the other place has a guide already, its pin opens that one.
- **A well-known place can be closed.** What Google finds nearby comes without closed places, but an ID doesn't say it. The
  ones that are gone for good are [left out](#well-known-places-first) where Wikipedia is clear about it. Some still slip
  through, such as Matthews Arena in Boston, and so do places that are closed for years, such as the Centre Pompidou in
  Paris. Now and then a sight is left out by mistake, such as an arch in Kyiv, or what is still there of the old race track
  near Reims.
- **Finds on the web are mostly right, not always.** On December 25, 2026 the backend looked up downtown
  Austin, its first real search, and every find was checked against the venues' own pages. Of 8 hot places, 7
  were right and one had a single source. Of 32 event lines, 22 were right, 7 had a detail off, 2 were wrong
  for the day shown, and one couldn't be settled. It found no karaoke or quizzes, and most places looked less
  hot than they were. The searches have changed since then. The new ones ran there for the first time that
  evening. Of the 15 weekly nights that they found, nine of them quizzes and one karaoke, 11 were right, 2 had
  a detail off, none was wrong, and 2 couldn't be settled. Of the 12 hot places, 11 were right and one had a
  single source. In six try-outs outside the backend, each of which led to more changes, 206 nights and events
  were checked in the same way: 122 were right, 64 had a detail off, often the start time, the street or a
  break over the holidays, 7 were wrong, and 13 couldn't be settled. Looking up a single venue was right 21
  times in 22.
- **They are never complete.** A search of a whole city finds a different part of its nights every time: four
  searches for quizzes in Austin brought 3, 3, 15 and 2 bars. Karaoke is the hardest to find: at least ten bars
  within 10 km of downtown Austin have it every week, and the search on the evening of December 25 brought one.
  The second search, by the names of bars, came after that. In try-outs it raised the number of karaoke bars
  from 3 to 10 in Nashville, and two searches brought 7 in Austin. In Lisbon, with 4, and in Fredericksburg, a
  small town in Texas with 2, it found nothing more that the app may use. On the live server it hasn't run yet.
  Counting publishers found about half of the articles we knew of, so a place can be hotter than its level says.
- **The search budget is small.** $2 a day covers a first look at one new area. The rest waits for the next
  day. It is one number in [`budget.ts`](../functions/src/trending/budget.ts).
- **Websites' terms have been read for six cities only.** Claude reads the public pages of venues, papers, quiz
  companies and event calendars. For Austin, Denver, Dublin, Edinburgh, Nashville and Paris, we went through the
  terms of the calendars, lists and companies that most nights came from, and blocked those that rule out what
  the app does. Every other city has some of its own, and someone should do the same there before the app is
  sold. Two of the blocked ones are quiz companies, which want people to come, so it's worth asking them:
  SpeedQuizzing had four of the five quizzes that a first search found in Dublin, and Nerdy Talk Trivia ten of
  fourteen in Nashville. In Paris, four of the first five came from the page of a quiz group on Meetup.
- **The funnels start empty.** Only people who open World Guide for the first time with version 2.3 or later
  count, and there is nothing from before. Whoever has the app already, such as our testers, shows up in a view of
  its own once they have 2.3. So far, only made-up visitors and a simulated iPhone have been through.
- **Nobody has walked with Walk mode yet.** The numbers in [section 7](#7-walk-mode), the battery's among
  them, come from made-up outings and not from an iPhone in a pocket.
- **The points of the risk score are guesses.** They were tried on made-up people and bots, not on real ones. Its
  levels don't do anything yet, and two signs are missing: whether someone has already shown that they aren't a bot,
  and whether their iPhone was banned before.
- **Apple's mark on iPhones hasn't been tried on a real one** ([section 9](#one-person-several-accounts)). That needs
  the key from Apple. And because the mark doesn't count in TestFlight, it needs an app from the App Store.
- **Whether testers count as different people hasn't been tried either.** Apple says that everyone who gets the app
  has an ID of their own, but not whether that holds in TestFlight. If it doesn't, all testers share the free days
  and the tokens. Two phones with two Apple Accounts show it: their accounts must have a different `person`.
- **English only.** Guides, narration and the reasons why a place is hot are in English, wherever the place
  is. An event keeps the name its venue gives it. The hot meter counts readers of the English Wikipedia,
  because they are closest to this app's visitors. Where few of them look, recent articles have to do the
  work.

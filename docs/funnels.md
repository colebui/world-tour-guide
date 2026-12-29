# Funnels: where people stop

The app notes what someone does in it, one step after the other: which page opened, which button they tapped, and
how many seconds later. The admin console turns that into its **Funnels** page. It shows how far new people get
through their free days, where they stop, and what they try on the way: searching for a place, favorites, lists,
signing up and everything else there is to tap.

This page has [what the console counts](#what-the-funnels-page-counts), [the contract](#the-contract) between app,
backend and console, [every step](#every-step) with its meaning, and [what is left out](#privacy) on purpose.

```
iPhone app ── notes every step in a file on the phone (Journey.swift, JourneySteps.swift)
     │  POST /journey, each time someone leaves the app
     ▼
    api (Cloud Function, journeys.ts) ──► Firestore journeys/{id}
                                               │
                                               ▼  GET /journeys  (Bearer ADMIN_API_KEY)
                                           adminApi ──► the console's Postgres ──► Funnels page
```

| Word | What it means here |
|---|---|
| Step | One thing that happened: a page that opened, a tap, or an answer that came |
| Journey | All steps from one iPhone, in order. It goes by a random number and starts over when someone signs out |
| Visit | Time with the app without a break of more than half an hour |
| Free day | One of the [five free days](DESIGN.md#9-accounts-trial-and-limits). It starts with the first guide or trip planner message of a day |

## What the Funnels page counts

- **Who.** Everyone who opened World Guide for the first time in the last 7, 30 or 90 days. People who had it
  before, who signed in to an account they already had, or who came with free days used on another phone are left
  out, because for them it isn't the start of a trial. They have a view of their own, **Had it before**, with
  everything but the trial.
- **In order.** A funnel asks for its steps one after the other. Someone who did the third without the second counts
  for the first one only. Where the app has a shortcut past a step, the shortcut counts as that step, such as Siri
  turning on Walk mode without its page.
- **When.** Each step has the time since the one before it, and since the very first step in the app. Both are
  typical times (the median): half of the people were faster and half were slower.
- **Who stopped.** Someone who hasn't had the app on screen for seven days. Whoever has may still be on their way. A
  subscriber who takes a break hasn't stopped.

The first funnel is the trial itself: tapped Get started, finished setup, saw places on the map, opened a place or
asked the planner, each of the five free days, came back when they were over, saw World Guide Plus, and subscribed.
Fifteen more follow, for setup, from the map to a guide, listening, searching, favorites, lists, signing up, signing
up with email, the trip planner, Discover, another city, events, directions, Walk mode and World Guide Plus. Below
them are a list of what people try and when, one with every step that was taken, and the latest visitors. Each
visitor has a page with all of their steps and the time between them.

A funnel is a few lines in the console's
[`funnels.ts`](https://github.com/colebui/wg-admin-tool/blob/main/src/lib/funnels.ts). A new one made of steps that
exist needs no change in the app or the backend, and counts everyone who is in the database already.

## The contract

### What the app sends

The app sends its steps when someone leaves it, at most 100 at a time. Without a connection they wait on the phone,
up to 2,000 of them.

```
POST /journey
{
  "app_version": "2.3",
  "journey": "3f0c1d5e-8a51-4c1a-9a57-0f6f2f1f7a10",
  "began": "new",
  "age": 412,
  "steps": [
    { "n": 1, "at": 0, "visit": 1, "day": 0, "used": 0, "screen": "setup_welcome", "step": "app.opened" },
    { "n": 9, "at": 38, "visit": 1, "day": 0, "used": 0, "screen": "map", "step": "map.pin_tapped" },
    { "n": 10, "at": 43, "visit": 1, "day": 0, "used": 0, "screen": "map", "step": "place.opened", "detail": "card" }
  ]
}
```

| Field | Notes |
|---|---|
| `journey` | A random UUID that the app made up |
| `began` | `new`: the first time that World Guide was opened on this iPhone. `back`: it was deleted and installed again, and iOS had kept the sign-in. `update`: someone already used a version that didn't note steps, or turned them on again in Settings. `signed_out`: after signing out or deleting the account, because from then on it may be someone else |
| `age` | Seconds since the first step. The backend works out the day of that step from it, and doesn't keep it |
| `n` | 1 for the first step, and one more for each after that. The same number twice is the same step, sent again |
| `at` | Seconds since the first step |
| `visit` | 1 for the first visit |
| `day` | 0 on the first day, 1 on the day after, by the phone's calendar |
| `used` | Free days used by then. Missing until the app knows |
| `screen` | Where it was tapped, see [Screens](#screens). For a page that closes, the page itself. Missing when the app wasn't on screen, as with a button on an alert |
| `step`, `detail` | See [Every step](#every-step) |

The answer is `{ "ok": true }`. A step that doesn't have this form is left out, and a report that isn't one gets a
400. The backend doesn't know which steps there are, so a new button needs no deploy. Each account can send 200
reports a day.

`{ "journey": "…", "forget": true }` deletes a journey. `/deleteUserData` does the same with the `journey` in its
body.

### What the backend keeps

One document in `journeys` for each report: `id`, `occurredAt`, `expiresAt`, `release` (the `app_version`),
`journey`, `began`, `startedOn` and `steps`. `startedOn` is the day of the first step, in UTC. `occurredAt` isn't
when the report came, but the end of that day in UTC, so that no time of day is kept. A deleted journey leaves `{
journey, deleted: true }`, which tells the console to delete it too and turns away reports that come late. Firestore
deletes all of them after 90 days.

`GET /journeys` on `adminApi` returns them, like the other lists in
[usage-and-audit.md](usage-and-audit.md#admin-api). Today's all have the coming midnight as their time, so the
console reads them again on every sync until the day is over.

### What the console keeps

Two tables, `journeys` and `journey_steps`
([`011_journeys.sql`](https://github.com/colebui/wg-admin-tool/blob/main/db/migrations/011_journeys.sql)), for
direct questions too:

```sql
-- How many people did each thing, and how many minutes after they first opened the app
select step, count(*) as people, round(percentile_cont(0.5) within group (order by first)::numeric / 60, 1) as minutes
  from (select journey, step, min(at_seconds) as first from journey_steps group by journey, step) s
  join journeys on journeys.id = s.journey
 where began = 'new' group by step order by people desc;
```

A journey is deleted there 90 days after its first day.

## Every step

The first word of a step says which part of the app it belongs to. The console has a name for each, in
[`journey-steps.ts`](https://github.com/colebui/wg-admin-tool/blob/main/src/lib/journey-steps.ts).

### Setup

| Step | What happened | Detail |
|---|---|---|
| `setup.started` | Tapped Get started on the very first page | |
| `setup.location_continued` | Went on from the page about location. iOS then asks for it | |
| `setup.location_answered` | Answered iOS | `allowed`, `denied` |
| `setup.interests_continued` | Went on from the page with the interests | How many were picked |
| `setup.finished` | Reached the end. The last page is about Walk mode | `walk_mode` or `not_now` |
| `interests.opened` | Opened the interests, in Discover or Settings | |
| `interests.added`, `interests.removed` | Picked an interest or took one off, in setup or later | The [interest](#words-that-many-steps-share) |

### Map and cities

| Step | What happened | Detail |
|---|---|---|
| `map.places_shown` | There were places on the map. Once a visit | |
| `map.nothing_here` | There were none around there. Once a visit | |
| `map.places_failed` | They couldn't be loaded | |
| `map.retried` | Tapped Try again after that | |
| `map.moved` | Moved the map or zoomed. Once a visit | |
| `map.area_searched` | Tapped Search this area, which asks Google for more | |
| `map.pin_tapped` | Tapped a place, which shows its card | |
| `map.card_closed` | Closed the card | |
| `map.filter_on`, `map.filter_off` | Tapped a filter above the map | The interest |
| `map.hot_tapped` | Tapped Hot above the map | |
| `map.list_closed` | Closed what the map showed on its own, such as a list or the hot places | |
| `map.look_changed` | Changed how the map looks | `satellite`, `standard` |
| `map.located` | Tapped the button for their own location | |
| `map.settings_opened` | Went to iOS Settings to turn location on | |
| `city.opened` | Opened Explore a city | |
| `city.typed` | Began to type a city | |
| `city.popular_picked`, `city.suggestion_picked` | Picked one of the popular cities, or one they had typed | |
| `city.not_found` | Apple couldn't find that one | |
| `city.home_tapped` | Went back to where they are | |

### Place guides

| Step | What happened | Detail |
|---|---|---|
| `place.opened` | Opened a place's guide | From where: `card` (on the map), `interest` (a row in Discover), `hot`, `event`, `result` and `suggestion` (Search), `recent`, `list`, `plan`, `player`, `route`, `alert` |
| `place.guide_shown` | All of the guide was there | |
| `place.guide_failed` | It didn't come | [Why](#words-that-many-steps-share) |
| `place.retried` | Tapped Try again after that | |
| `place.read_to_end` | Scrolled to the end of a guide | |
| `place.more_tapped` | Unfolded a part of the text | |
| `place.photo_swiped` | Swiped to another photo | |
| `place.shared` | Tapped Share | |
| `place.map_tapped` | Tapped Show on map, on the page or in a place's menu | |
| `place.looked_around` | Opened Apple's Look Around | |
| `place.heat_explained` | Asked what the hot meter goes by | |
| `place.events_searched` | Tapped Look it up, which searches the web for events at a place | |
| `place.events_answered` | That search came back | `found`, `nothing`, `daily` and `monthly` (a limit was reached), `unavailable` |
| `place.events_expanded` | Unfolded all events at a place | |
| `source.opened` | Opened the web page that something is from | |

### Listening

| Step | What happened | Detail |
|---|---|---|
| `listen.tapped` | Tapped Listen for a place that wasn't in the player yet | |
| `listen.autoplayed` | The guide began by itself, because they turned that on | |
| `listen.heard` | The voice began to speak | |
| `listen.reached` | Got this far, in percent of the recording | `25`, `50`, `75` |
| `listen.finished` | It played to the end | |
| `listen.failed` | The guide didn't come, so there was nothing to hear | [Why](#words-that-many-steps-share) |
| `listen.no_voice` | The iPhone's own voice, which stands in for a missing recording, fell silent | |
| `listen.paused`, `listen.resumed` | In the app, on the Lock Screen or with headphones | |
| `listen.stopped` | Closed the player, or tapped again before the voice came | |
| `listen.skipped_back`, `listen.skipped_forward` | Skipped 15 seconds | |
| `listen.scrubbed` | Dragged to another part | |
| `listen.speed_changed` | Changed the speed | In percent, such as `125` |
| `listen.player_opened` | Opened the large player | |
| `listen.airplay_tapped` | Tapped AirPlay | |

### Search

| Step | What happened | Detail |
|---|---|---|
| `search.typed` | Began to type | |
| `search.submitted` | Searched for what they had typed | |
| `search.suggestion_picked` | Picked one of the suggestions | |
| `search.found` | The search found places | How many |
| `search.nothing_found` | It found none | |
| `search.failed` | It didn't work | |
| `search.retried` | Tapped Try again after that | |
| `search.city_picked` | What they picked is a city or an area, which the app then shows | |

### Favorites and lists

| Step | What happened | Detail |
|---|---|---|
| `favorite.added`, `favorite.removed` | Tapped a place's heart | |
| `favorite.full` | There was no room for one more | |
| `list.picker_opened` | Tapped Add to list | |
| `list.new_tapped` | Tapped New list in Saved | |
| `list.created` | Created a list, there, in Add to list or from a plan | |
| `list.opened` | Opened a list | `favorites`, or `own` for any other |
| `list.place_added`, `list.place_removed` | Added a place to a list of their own, or took one off. A new list that starts with places counts as one | |
| `list.visited`, `list.unvisited` | Ticked a place off, or took the tick away | |
| `list.places_moved` | Changed the order in a list | |
| `list.moved` | Changed the order of the lists | |
| `list.renamed`, `list.deleted` | | |
| `list.map_tapped` | Showed a list on the map | |
| `list.plan_tapped` | Asked the trip planner for a day with the places of a list | |
| `list.find_places_tapped` | Tapped Find places where nothing is saved yet. It opens Discover | |
| `recent.removed`, `recent.cleared` | Took one place off the recently viewed ones, or all | |

### Discover and events

| Step | What happened | Detail |
|---|---|---|
| `discover.interest_opened` | Opened the page with all places of an interest, from Discover or Search | The interest |
| `discover.hot_opened` | Opened the page Hot right now | |
| `discover.events_opened` | Opened the page What's on | |
| `discover.news_opened` | Tapped the card that says that new hot places or events were found | |
| `discover.refreshed` | Pulled down to refresh, in Discover or on one of these pages | |
| `discover.retried` | Tapped Try again where places couldn't be loaded | |
| `discover.more_tapped` | Tapped the card at the end of a row that asks Google for more | The interest |
| `discover.map_tapped` | Showed all of a page on the map | |
| `discover.home_tapped` | Went back from another city to where they are | |
| `event.opened` | Opened an event | |
| `event.kind_picked` | Picked a kind of event on the page What's on | Such as `karaoke` or `live_music` |
| `event.calendar_tapped`, `event.calendar_saved` | Tapped Add to Calendar, and then saved the event | |
| `event.shared` | Tapped Share | |

### Directions

| Step | What happened | Detail |
|---|---|---|
| `route.asked` | Opened the directions to a place | |
| `route.picked` | Picked a way to get there, which the map then shows | `walk`, `transit`, `drive` |
| `route.changed` | Switched to another way on the map | The same |
| `route.maps_opened` | Went on in Apple Maps, turn by turn | |
| `route.ended` | Closed the route | |
| `route.location_tapped` | Went to turn location on, which directions need | |

### Trip planner

| Step | What happened | Detail |
|---|---|---|
| `plan.opened` | Opened the trip planner | |
| `plan.starter_picked` | Picked one of the example questions | Which one, from `1` on |
| `plan.typed` | Began to type | |
| `plan.asked` | Sent a question | |
| `plan.answered`, `plan.failed` | An answer came, or it didn't | [Why](#words-that-many-steps-share) it didn't |
| `plan.retried`, `plan.stopped` | Tapped Try again, or stopped an answer halfway | |
| `plan.restarted` | Started a new plan | |
| `plan.saved` | Saved the places of a plan as a list | |
| `plan.shared` | Tapped Share | |

### Walk mode

| Step | What happened | Detail |
|---|---|---|
| `walk.opened` | Opened Walk mode | |
| `walk.on`, `walk.off` | Turned it on or off | |
| `walk.refused` | It couldn't start | `notifications_off`, `location_off`, `location_approximate` |
| `walk.ended` | It ended by itself after the hours they had chosen | |
| `walk.paused`, `walk.resumed` | Paused it for an hour, or went on | |
| `walk.settings_opened` | Went to iOS Settings to allow what's missing | |
| `walk.source_on`, `walk.source_off` | Chose what to hear about | `favorites`, `popular`, `hot`, `events` |
| `walk.kinds_opened` | Opened Kinds of places | |
| `walk.kind_on`, `walk.kind_off` | Chose a kind of popular place | The interest |
| `walk.distance_changed` | Chose how close a place has to be | `near`, `medium`, `far` |
| `walk.frequency_changed` | Chose how many alerts to get | `few`, `balanced`, `many` |
| `walk.only_walking_on`, `walk.only_walking_off` | Chose to get alerts only while walking, or in a car or train too | |
| `walk.quiet_on`, `walk.quiet_off` | Turned quiet hours on or off | |
| `walk.quiet_time_changed` | Changed when they begin or end. Once a visit | |
| `walk.auto_off_changed` | Chose when Walk mode ends by itself | `h1`, `h2`, `h4`, `h8` (hours), `never` |
| `walk.alerted` | An alert came | |
| `walk.alert_tapped` | Tapped it, or a button on it | `guide`, `directions`, `pause`, `mute` |
| `walk.alerts_opened`, `walk.alerts_cleared` | Opened the recent alerts, or cleared them | |
| `walk.alert_reopened` | Opened a place from there | |
| `walk.muted`, `walk.unmuted` | Chose to get no alerts about a place, or took that back | |
| `walk.muted_opened` | Opened the muted places | |
| `walk.example_sent` | Tapped Send me an example | |
| `walk.example_tapped` | Tapped that example | The same as for an alert |

### Account

| Step | What happened | Detail |
|---|---|---|
| `account.apple_tapped`, `account.apple_cancelled` | Tapped Sign in with Apple, and closed Apple's sheet again | |
| `account.email_opened` | Tapped Use email instead | |
| `account.kind_picked` | Switched between the two forms there | `sign_up`, `sign_in` |
| `account.typed` | Began to type an email address | |
| `account.email_submitted` | Sent the form | `sign_up`, `sign_in` |
| `account.password_forgotten` | Asked for a new password | |
| `account.signed_up` | Got an account of their own. It takes over what the guest account had | `apple`, `email` |
| `account.signed_in` | Signed in to an account that they already had | `apple`, `email` |
| `account.failed` | Signing up or in didn't work, or the password was too short | |
| `account.signed_out` | Signed out. The next step begins a new journey | |
| `account.delete_opened`, `account.delete_confirmed` | Tapped Delete account and data, and then confirmed it. Nobody sees these, because the journey is deleted too, unless they changed their mind or it failed | |
| `account.delete_failed` | It didn't work | |

### Free days and World Guide Plus

| Step | What happened | Detail |
|---|---|---|
| `trial.day_started` | One of the free days began | Which one, `1` to `5` |
| `trial.used_up` | The free days are over: it's a new day after the fifth. Once a visit | |
| `tokens.opened` | Opened the page that says how many tokens are left | |
| `tokens.retried` | Tapped Try again there | |
| `tokens.pack_tapped` | Tapped a pack of tokens to buy | How many tokens, such as `500` |
| `tokens.pack_cancelled`, `tokens.pack_failed`, `tokens.pack_bought` | Closed Apple's payment sheet, paying didn't work, or it did | |
| `plus.shown` | The page about World Guide Plus and Pro opened | |
| `plus.not_open` | It said that subscriptions aren't open yet | |
| `plus.prices_shown`, `plus.prices_failed` | It showed prices, or couldn't load them | |
| `plus.retried` | Tapped Try again after that | |
| `plus.plan_picked` | Picked the other plan | `plus`, `pro` |
| `plus.subscribe_tapped` | Tapped Subscribe, or Change to Pro | `plus`, `pro` |
| `plus.cancelled`, `plus.failed`, `plus.subscribed` | Closed Apple's payment sheet, paying didn't work, or it did | |
| `plus.restore_tapped`, `plus.restored` | Tapped Restore, and a subscription was found | |
| `plus.manage_tapped` | Went to Apple's page about their subscription | |

### Settings

| Step | What happened | Detail |
|---|---|---|
| `settings.opened` | Opened Settings, from the picture in the corner | |
| `settings.autoplay_on`, `settings.autoplay_off` | Chose whether guides play by themselves | |
| `settings.steps_on` | Turned Help improve World Guide back on. Turning it off deletes the journey, so that isn't a step | |
| `legal.opened` | Opened a legal page | `privacy`, `terms` |

### Getting around

| Step | What happened | Detail |
|---|---|---|
| `app.opened`, `app.left` | The app came on screen, or went off it | |
| `tab.tapped` | Switched to another tab | `map`, `discover`, `saved`, `search` |
| `screen.closed` | Closed a page. `screen` says which one | |

### Words that many steps share

- **Interests:** `sightseeing`, `food`, `drinks`, `coffee`, `outdoors`, `museums`, `activities`, `nightlife`,
  `shopping`.
- **Why something didn't come:** `free_days_used`, `too_fast` (too many requests within a minute), `daily` (the
  day's limit), `monthly` (the month's tokens), `network` (the limit for one network), `budget` (a [spending
  ceiling](usage-and-audit.md#spending-ceilings)), `place_is_gone` (Google no longer has it, or its ID belongs to
  another place), `not_signed_in`, `offline`, `unavailable` (anything else).

### Screens

`setup_welcome`, `setup_location`, `setup_interests`, `setup_walk`, the four tabs `map`, `discover`, `saved` and
`search`, the pages `place`, `list`, `interest`, `planner`, `hot_places` and `events`, and what opens over them:
`settings`, `player`, `plus`, `tokens`, `list_picker`, `directions`, `city_picker`, `walk_mode` and `event`.

### What isn't a step

Scrolling, Cancel buttons, a tap on the tab that's open already, copying text, the compass on the map, Edit in a
list, and closing what belongs to a page, such as the interests in Discover. Share in the menu of a long press isn't
noted either, because iOS draws those menus itself and doesn't say so. Neither is what someone does on pages of iOS,
such as its share sheet.

## Privacy

- **What, but not which one.** No step says which place, city, list or event it was about, or what someone typed. In
  the code a step can only carry a number or a word from one of the app's own lists, so nothing else can get in by
  mistake.
- **Nobody's name.** The app makes up the journey's number. The backend sees whose sign-in a report comes with and
  counts it toward that account's 200 a day, but keeps neither the account nor the network address with the steps,
  and the call leaves no [trace](tracing.md). Signing out begins a new journey.
- **No time of day.** Only the day of the first step is kept, and the seconds from there. Cost rows and traces have
  an account and a time, so with a time here one could look up whose journey it is.
- **Stored without the account, which isn't the same as anonymous.** Someone who can read the whole database can
  still match most journeys with an account, because the seconds between two opened guides fit the traces and cost
  rows of only one. Rounding wouldn't change that: a few guides in a row make a pattern of their own. And while only
  one or two people a day are new, the day and the console's Users page are enough. So the app's texts promise only
  what holds: the steps are stored without the account, and we don't connect the two. Nothing in the backend or the
  console does, and nothing should.
- **People know, and can say no.** The first page says it, with a link to the privacy policy, and nothing is sent
  before they tap Get started there. **Settings → Help improve World Guide** turns it off and deletes what was sent.
  [Apple's rules](https://developer.apple.com/app-store/review/guidelines/#data-collection-and-storage) ask for
  both, also when the data is anonymous. Whoever updates from version 2.2, which only testers have, doesn't see the
  first page again. Deleting the account deletes the journey too, back to the last time they signed out.
- **90 days,** then it's deleted in the backend and in the console.
- Neither demo mode nor the Simulator sends anything.

## A new button

1. Add a case to `Journey.Step` in
   [`JourneySteps.swift`](../WorldGuide/WorldGuide/Core/Telemetry/JourneySteps.swift), and call `Journey.log` where
   it happens. `placePhotoSwiped` becomes `place.photo_swiped`. Don't rename one that is in use, or it counts as
   two.
2. Add it to the tables above. A test in `functions/` compares this page with that file.
3. Give it a name in the console's
   [`journey-steps.ts`](https://github.com/colebui/wg-admin-tool/blob/main/src/lib/journey-steps.ts), and add it to
   a funnel if it belongs in one. Until then, the console shows it by its id.

**To see your own steps,** pick **Had it before** on the Funnels page: an iPhone that had World Guide already began
with `update` or `back`. It only counts as a new person on an iPhone that has never had the app.

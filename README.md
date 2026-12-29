# World Guide

World Guide is an iPhone app that works like a tour guide in your pocket. It shows the places worth
knowing about around you, and when you tap one it tells you its story, in writing and out loud.

<p align="center">
  <picture><source media="(prefers-color-scheme: dark)" srcset="docs/screens/map-dark.webp"><img src="docs/screens/map.webp" width="24%" alt="The map of Lisbon with the card of a hot place: its rating, a line about it, Listen and Directions"></picture>
  <picture><source media="(prefers-color-scheme: dark)" srcset="docs/screens/place-dark.webp"><img src="docs/screens/place.webp" width="24%" alt="A place's page: a picture, Listen, Directions, Add to list, Share, and the hot meter with the reason"></picture>
  <picture><source media="(prefers-color-scheme: dark)" srcset="docs/screens/discover-dark.webp"><img src="docs/screens/discover.webp" width="24%" alt="Discover in Lisbon: the trip planner, places that are hot right now, and what's on tonight"></picture>
  <picture><source media="(prefers-color-scheme: dark)" srcset="docs/screens/alert-dark.webp"><img src="docs/screens/alert.webp" width="24%" alt="A Walk mode alert on the Home Screen: a place three minutes away, with a line about it"></picture>
  <br>
  <em>Demo mode, with made-up guides, ratings and events.</em>
</p>

- **Guides for any place.** History, stories, pop culture, fun facts, tips and photos, checked against
  looked-up facts and narrated in a natural voice. A coffee shop gets a short intro. The Eiffel Tower gets
  the full tour.
- **Discover.** The best of the city you're in, or one you're planning to visit, by what you're into:
  sights, food, drinks, coffee, walks, museums, nightlife and more.
- **What's hot and what's on.** Places that more people are reading or writing about than usual, and local
  nights such as karaoke every Thursday, each with a link to where it was found.
- **Walk mode.** Put the phone in your pocket, and it tells you when you walk near a place you saved or
  somewhere worth stopping for. It's off until you turn it on.
- **Trip planner.** Ask for "half a day, lots of walking, ending with drinks" and get a route made of
  real places, which you can save as a list.
- **Lists.** Favorites and your own lists, synced across devices and usable offline.
- **Getting there.** Walking, transit and driving compared at a glance.

## How it works

The app is SwiftUI. The backend is Firebase: Cloud Functions in TypeScript, Firestore and Storage.
The phone holds no key for the AI services or for Google Maps. It asks the backend for a guide, and the
backend does the work once and saves the result for everyone.

```
iPhone app
  └─ "tell me about this place"
       └─ backend: who is asking, and are they within their limits?
            ├─ someone opened this place before → the saved guide, right away
            └─ first visitor
                 1. Google Places: what this place is
                 2. Wikipedia: the whole article, to build on
                 3. Claude writes the guide, and the phone shows it word by word
                 4. meanwhile: photos from the article, and the narration, chapter by chapter
                 5. saved for the next person
```

Every guide and trip plan is traced step by step, and every paid call the backend makes is logged with its
cost. Both show up in the [admin console](https://github.com/colebui/wg-admin-tool), a separate web app with
Microsoft Entra ID sign-in, spending per user, a performance screen and an audit log.

**[docs/DESIGN.md](docs/DESIGN.md)** explains how all of it works and why, and lists every database, API
and service it connects to.

## Repository

```
WorldGuide/   The iPhone app (Xcode project, Swift source, tests)
functions/    The backend (Firebase Cloud Functions, TypeScript)
docs/         Design doc, speed measurements, and the data the admin console reads
scripts/      Setup helper
```

| To | Read |
|---|---|
| Run it yourself | [SETUP.md](SETUP.md) |
| Understand the design | [docs/DESIGN.md](docs/DESIGN.md) |
| See the cost and audit data the console reads | [docs/usage-and-audit.md](docs/usage-and-audit.md) |
| See how requests are traced | [docs/tracing.md](docs/tracing.md) |
| See where people stop, and every step the app notes | [docs/funnels.md](docs/funnels.md) |
| See how long people wait, before and after | [docs/perf/README.md](docs/perf/README.md) |

## License

All rights reserved. The source is published so people can see how the app is built. It is not
licensed for reuse.

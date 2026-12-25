# How long people wait

The goal of the December 2026 speed work was to make every wait in World Guide ten times shorter, or to show why
that can't be done.

- **Guides that are already written are usually there three to ten times sooner.** The app wakes our server when
  it opens, and fetches these guides before anyone taps one. What's left is drawing the page. On a Mac about as
  fast as a new iPhone, the first guide after opening the app is there ten times sooner, and later ones five
  times. On a slower Mac it's still five to nine times for the first guide and three to four for later ones. The
  main exception is each day's first guide on the free plan, which everyone has right now. Our server still
  sends that one, which adds about 0.1 s and the phone's connection, so it stays below ten times.
- **Places that nobody has opened before can't get to ten times with the AI we use.** It first has to write and
  speak the guide. That's 1.3 to 3.6 times faster, if the new AI is as fast as the old one. Ten times takes
  writing the guide before anyone asks for it.

None of this is on people's phones yet (December 24, 2026). The new server and the new app still have to go out.
"New" is what we measured in tests of the finished code. We didn't compare other waits, such as the map and the
trip planner.

## Guides that are already written

| What someone waits for | Before | New |
|---|---|---|
| Our server, asleep after about 15 quiet minutes | 2.6 to 3.0 s | 0 s, or 0.1 s for the first guide of a free day |
| Our server, awake | 0.3 s | 0 s, or 0.1 s for the first guide of a free day |
| Listen | the whole recording had to download first, about 1.7 MB | 0.01 s on a Mac, for guides that the new server wrote |

From the tap until the app has drawn the whole guide:

| | From the old server | Fetched before the tap |
|---|---|---|
| The first guide after opening the app | 3.1 s | 0.3 s (10x) |
| Every guide after that | 0.4 s | 0.08 s (5x) |

Both columns are the new app with sample guides, on a simulated iPhone on a Mac mini (M4), whose processor is
about as fast as a new iPhone's. In the left one the server takes as long as the old one did: 2.8 s for the
first guide, after a quiet spell, and 0.3 s for the others. iOS's opening animation isn't counted, and neither
are the one or two frames (up to 0.03 s) until the picture is on the screen.

**Why later guides stop at five times.** They only took 0.4 s before, so ten times would mean 0.04 s. Drawing
the page takes 0.08 s, and the app is at work for 97% of that, so there's no waiting left to remove. We left out
one part of the page after the other, and no single one is slow. Most of the work is the same for every page,
such as opening it, the buttons and the big picture. Only updating the list of recently viewed places had no
business there (4 to 9% of the work), so that now waits until the page is open. The sections below the
introduction are 16% of the work in a short guide and 30% in a long one. They could come a moment later, but
then that work would fall into the opening animation, which could stutter.

**A slower phone gains less.** GitHub's Macs need about three times as long as the M4 to draw a later guide.
There, the first guide took 3.3 s from the old server and takes 0.4 to 0.6 s now (5 to 9x), and later ones went
from about 0.6 to 0.2 s (3 to 4x) in all but one run. The oldest iPhone that can run the app, an iPhone 11, is
about half as fast as a new one
([1,707](https://everymac.com/systems/apple/iphone/specs/apple-iphone-11-united-states-canada-a2111-specs.html)
against [3,608](https://everymac.com/apple-benchmarks/all-current-apple-devices-benchmarks.html) points in
Geekbench 6 with one core), so it should land in between. That's an estimate until real phones report their
times.

**Sometimes the phone doesn't have the guide yet:** after a very quick tap, for a place opened from an event, a
trip plan or a search suggestion, for a guide that still needs photos, in Low Data Mode, and for the first
guide of a day on the free plan. Opening that one uses up one of the free days, and only our server can count
those, so the phone has just its summary and first photo. Our server then answers in 0.1 s instead of 0.3 s, or
in 0.7 s instead of 1.1 s if it has only just started. If it's still asleep, it takes about 2 s longer. The
phone's connection comes on top.

**Listen** starts right away with guides that the new server has written. It keeps their first ten seconds as a
recording of its own, and the phone gets that one as the guide opens. Today's guides don't have that yet: their
recordings play while they download.

## Places that nobody has opened before

| Counted from when our server is asked | Before | New | If only the AI took time |
|---|---|---|---|
| Photos, if Wikipedia has some | 14.1 s | 0.6 s (22x) | |
| First words | 1.8 s | 1.2 s (1.6x) | 1.0 s (1.9x) |
| 90% of the text | 5.0 s | 3.7 s (1.3x) | 3.4 s (1.5x) |
| The recorded narration can start | 14.1 s | 3.9 s (3.6x) | 3.6 s (3.9x) |
| All of it is ready | 14.1 s | 9.3 s (1.5x) | 8.3 s (1.7x) |

These are our server's times. The phone's connection comes on top, and so does downloading a photo. Nobody has
to wait for the last row: in all seven tests the rest of the narration was ready before its beginning had been
played.

The old server sent the photos last, together with the finished narration. In six of the seven recorded requests
it found none, because of a bug that we fixed on December 4. For those, "Before" is when that last message came.
In the test, every new place has photos.

**Why not ten times?** That would mean the first words after 0.2 s, the text after 0.5 s and the whole narration
after 1.4 s. In the recorded requests the AI alone needed 0.5 to 1.6 s for its first word, and 3.3 to 5.8 s to
write a guide. The last column shows the same from the other side: the new code, as if the database, Google,
Wikipedia and storage answered in no time. About 0.15 s of it is our own code.

The narration could still start sooner, after about 2.8 s (5x), if it played while the voice is still being
made. That takes another way of playing it. Ten times would also take a faster voice and a faster AI.

**What does work** is writing guides before anyone opens them, for roughly $0.10 each with the standard voice
and $0.20 with the more natural one that famous places get. From then on they open like any other written guide.

Two things can still change these numbers:

- **The AI.** GPT-4o wrote the recorded guides. The new version uses Claude, which we haven't timed yet, so the
  test gives it GPT-4o's speed. Claude may start later, write more slowly or write more. Every row but the
  photos would move with that. If it starts one second later, for example, the first words come after 2.2 s,
  which is later than before. The first guides after the release will show it.
- **The voice.** The recorded requests don't show how long ElevenLabs needs before it starts to speak, so we
  assumed one second. If it's 0 or 2.5 seconds, the narration can start after 3.0 or 5.2 s, and all of it is
  ready after 6 or 14 s.

## Other waits

- **Map pins, Discover's lists, search and transit** come from Google at the moment someone looks, so they take
  as long as Google does.
- **The trip planner** writes every answer as someone asks, so its first words depend on the AI as well.

We haven't compared these with the old version. The new app reports how long it takes from opening it until
there are pins, and our server records when the planner's first words came.

## How it's measured

- **Our server** (`results.json`). When 11 guides were opened in the live app between December 4 and 13, our
  server recorded how long every step took: the database, Google, Wikipedia, the AI, the voice, storage. A test
  repeats these requests with the old and the new code, and every step takes as long as it did then. With the
  old code, each request takes as long as it really did, within 3%.
  - Our server's times in the tables are the middle ones of 4 written guides or 7 new places. The longest wait
    for the first words went from 4.9 s to 3.6 s. The longest one for the narration went from 22.4 s to 7.5 s,
    and the place that took 22.4 s now takes 6.7 s.
  - The 2.6 and 3.0 s after a quiet spell are two of the recorded requests, about 2 s of each to start the
    server. The 0.3 and 0.1 s leave out what each of the four written guides also had to wait for: connecting to
    the database on a server that had just started, or a search for missing photos.
  - The AI writes as fast as it did then, but the new version has it write about 14% less for the same guide.
- **The app** (`app.json`). The app takes these times itself, on a simulated iPhone 17 and in a build like the
  App Store's. On the M4, a one-time test (not in the repository) opened the app's real pages: ten starts with
  the old server's times and ten with guides fetched ahead, seven guides each. The table has the middle times.
  The Mac was running other tests as well, so these times are more likely too long than too short. On GitHub's
  Macs, `SpeedTests` taps through the app, five times for each number. GitHub repeats that after every change to
  the app (`.github/workflows/speed.yml`).
  - GitHub's Macs are uneven, so compare more than one run. In the first of two, later guides gained nothing
    from being fetched ahead: three of the five took 0.6 to 1.2 s. That didn't happen again: in the second run
    and 66 more openings, none took longer than 0.42 s.
- **By hand.** On the M4 we timed Listen 12 times, with the beginning already on the phone. For the parts of a
  page, we counted the instructions the processor carries out from the tap until the page is drawn, in the app's
  main thread, which does the drawing. That hardly depends on what else the Mac is doing. On both kinds of Mac,
  we timed how much of a wait that thread spends working (24 later guides on the M4, 66 on GitHub's).
- **Real phones.** There are no times yet. Once the new app is out, it sends them to our server, which stores
  them without who or where, and the admin console's Performance screen shows them. Then we'll see whether the
  numbers on this page hold.

To measure the server again, with the old version for comparison:

```
git worktree add ../before 114dc33
(cd ../before/functions && npm ci && npm run build)
cd functions && npm ci && npm run build
node bench/replay.mjs --before ../../before/functions
```

# How long people wait

The goal of the December 2026 speed work was to make every wait in World Guide ten times shorter, or to show why
that can't be done.

- **Guides that are already written are usually there three to ten times sooner.** The app wakes our server when
  it opens, and fetches these guides before anyone taps one. What's left is drawing the page. On a Mac about as
  fast as a new iPhone, the first guide after opening the app is there ten times sooner, and later ones five
  times. On a slower Mac it's still five to nine times for the first guide and three to four for most later ones.
  The main exception is each day's first guide on the free plan, which everyone has right now. Our server still
  sends that one, which adds about 0.1 s and the phone's connection, so it stays below ten times.
- **Places that nobody has opened before can't get to ten times with an AI that writes and speaks the guide
  first.** Photos come 28 times sooner. The narration can start 4.4 times sooner at famous places and 1.9 times
  at all others. The first words take as long as they did, and the end of the text takes longer, because Claude
  waits for a web search, thinks about the stories before it tells them, and writes twice as much. Ten times
  takes writing the guide before anyone asks for it.
- **For about 2,400 sights, the text is written already.** The first place of these that was opened had all of
  its text after 0.6 s. Only the voice is made then, so its narration could start after 5.5 s.

The new server has been live since December 25, 2026, and has everything on this page since December 26. The new
app is in TestFlight. Real phones have only just begun to report their times, so "New" is what we measured in
tests of the finished code. We didn't compare other waits, such as the map and the trip planner.

## Guides that are already written

| What someone waits for | Before | New |
|---|---|---|
| Our server, asleep after about 15 quiet minutes | 2.6 to 3.0 s | 0 s, or 0.1 s for a day's first guide on the free plan |
| Our server, awake | 0.3 s | 0 s, or 0.1 s for a day's first guide on the free plan |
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
from about 0.6 to 0.2 s (3 to 4x). The oldest iPhone that can run the app, an iPhone 11, is about half as fast
as a new one
([1,707](https://everymac.com/systems/apple/iphone/specs/apple-iphone-11-united-states-canada-a2111-specs.html)
against [3,608](https://everymac.com/apple-benchmarks/all-current-apple-devices-benchmarks.html) points in
Geekbench 6 with one core), so it should land in between. That's an estimate until such a phone reports its
times.

**Sometimes the phone doesn't have the guide yet:** after a very quick tap, for a place opened from an event, a
trip plan or a search suggestion, for a guide that still needs photos, in Low Data Mode, and for the first
guide of a day on the free plan. Opening that one uses up one of the free days, and only our server can count
those, so the phone has just its summary and first photo. Our server then answers in 0.1 s instead of 0.3 s, or
in 0.7 s instead of 1.1 s if it has only just started. The phone's connection comes on top.

**A timer keeps our server awake.** Google shuts a server down after about 15 quiet minutes, and the next call
waits for a new one to start. On December 25 that took 2.3 to 2.8 s, where a call otherwise takes less than 0.1
s. The app wakes the server as it opens, but asks it for the guides nearby right after that. So after a quiet
spell these came two to three seconds late, and someone who tapped before then waited. Since December 26 a timer
calls the server every ten minutes, for at most $0.10 a month. When the app was opened after 36 quiet minutes that
day, its first calls took 0.2 s at most. Then nobody used the app for almost 14 hours, and the same server stayed
awake all that time. The timer can't prevent every one of these waits, because Google may replace a server
whenever it wants.

**Listen** starts right away with guides that the new server has written. It keeps their first sentences as a
recording of its own, and the phone gets that one as the guide opens. Older guides don't have that: their
recordings play while they download.

## Places that nobody has opened before

| Counted from when our server is asked | Before | New | If only the AI took time |
|---|---|---|---|
| Photos, if Wikipedia has some | 13.6 s | 0.5 s (28x) | |
| First words | 1.7 s | 1.7 s (the same) | 1.2 s (1.4x) |
| The recorded narration can start, at famous places | 13.2 s | 3.0 s (4.4x) | 2.7 s (4.9x) |
| The recorded narration can start, at all others | 14.1 s | 7.6 s (1.9x) | 5.7 s (2.4x) |
| 90% of the text | 4.8 s | 32 s | 32 s |
| All of it is ready | 13.6 s | 36 s | 35 s |

These are our server's times. The phone's connection comes on top, and so does downloading a photo.

**The last two rows got slower, on purpose.** Claude writes the guides now instead of GPT-4o. It searches the
web for what young people know the place from, which takes about 5 s, thinks for about 20 s, and writes twice
as much. So it's asked to write the summary and the introduction first, without thinking, and people read or
hear those meanwhile. Read at a normal pace, they last 20 to 35 seconds, which is about when the rest begins.
But someone who skips straight to the tips waits about 25 seconds longer than before.

**The first words come no sooner than from the old server.** The version that was live until the evening of
December 25 needed 1.1 s in this test. Nearly all of the difference is Claude, which needed longer until its
first word when we timed it again that afternoon. We don't know why. It isn't the longer article, because a
laundromat that has none took just as much longer. Claude's speed also changes from hour to hour, so the next
timing can look different.

**At most sights, finding the article takes no extra time.** Photos need a place's Wikipedia article, and so
does Claude. A search for it takes about 0.2 s and sometimes over a second. So the server also asks for the
article under the place's own name, at the same time. We tried both with 48 places. 45 have an article, and 36
of those were found by name, after 0.08 s instead of 0.17 s. At these, photos come after 0.45 s in the test
and the first words after 1.6 s. Where only the search finds the article, that's about 0.6 s and 1.7 s.

**The first recording is short, and longer ones follow.** The less it says, the sooner it's there. So it holds
only the first sentence or two, usually 7 to 11 s of speech. Before that is over, the server sends one with all
of the introduction. Up to two more come as Claude writes the next chapter: one with its first sentences, and
then one with all of it. The app goes on in those (from version 2.2 on), until the whole narration is there.

**It's seldom silent in between, at normal speed.** The introduction lasts about half a minute, and now and then
Claude is still thinking when it's over. For 23 test guides we know when Claude wrote what. Someone who listens
to them from the first moment would wait after the introduction in four of them, for 2 to 8 s. If the next
chapter were recorded only once all of it is written, that would be 1 to 2 s longer, and a fifth guide would
pause too. Whoever listens faster is through the introduction sooner, but Claude needs just as long. So at 1.5
times the speed, 16 of the 23 would pause, and at double speed about 20, for up to 21 s.

**Listen depends on the voice.** Famous places have ElevenLabs' voice, which needs about a second for the first
sentence or two. The standard voice of all other places needs about four, however little it says. So Listen
works after 5.5 to 8 s there, and it takes longest when the server has only just started. It took 14 and 22 s
before, at the only two such places we have recorded, and there the server had just started too. So "1.9
times" is a rough number.

**On the live server**, the first new place since the evening of December 25 was a little quicker than the
table. Its first words came after about 1.5 s, its narration could start after 6.2 s, all of the text was
there after 26.9 s and everything after 31.5 s. The web search took 4.2 s, while the beginning was written.
The place has the standard voice.

**Saving the recording gets a second try after two seconds.** At one of the first live guides that took 10.6
s, and the 28 others that we timed took 0.6 s at most. We don't know what held it up.

The old server sent the photos last, together with the finished narration. In six of the seven recorded requests
it found none, because of a bug that we fixed on December 4. For those, "Before" is when that last message came.
In the test, every new place has photos.

**Why not ten times?** That would mean the first words after 0.2 s and the narration after 1.3 s. Claude alone
needs 0.8 to 2.5 s until there's a word to read, usually about 1 s, and ElevenLabs 0.9 to 1.6 s for the first
sentence or two. The last column shows the same from the other side: the new code, as if the database, Google,
Wikipedia and storage answered in no time. About 0.15 s of it is our own code. For famous places, the
narration could start up to a second sooner if it played while the voice is still being made. That takes
another way of playing it.

**What does work** is writing guides before anyone opens them. For about 2,400 sights in 38 cities that's done
for the text. Claude wrote them all in one go on December 25, for about 8 cents each, and the server has had
them since that evening. Looking the place up is all that's left before the text can be shown. At the first of
these places that was opened, text and photos were there after 0.6 s. The voice is still made when someone
opens the place, because thousands of recordings that maybe nobody plays would cost too much. So the narration
could start after 5.5 s, and all of it was there after 12.4 s.

With the narration made ahead too, a guide opens like any other written one. For one of these sights, that
would cost another $0.07 to $0.16 with the standard voice, and $0.25 to $0.37 with the more natural one that
famous places get.

### Making Claude start sooner

When the new server went live, it needed 3.4 to 6.0 s for the first words of nine new places, longer than the
old one, because Claude thought first. So we timed eleven ways of asking for the same ten places, 140 guides
in all. Three AI readers then compared guides from nine of the ways, without knowing which was which. That was
on the morning of December 25, with the prompt of that time.

| Way of asking | First words, from asking Claude | All of the text | How it reads, against the first row |
|---|---|---|---|
| All at once, and it thinks first | 3.6 s | 11.1 s | (7.1 to 8.5 of 10) |
| **The beginning at once, then it thinks about the rest** (what we use) | 0.7 s | 11.6 s | +0.2 |
| It lists the three best things first, and doesn't think | 1.1 s | 7.4 s | -0.3 |
| It's told not to think (four wordings, three of them read) | 0.7 to 0.9 s | 6.4 to 7.0 s | -1.0 to -1.8 |
| Claude Sonnet 5.5, without thinking (two settings, one of them read) | 1.0 s | 10.0 to 10.2 s | -3.4 |
| Claude Haiku 5.5, without thinking (two settings) | 0.7 to 0.8 s | 6.4 to 6.9 s | -5.3 to -5.4 |

The others that don't think retell the article, say the same fact three times, and tell stories in which
nothing happens. We also checked the facts of the first two rows: one small mistake in 356 claims for the way
we use, 14 in 918 for the one before. Both cost about 2 cents of Claude per guide then.

`functions/bench/claude.mjs` did the timing. It still has six of the eleven ways, and can time the next idea the
same way. The reading and the fact check aren't in the repository.

**Since that evening, Claude tries harder on the rest.** The second request runs on high effort. In 17 guides
timed that way, the first words still came 0.8 to 2.5 s after asking Claude, usually after 1.0 s. They take
longest when Claude thinks for a moment all the same, as it did in six of the 17. The rest began after 18 to
32 s at known places. When Claude is still thinking at its limit of 12,000 tokens, it's asked once more on low
effort. None of our guides came near that: they took 6,000 at most.

## Other waits

- **Well-known places** on the map and in Discover come from our own database, about as fast as a saved guide. The first
  person to look at a part of the world waits until Wikipedia and Google have answered, which should take a second or
  two. We haven't timed that on the live server yet.
- **Search, transit, and more places for the map or Discover** come from Google at the moment someone asks, so they take as
  long as Google does.
- **The trip planner** writes every answer as someone asks, so its first words depend on the AI as well.

We haven't compared these with the old version. The new app reports how long it takes from opening it until
there are pins, and our server records when the planner's first words came.

## How it's measured

- **Our server** (`results.json`). When 11 guides were opened in the live app between December 4 and 13, our
  server recorded how long every step took: the database, Google, Wikipedia, the AI, the voice, storage. A test
  repeats these requests with the old and the new code, and every step takes as long as it did then. With the
  old code, each request takes as long as it really did, within 4%.
  - New guides are different: GPT-4o wrote the recorded ones, and Claude writes them now. So with the new
    code, Claude and the voices take what they took on December 25: Claude in ten test guides that were timed
    that afternoon, the voices in the first nine guides of the live server. The time that Claude waited for
    the web search is left out, because the test adds its own: 5 s for the search and 0.1 s for an article
    with all of its text, as measured. When the test was set up like the server of that morning, its first
    words, narration and whole guide came at most 15% too soon. Photos vary more: 0.5 to 1.6 s on the live
    server.
  - Two times for the narration's start are worked out and not timed. The timed guides say when Claude had
    written 245 to 341 characters of the introduction, and the first recording now holds 108 to 198. The test
    takes an even pace up to there. And ElevenLabs never got a text of less than 132 characters while we timed
    it. So at famous places, the test may be up to 0.3 s too quick.
  - The pauses are worked out as well, from what Claude wrote when in 23 guides on December 25, with 5 s for
    the web search. Those guides aren't in the repository, and nobody has listened to them that way.
  - In the test, eight of the ten new places have an article under their own name, about as many as in real
    life (`functions/bench/articles.mjs`).
  - Nobody was reading the live server's guides while they were written. Their first words are when Claude's
    first letter came, plus what it took in the test from there to the first whole word: usually 0.4 s, and
    0.1 s with the old way of asking.
  - Our server's times in the tables are the middle ones of 4 written guides and 10 new places. The 10 are
    made from the 7 recorded requests, so three of those count twice, before and now. The longest wait for the
    first words went from 4.9 s to 3.1 s, and for the narration from 22.4 s to 7.9 s.
  - The 2.6 and 3.0 s after a quiet spell are two of the recorded requests, about 2 s of each to start the
    server. The 0.3 and 0.1 s leave out what each of the four written guides also had to wait for: connecting to
    the database on a server that had just started, or a search for missing photos.
- **The app** (`app.json`). The app takes these times itself, on a simulated iPhone 17 and in a build like the
  App Store's. On the M4, a one-time test (not in the repository) opened the app's real pages: ten starts with
  the old server's times and ten with guides fetched ahead, seven guides each. The table has the middle times.
  The Mac was running other tests as well, so these times are more likely too long than too short. On GitHub's
  Macs, `SpeedTests` taps through the app, five times for each number. GitHub repeats that after every change to
  the app (`.github/workflows/speed.yml`).
  - On GitHub's Macs, 5 of 20 later guides took 0.5 to 1.2 s. We recorded what the app does there, in 72 more
    openings. In the 36 with the guide on the phone, it never stood still for more than 0.05 s. The slowest of
    them took up to twice the usual processor time and stopped many times for a moment. In the 36 at the old
    server's pace there were three longer standstills, and in all three iOS was reading its own fonts or icons
    from the disk. So it was never our code, the map or Look Around. These Macs have far more to do than they
    can: compare the middle times, and more than one run.
- **By hand.** On the M4 we timed Listen 12 times, with the beginning already on the phone. For the parts of a
  page, we counted the instructions the processor carries out from the tap until the page is drawn, in the app's
  main thread, which does the drawing. That hardly depends on what else the Mac is doing. On both kinds of Mac,
  we timed how much of a wait that thread spends working (24 later guides on the M4, 66 on GitHub's).
- **Real phones.** The app sends its times to our server, which stores them without who or where, and the admin
  console's Performance screen shows them. The first one from an iPhone came on December 26: the first words were
  there 0.13 s after the tap, for a guide that was on the phone already. It takes many more to see whether the
  numbers on this page hold. The same screen shows how long the live server and Claude take.

To measure the server again, with the old version for comparison:

```
git worktree add ../before 114dc33
(cd ../before/functions && npm ci && npm run build)
cd functions && npm ci && npm run build
node bench/replay.mjs --before ../../before/functions
```

After a change to the prompt or the model, time Claude again first. That costs 2 to 12 cents a guide:
`bench/claude.mjs` says how, and the times go into `bench/recorded.json`.

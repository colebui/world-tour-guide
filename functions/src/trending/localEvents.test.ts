// One row per night, whatever the searches call it, and nothing an editor hid comes back.

import { test } from "node:test";
import assert from "node:assert/strict";
import { Timestamp } from "firebase-admin/firestore";
import type { FoundEvent } from "./findEvents";
import { isHidden, mergeNights, toHidden, toLocalEvent, withoutKnownDates } from "./localEvents";
import { isOn, withDates, type Recurrence } from "./recurrence";
import { daysFrom, type LocalEvent } from "./store";

const now = Timestamp.fromDate(new Date("2026-12-24T18:00:00Z")); // a Thursday
const later = (days: number) => daysFrom(now, days);
const weekly = (weekday: number, startTime: string | null = "21:00"): Recurrence => ({ kind: "weekly", weekday, startTime, endTime: null });
const once = (date: string, startTime: string | null = "21:00"): Recurrence => ({ kind: "once", date, startTime, endTime: null });
const run = (date: string, lastDate: string, hours: string | null = null): Recurrence =>
  ({ kind: "once", date, lastDate, startTime: hours && "10:00", endTime: hours });

const row = (title: string, over: Partial<FoundEvent & { placeId: string }> = {}, at = now): LocalEvent => toLocalEvent({
  venue: "The Blue Door", address: "", title, category: "karaoke", recurrence: weekly(4),
  sourceUrl: "https://door.example/", sourceName: "door.example", confidence: 0.9, ...over,
}, { placeId: over.placeId ?? "ChIJdoor00000", lat: 30.25, lng: -97.75, cell: "302_-978", locatedAt: at }, { city: null, timeZone: "UTC" }, at);

test("one row per kind of night and weekday, and a one-off goes the day after it happened", () => {
  assert.equal(row("Karaoke Night").id, row("Thirsty Thursday Karaoke", { recurrence: weekly(4, "20:00") }).id);
  assert.notEqual(row("Karaoke Night").id, row("Karaoke Night", { recurrence: weekly(5) }).id);
  assert.equal(row("Karaoke Night").expiresAt.toMillis(), later(28).toMillis());
  assert.equal(row("Karaoke Night", { recurrence: once("2026-12-31", null) }).expiresAt.toDate().toISOString(), "2027-01-02T00:00:00.000Z");
});

test("an event an editor hid stays hidden under another name or kind, but not on another day", () => {
  const hidden = toHidden(row("Karaoke Night"), now);
  const isGone = (...e: LocalEvent[]) => e.map((x) => isHidden(hidden, x));
  assert.deepEqual(isGone(
    row("Sing Along"), row("Thursday Karaoke", { category: "other" }),
    row("Weekly Karaoke", { category: "other", recurrence: once("2026-12-31") }), // its next date
  ), [true, true, true]);
  assert.deepEqual(isGone(
    row("Karaoke Night", { recurrence: weekly(5) }), row("Karaoke Night", { recurrence: once("2027-01-01") }),
    row("Karaoke Night", { placeId: "ChIJother0000", category: "other" }), row("Trivia", { category: "trivia" }),
  ), [false, false, false, false]);
});

test("hiding one event leaves others alone whose names only look alike", () => {
  const alike = [["Club Night", "Karaoke Night"], ["House Music", "Live Music"], ["Open House", "Open Mic"], ["Live Music", "Live Music Brunch"]];
  for (const [a, b] of alike) {
    assert.equal(isHidden(toHidden(row(a), now), row(b, { category: "other" })), false, `${a} / ${b}`);
    assert.equal(isHidden(toHidden(row(b), now), row(a, { category: "other" })), false, `${b} / ${a}`);
  }
});

test("hiding a market's Christmas week leaves its every Saturday, and hiding the children's concert the other one", () => {
  const market = (recurrence: Recurrence) => row("LxMarket", { category: "market", recurrence });
  const week = toHidden(market(run("2026-12-24", "2026-12-27")), now);
  assert.deepEqual([once("2026-12-26"), once("2027-01-09"), weekly(6)].map((r) => isHidden(week, market(r))), [true, false, false]);
  const concert = (title: string, startTime: string | null) => row(title, { category: "live_music", recurrence: once("2026-12-31", startTime) });
  assert.equal(isHidden(toHidden(concert("Capitão Fausto for Kids", null), now), concert("Capitão Fausto", "21:30")), false);
});

const names = (rows: LocalEvent[]) => rows.map((e) => [e.title, e.category, e.recurrence.startTime]);
/** Everything that is stored after a search: one row per ID, as in Firestore. */
function after(found: LocalEvent[], stored: LocalEvent[]): LocalEvent[] {
  const { save, drop } = mergeNights(found, stored);
  const all = new Map([...stored, ...save].map((e) => [e.id, e]));
  drop.forEach((e) => all.delete(e.id));
  return [...all.values()];
}

test("a night that a later search files under another kind or name replaces the row it had", () => {
  const stored = [row("Salsa Night", { category: "dancing" }, later(-9)), row("Trivia", { category: "trivia" }, later(-9))];
  const { save, drop } = mergeNights([row("Salsa Nights", { category: "dj" })], stored);
  assert.deepEqual([names(save), names(drop)], [[["Salsa Nights", "dj", "21:00"]], [["Salsa Night", "dancing", "21:00"]]]);
  assert.equal(save[0].firstSeenAt.toMillis(), later(-9).toMillis());
  // When the names only look alike, it has to start at the same time.
  const jam = (startTime: string | null) => row("Blues Jam", { category: "live_music", recurrence: weekly(3, startTime) }, later(-9));
  const open = (startTime: string | null) => row("Open Blues Jam", { category: "open_mic", recurrence: weekly(3, startTime) });
  assert.deepEqual([["20:00", "20:00"], ["20:00", "22:00"], ["20:00", null], [null, null]].map(([a, b]) => after([open(a)], [jam(b)]).length), [1, 2, 2, 2]);
  // The quiz during the happy hour is something else, also when an editor hides one of them.
  const [happy, quiz] = [row("Happy Hour", { category: "happy_hour" }), row("Happy Hour Trivia", { category: "trivia" }, later(-9))];
  assert.deepEqual([after([happy], [quiz]).length, isHidden(toHidden(happy), quiz), isHidden(toHidden(quiz), happy)], [2, false, false]);
});

test("a start time that was known stays known, and one that is found out later is added", () => {
  const party = (startTime: string | null, at = now) => row("New Year's Eve Party", { category: "other", recurrence: once("2026-12-31", startTime) }, at);
  for (const [first, second] of [["20:00", null], [null, "20:00"]]) {
    assert.deepEqual(names(after([party(second)], [party(first, later(-3))])), [["New Year's Eve Party", "other", "20:00"]]);
  }
  const night = (title: string, startTime: string | null = null) => row(title, { recurrence: weekly(4, startTime) });
  for (const title of ["Karaoke", "Late Night Karaoke"]) {
    assert.deepEqual(names(after([night(title)], [night("Karaoke Night", "21:00")])), [[title, "karaoke", "21:00"]]);
  }
  // A bar has one quiz in an evening, whatever the company that runs it calls it.
  const quiz = (title: string, startTime: string | null, at = now) => row(title, { category: "trivia", recurrence: weekly(2, startTime) }, at);
  const known = quiz("Pub Trivia", "19:00", later(-7));
  assert.deepEqual(names(after([quiz("Geeks Who Drink", null)], [known])), [["Geeks Who Drink", "trivia", "19:00"]]);
  // A time that is found now counts more, and the children's quiz in the afternoon is another one.
  const other = (title: string, startTime: string) => ({ ...quiz(title, startTime), confidence: 0.75 });
  assert.deepEqual(names(after([quiz("Geeks Who Drink", null), other("Trivia", "20:00")], [known])), [["Geeks Who Drink", "trivia", "20:00"]]);
  assert.deepEqual(names(after([quiz("Pub Trivia", null), other("Kids Trivia", "16:00")], [])), [["Pub Trivia", "trivia", null]]);
  // Two concerts share a row, but not a time.
  const music = (title: string, startTime: string | null = null) => row(title, { category: "live_music", recurrence: weekly(4, startTime) });
  assert.deepEqual(names(after([music("Dinner with Fado"), { ...music("Fado at Midnight", "23:30"), confidence: 0.75 }], [])), [["Dinner with Fado", "live_music", null]]);
  assert.deepEqual(names(after([music("Fado")], [music("Fado at Midnight", "23:30")])), [["Fado", "live_music", "23:30"]]);
  // Doors at 19:00 and the show at 20:00 are one party, as the last search has it.
  assert.deepEqual(names(after([party("19:00")], [party("20:00", later(-3))])), [["New Year's Eve Party", "other", "19:00"]]);
});

test("an end that was known stays known when a page only says when it starts", () => {
  const night = (startTime: string | null, endTime: string | null, title = "Karaoke") =>
    row(title, { recurrence: { kind: "weekly", weekday: 4, startTime, endTime } });
  const end = (found: LocalEvent, stored: LocalEvent) => after([found], [stored])[0].recurrence.endTime;
  assert.equal(end(night("20:00", null), night("20:00", "02:00", "Karaoke Night")), "02:00");
  assert.equal(end(night("20:00", "23:00"), night("20:00", "02:00")), "23:00", "the new one counts");
  // Not when it starts at another time now, or when it was the end of another night.
  assert.equal(end(night("21:30", null), night("20:00", "02:00")), null);
  assert.equal(end(night("20:00", null, "Dinner with Fado"), night("20:00", "23:00", "Fado at Midnight")), null);
});

/** On Thursdays, with days off and with dates for which its page lists it. */
const thursdays = (title: string, startTime: string | null, off: string[], listed: string[] = [], over: Partial<FoundEvent> = {}, at = now) =>
  row(title, { recurrence: withDates(weekly(4, startTime), off, listed), ...over }, at);

test("a day off that was known stays known, and one that is found later is added", () => {
  const off = (found: LocalEvent, stored: LocalEvent) => after([found], [stored])[0].recurrence.notOn;
  const known = (title: string, ...days: string[]) => thursdays(title, "21:00", days, [], {}, later(-7));
  assert.deepEqual(["Karaoke", "Late Night Karaoke"].map((title) => off(thursdays(title, "21:00", []), known("Karaoke Night", "2027-01-07"))), [["2027-01-07"], ["2027-01-07"]]);
  assert.deepEqual(off(thursdays("Karaoke", "21:00", ["2027-01-14", "2026-12-24"]), known("Karaoke", "2026-12-17", "2027-01-07")),
    ["2026-12-24", "2027-01-07", "2027-01-14"], "and what is over is forgotten");
  assert.equal("notOn" in after([row("Karaoke")], [known("Karaoke", "2026-12-17")])[0].recurrence, false, "Firestore takes no undefined");
  const afterMidnight = Timestamp.fromDate(new Date("2026-12-25T00:30:00Z"));
  assert.deepEqual(off(row("Karaoke", {}, afterMidnight), known("Karaoke", "2026-12-24")), ["2026-12-24"], "or yesterday's would seem to be on until late");
  // A bar has one quiz in an evening, also when two pages differ on its name and its time.
  const quiz = { category: "trivia" as const };
  const pages = [thursdays("Pub Quiz", "19:00", [], [], quiz), thursdays("Geeks Who Drink", "19:30", ["2027-01-07"], [], { ...quiz, confidence: 0.75 })];
  for (const kept of [after(pages, []), after([pages[0]], [pages[1]]), after([pages[1]], [pages[0]])]) {
    assert.deepEqual(kept.map((e) => e.recurrence.notOn), [["2027-01-07"]]);
  }
  // Two bands share a row. They are one night when they play at the same time.
  const music = { category: "live_music" as const };
  const jam = (time: string | null) => thursdays("Blues Jam", time, ["2027-01-07"], [], music, later(-14));
  assert.deepEqual([["19:00", "19:00"], ["22:00", "19:00"], [null, "19:00"], [null, null]].map(([time, jamTime]) => off(thursdays("Late Trio", time, [], [], music), jam(jamTime))),
    [["2027-01-07"], undefined, undefined, undefined]);
});

test("for each date the surest page counts, and of two that are as sure the newer one", () => {
  const isOnAt = (day: string, ...all: LocalEvent[][]) => all.map((kept) => kept.map((e) => isOn(e.recurrence, day)));
  const [own, listing] = [thursdays("Karaoke Night", "21:00", [], ["2027-01-07"]), thursdays("Karaoke", "21:00", ["2027-01-07"], [], { confidence: 0.75 })];
  assert.deepEqual(isOnAt("2027-01-07", after([listing], []), after([own, listing], []), after([listing], [own]), after([own], [listing])), [[false], [true], [true], [true]]);
  // The bar's page had karaoke on New Year's Eve, and has called it off since.
  const planned = thursdays("Karaoke", "21:00", [], ["2026-12-31"], {}, later(-7));
  assert.deepEqual(isOnAt("2026-12-31", after([row("Karaoke")], []), after([planned], []), after([thursdays("Karaoke", "21:00", ["2026-12-31"])], [planned])), [[false], [true], [false]]);
  // Its page has no dates, so what the karaoke company says next about its own still counts.
  const company = (off: string[], listed: string[], at = now) => thursdays("Karaoke", "21:00", off, listed, { confidence: 0.75 }, at);
  const both = after([row("Karaoke Night", {}, later(-3))], [company([], ["2027-01-07", "2027-01-14"], later(-7))]);
  assert.deepEqual(isOnAt("2027-01-14", both, after([company(["2027-01-14"], ["2027-01-07"])], both)), [[true], [false]]);
  // Not when the bar's page has that day itself. And a page without dates doesn't make it less sure.
  const sure = after([thursdays("Karaoke Night", "21:00", [], ["2027-01-14"], {}, later(-3))], [company([], ["2027-01-07"], later(-7))]);
  assert.deepEqual(isOnAt("2027-01-14", after([company(["2027-01-14"], ["2027-01-07"])], sure)), [[true]]);
  assert.deepEqual(after([row("Karaoke Night"), company([], [])], []).map((e) => e.confidence), [0.9]);
  // When it only says the day, the time is the one of every week.
  const [untimed, timed] = [thursdays("Karaoke Night", null, [], ["2026-12-31"]), { ...row("Karaoke"), confidence: 0.75 }];
  for (const kept of [after([untimed, timed], []), after([untimed], [timed]), after([timed], [untimed])]) {
    assert.deepEqual([kept.map((e) => e.recurrence.startTime), ...isOnAt("2026-12-31", kept)], [["21:00"], [true]]);
  }
});

test("a night with a name and a time stays when others only say that there is music", () => {
  const music = (title: string, startTime: string | null = null) => row(title, { category: "live_music", recurrence: weekly(1, startTime) });
  const [live, jam] = [music("Live jazz"), music("Monday Jazz Jam", "21:00")];
  for (const kept of [after([live, jam], []), after([jam, live], []), after([jam], [live]), after([live], [jam])]) {
    assert.deepEqual(names(kept), [["Monday Jazz Jam", "live_music", "21:00"]]);
  }
  // With a time it's what the bar has now. Without one it takes the place of another that has none.
  assert.deepEqual(names(after([music("Blues Night", "20:00")], [jam])), [["Blues Night", "live_music", "20:00"]]);
  assert.deepEqual(names(after([music("Blues Night")], [live])), [["Blues Night", "live_music", null]]);
  // On most nights it says what the place is like. Then even a name without a time says more.
  const everyNight = (startTime: string | null = null, at = now) => [0, 1, 2, 3, 4, 5, 6].map((weekday) => row("Live jazz", { category: "live_music", recurrence: weekly(weekday, startTime) }, at));
  const onMonday = (kept: LocalEvent[]) => [kept.length, ...names(kept.filter((e) => e.id === jam.id)).map(([title]) => title)];
  for (const title of ["Monday Jazz Jam", "Live Jazz with the Kyle Thompson Trio"]) {
    const named = music(title);
    for (const kept of [after([...everyNight(), named], []), after([named, ...everyNight()], []), after([named], everyNight()), after(everyNight(), [named])]) {
      assert.deepEqual(onMonday(kept), [7, title]);
    }
  }
  // Not when it takes a break, or is soon gone. And whatever is kept, every evening has been found now.
  const jazzJam = (off: string[], days: number) => row("Monday Jazz Jam", { category: "live_music", recurrence: withDates(weekly(1, null), off, []) }, later(days));
  assert.deepEqual([jazzJam([], -7), jazzJam(["2026-12-21"], -7), jazzJam(["2026-12-28"], -7), jazzJam([], -14)].map((known) => onMonday(after(everyNight(), [known]))),
    [[7, "Monday Jazz Jam"], [7, "Monday Jazz Jam"], [7, "Live jazz"], [7, "Live jazz"]]);
  const trio = row("Late Trio", { category: "live_music", recurrence: withDates(weekly(4, null), ["2026-12-31"], []) });
  assert.ok(names(after(everyNight(), [trio])).some(([title]) => title === "Late Trio"), "on New Year's Eve the live jazz is off too");
  for (const days of [-7, -20]) {
    const kept = after([...everyNight(), music("Monday Jazz Jam")], everyNight("20:00", later(days)));
    assert.deepEqual([kept.length, kept.filter((e) => e.lastVerifiedAt === now).length], [7, 7]);
  }
});

test("on an evening when a weekly night is off, what is on instead has a row of its own", () => {
  const off = "2027-01-07";
  const date = (startTime: string | null, over: Partial<FoundEvent> = {}, at = now) => row("Karaoke Night", { recurrence: once(off, startTime), ...over }, at);
  const [night, early, older] = [thursdays("Karaoke Night", "21:00", [off]), date("17:00"), date("17:00", {}, later(-7))];
  const both = [[night.id, "21:00"], [early.id, "17:00"]].sort();
  // Also when the night was known, and the day off is new. And its time stays the one of every week.
  const [usual, untimed] = [row("Karaoke Night", {}, later(-7)), row("Karaoke Night", { recurrence: weekly(4, null) })];
  for (const kept of [after([night, early], []), after([early], [night]), after([night], [older]), after([night], [night, older]), after([night, early], [usual]),
    after([untimed], [older, night]), after([thursdays("Karaoke Night", null, [off])], [usual, older])]) {
    assert.deepEqual(withoutKnownDates(kept).map((e) => [e.id, e.recurrence.startTime]).sort(), both);
  }
  assert.deepEqual(after([thursdays("Karaoke Night", null, [off])], [early]).map((e) => e.recurrence.startTime).sort(), ["17:00", null]);
  // At the night's own time, or without one, a date that was found earlier is only out of date. Not when its page is surer.
  const rows = (stored: LocalEvent) => after([night], [stored]).length;
  assert.deepEqual([date("21:00", {}, later(-7)), date(null, {}, later(-7)), date("21:00", { confidence: 0.95 }, later(-7))].map(rows), [1, 1, 2]);
  assert.equal(after([thursdays("Karaoke Night", null, [off])], [date("21:00", {}, later(-7))]).length, 1, "also when nobody knows the night's time");
  assert.equal(rows(date("21:00", { title: "Speed Dating", category: "other" }, later(-7))), 2, "and never something else");
  // Another bar's day off says nothing about this one, and one early evening nothing about the others.
  const elsewhere = thursdays("Karaoke Night", "21:00", [off], [], { placeId: "ChIJother0000" } as Partial<FoundEvent>);
  assert.deepEqual(after([untimed], [elsewhere, date("21:00", {}, later(-7))]).map((e) => e.firstSeenAt.toMillis()), [now, later(-7)].map((at) => at.toMillis()));
  assert.deepEqual(names(after([untimed, early], [usual])), [["Karaoke Night", "karaoke", "21:00"]]);
  // Once the day off is known, a page that says nothing about it changes nothing.
  const again = after([untimed], [thursdays("Karaoke Night", null, [off], [], {}, later(-9)), older]);
  assert.deepEqual(again.map((e) => [e.id, e.recurrence.startTime]).sort(), [[night.id, null], [early.id, "17:00"]].sort());
  assert.equal(isHidden(toHidden(night, now), early), true, "what an editor hid stays hidden");
});

test("on New Year's Eve a one-off stays next to the weekly night, until a page calls it off", () => {
  const party = row("Karaoke Night", { recurrence: once("2026-12-31") }, later(-7));
  const rows = (night: LocalEvent) => [after([night], [party]), after([night, party], []), after([party], [night])].map((kept) => withoutKnownDates(kept).length);
  assert.deepEqual(rows(row("Karaoke Night")), [2, 2, 2]);
  assert.deepEqual(rows(thursdays("Karaoke Night", "21:00", ["2026-12-31"])), [1, 1, 1]);
  assert.deepEqual(rows(thursdays("Karaoke Night", "21:00", [], ["2026-12-31"])), [1, 1, 1], "or has it as one of its dates");
  // That has to be news. The party was found after the page that said so, and today's says nothing.
  const known = thursdays("Karaoke Night", "21:00", ["2026-12-31"], [], {}, later(-14));
  assert.equal(after([row("Karaoke Night")], after([party], [known])).length, 2);
  // An exhibition is open then, unless its page says otherwise.
  const show = (notOn: string[]) => row("Tiles of Lisbon", { category: "art", recurrence: withDates(run("2026-12-24", "2027-02-01"), notOn, []) });
  const day = (startTime: string | null, at = now) => row("Tiles of Lisbon", { category: "art", recurrence: once("2026-12-31", startTime) }, at);
  assert.deepEqual([show([]), show(["2026-12-31"])].map((e) => after([e], [day(null, later(-7))]).length), [1, 1]);
  assert.equal(after([show(["2026-12-31"]), day("19:00")], []).length, 2, "but there is a party");
  assert.equal(after([show(["2026-12-31"])], [day("19:00", later(-7))]).length, 2, "also one that an earlier search found");
  assert.equal(after([show(["2026-12-31"])], [{ ...day("10:00", later(-7)), confidence: 0.75 }]).length, 1, "but the museum knows better than a listing");
});

test("an extra show before a run begins, or on a day when it's closed, has a row of its own", () => {
  const nutcracker = (recurrence: Recurrence, at = now) => row("The Nutcracker", { category: "theater", recurrence }, at);
  const usual = nutcracker({ ...run("2026-12-26", "2027-01-03", "21:30"), weekdays: [0, 4, 5, 6] } as Recurrence);
  for (const [day, rows] of [["2026-12-25", 2], ["2026-12-29", 2], ["2027-01-02", 1]] as const) {
    const extra = nutcracker(once(day, "14:00"), later(-3));
    assert.deepEqual([after([usual], [extra]), after([extra], [usual]), after([usual, extra], [])].map((kept) => kept.length), [rows, rows, rows], day);
  }
});

test("a bar's Christmas quiz is instead of that evening's, not after it", () => {
  const quiz = row("Pub Quiz", { category: "trivia", recurrence: weekly(6) }); // Saturdays at 21:00
  const special = (time: string | null, over: Partial<FoundEvent & { placeId: string }> = {}, notOn?: string[]) =>
    row("2026 Recap", { category: "trivia", recurrence: { ...once("2026-12-26", time), ...(notOn && { notOn }) }, ...over });
  const isOff = (other: LocalEvent) => !isOn(withoutKnownDates([quiz, other])[0].recurrence, "2026-12-26");
  assert.deepEqual([special("20:00"), special(null)].map(isOff), [true, true]);
  // Another bar's, another kind of night, one in the afternoon, and one that is called off.
  assert.deepEqual([special("20:00", { placeId: "ChIJother0000" }), special("20:00", { category: "comedy" }), special("15:00"), special("20:00", {}, ["2026-12-26"])].map(isOff),
    [false, false, false, false]);
  assert.deepEqual([special("22:00", { title: "Late Christmas Quiz" }), special("18:30", { title: "Kids Christmas Quiz" })].map(isOff), [true, false]);
  assert.equal("notOn" in quiz.recurrence, false, "what is stored stays as it is");
});

test("a special quiz starts when the quiz always does, unless its page says when", () => {
  const quiz = (listed: string[] = [], notOn: string[] = []) =>
    row("Pub Quiz", { category: "trivia", recurrence: withDates({ kind: "weekly", weekday: 6, startTime: "19:00", endTime: "21:00" }, notOn, listed) });
  const special = (startTime: string | null, confidence = 0.75) => row("2026 Recap", { category: "trivia", recurrence: once("2026-12-26", startTime), confidence });
  const shown = (...events: LocalEvent[]) => withoutKnownDates(events).filter((e) => isOn(e.recurrence, "2026-12-26"))
    .map(({ title, recurrence: r }) => [title, r.startTime, r.endTime]);
  assert.deepEqual(shown(quiz(), special(null)), [["2026 Recap", "19:00", "21:00"]]);
  assert.deepEqual(shown(quiz(), special("20:30")), [["2026 Recap", "20:30", null]]);
  // When the bar's own page has a quiz that day, it knows better than a listing.
  assert.deepEqual(shown(quiz(["2026-12-26"]), special("20:30")), [["2026 Recap", "19:00", "21:00"]]);
  assert.deepEqual(shown(quiz(["2026-12-26"]), special("20:30", 0.9)), [["2026 Recap", "20:30", null]]);
  // Not when that date is from the listing too.
  assert.deepEqual(shown(...after([quiz(), { ...quiz(["2026-12-26"]), confidence: 0.75 }, special("20:30")], [])), [["2026 Recap", "20:30", null]]);
  const untimed = row("Pub Quiz", { category: "trivia", recurrence: withDates(weekly(6, null), [], ["2026-12-26"]) });
  assert.deepEqual(shown(untimed, special("20:30")), [["2026 Recap", "20:30", null]]);
  assert.deepEqual(shown(quiz([], ["2026-12-26"]), special(null)), [["2026 Recap", null, null]], "without a quiz that day nobody knows");
  // Something that runs for days has opening hours, or none.
  const week = row("Quiz Week", { category: "trivia", recurrence: run("2026-12-26", "2026-12-30") });
  assert.deepEqual(shown(quiz(), week), [["Pub Quiz", "19:00", "21:00"], ["Quiz Week", null, null]]);
});

test("the band that plays when the live jazz starts is that evening's jazz", () => {
  const music = (title: string, recurrence: Recurrence, over: Partial<FoundEvent & { placeId: string }> = {}) => row(title, { category: "live_music", recurrence, ...over });
  const isOn26 = (jazz: LocalEvent, band: LocalEvent) => isOn(withoutKnownDates([jazz, band])[0].recurrence, "2026-12-26");
  const [jazz, quartet] = [music("Live jazz", weekly(6)), music("Frahm Quartet", once("2026-12-26"))];
  assert.equal(isOn26(jazz, quartet), false);
  // A late show, one without a time, another bar's, a comedian next door, and the same for a weekly night without a time.
  assert.deepEqual([
    [jazz, music("Late show", once("2026-12-26", "23:00"))], [jazz, music("Trio", once("2026-12-26", null))],
    [jazz, music("Trio", once("2026-12-26"), { placeId: "ChIJother0000" })], [jazz, music("Stand-up", once("2026-12-26"), { category: "comedy" })],
    [music("Live jazz", weekly(6, null)), quartet], [music("Live jazz", weekly(6, null)), music("Trio", once("2026-12-26", null))],
  ].map(([night, other]) => isOn26(night, other)), [true, true, true, true, true, true]);
  // On other evenings the names have to look alike.
  const [mic, special] = [music("Open Mic", weekly(6), { category: "open_mic" }), (title: string) => music(title, once("2026-12-26"), { category: "open_mic" })];
  assert.deepEqual([special("Open Mic with Rick Lee"), special("Poetry Slam")].map((other) => isOn26(mic, other)), [false, true]);
});

test("a concert that is called off takes the place of the one people see", () => {
  const concert = (notOn?: string[]) => row("Spoon", { category: "live_music", recurrence: { ...once("2026-12-31"), ...(notOn && { notOn }) } });
  assert.deepEqual(after([concert(["2026-12-31"])], [concert()]).map((e) => [e.id, isOn(e.recurrence, "2026-12-31")]), [[concert().id, false]]);
  // Not when only a listing says so, and the venue has it.
  const listing = { ...concert(["2026-12-31"]), confidence: 0.75 };
  for (const kept of [after([concert()], [listing]), after([listing], [concert()]), after([listing, concert()], [])]) {
    assert.deepEqual(kept.map((e) => isOn(e.recurrence, "2026-12-31")), [true]);
  }
});

test("a band without a letter in its name is an event like any other", () => {
  const band = (category: FoundEvent["category"], title = "!!!", at = now) => row(title, { category, recurrence: once("2026-12-31") }, at);
  const all = after([band("live_music"), band("dj", "???"), row("Trivia", { category: "trivia" })], []);
  assert.deepEqual(names(all), [["Trivia", "trivia", "21:00"], ["!!!", "live_music", "21:00"], ["???", "dj", "21:00"]]);
  assert.deepEqual(names(after([band("dj")], [band("live_music", "!!!", later(-3))])), [["!!!", "dj", "21:00"]]);
});

test("a concert is one row when its name differs a little and only one source has the time", () => {
  const on = (title: string, startTime: string | null, date = "2026-12-30", category: FoundEvent["category"] = "live_music") =>
    row(title, { category, recurrence: once(date, startTime) });
  const kept = (a: LocalEvent, b: LocalEvent) => names(after([a], [b]));
  // Two searches of Lisbon on one day.
  assert.deepEqual(kept(on("British pub quiz", null, undefined, "trivia"), on("Pub Quiz", "19:00", undefined, "trivia")), [["British pub quiz", "trivia", "19:00"]]);
  assert.deepEqual(kept(on("Capitão Fausto live", "21:30"), on("Capitão Fausto", null)), [["Capitão Fausto live", "live_music", "21:30"]]);
  assert.equal(mergeNights([on("Capitão Fausto live", "21:30")], [on("Capitão Fausto", null)]).save[0].id, on("Capitão Fausto", null).id, "Walk mode has mentioned it");
  assert.equal(isHidden(toHidden(on("Capitão Fausto", null), now), on("Capitão Fausto live", "21:30")), true);
  // Both times are known, or it's another day or another band.
  const fausto = on("Capitão Fausto", "21:30");
  for (const other of [on("Capitão Fausto for Kids", "16:00"), on("Capitão Fausto live", null, "2026-12-31"), on("Jazz with Capitão Roby", null)]) {
    assert.equal(kept(fausto, other).length, 2, other.title);
  }
});

test("two things at one place on one evening stay two, in one answer or in two", () => {
  const on = (title: string, startTime: string | null) => row(title, { category: "live_music", recurrence: once("2026-12-31", startTime) });
  // A party and its dinner, a concert and the one for children, and two bands when nobody knows their times.
  const pairs = [[on("New Year's Eve", "22:00"), on("New Year's Eve Dinner", null)], [on("Capitão Fausto", null), on("Capitão Fausto for Kids", null)],
    [on("Jazz Trio", null), on("Blues Band", null)]];
  for (const [a, b] of pairs) {
    for (const stored of [after([a, b], []), after([b], [a]), after([a], [b])]) assert.deepEqual(names(stored).sort(), names([a, b]).sort());
  }
  // One search lists a party once. So names that only look alike are two parties, and in two searches they are one.
  const [gala, fireworks] = [on("New Year's Gala", null), on("New Year's Gala with Fireworks", "20:00")];
  assert.deepEqual(names(after([gala, fireworks], [])).sort(), names([gala, fireworks]).sort());
  assert.deepEqual(after([fireworks], [gala]).map((e) => [e.id, e.title]), [[gala.id, fireworks.title]]);
  assert.deepEqual(after([gala], [fireworks, gala]).map((e) => [e.id, e.title]), [[gala.id, gala.title]], "its own id first");
});

test("an early and a late show are two events, and doors an hour before the show are not", () => {
  const show = (startTime: string, at = now) => row("Comedy Hour", { category: "comedy", recurrence: once("2026-12-31", startTime) }, at);
  const stored = after([show("20:00", later(-7)), show("22:00", later(-7))], []);
  assert.deepEqual(stored.map((e) => e.recurrence.startTime), ["20:00", "22:00"]);
  const again = mergeNights([show("22:00"), show("20:00")], stored);
  assert.deepEqual([again.save.map((e) => [e.id, e.recurrence.startTime]), again.drop], [stored.map((e) => [e.id, e.recurrence.startTime]).reverse(), []]);
  assert.equal(mergeNights([show("19:00"), show("20:00")], []).save.length, 1);
  // When one of them was known, the other doesn't take its place.
  for (const known of ["20:00", "22:00"]) {
    for (const found of [["20:00", "22:00"], ["22:00", "20:00"]]) {
      const all = after(found.map((time) => show(time)), [show(known, later(-7))]);
      assert.deepEqual(all.map((e) => e.recurrence.startTime).sort(), ["20:00", "22:00"], `${known} was known, then ${found}`);
    }
  }
});

test("a weekly night stands for its dates, whichever is found first", () => {
  const night = row("Karaoke Night");
  const date = row("Karaoke Night", { recurrence: once("2027-01-07"), confidence: 1 });
  const listed = thursdays("Karaoke Night", "21:00", [], ["2027-01-07"]);
  assert.deepEqual(mergeNights([date, night], []).save, [listed]);
  assert.deepEqual(mergeNights([night], [date]), { save: [listed], drop: [date] });
  assert.deepEqual(mergeNights([date], [night]), { save: [], drop: [] });
  // Not when it runs out before that date. Then both are stored, and people see the date once the night is gone.
  const old = row("Karaoke Night", {}, later(-25));
  assert.deepEqual(mergeNights([date], [old]), { save: [date], drop: [] });
  // The app gets the night for 26 days, and the date four weeks from now is after that.
  const kept = (day: string) => mergeNights([row("Karaoke Night", { recurrence: once(day) })], [night]).save.length;
  assert.deepEqual([kept("2027-01-14"), kept("2027-01-21")], [0, 1]);
  const [friday, trivia] = [row("Karaoke Night", { recurrence: once("2027-01-01") }), row("Trivia", { category: "trivia", recurrence: once("2026-12-31") })];
  assert.deepEqual(withoutKnownDates([date, old, friday, trivia]), [old, friday, trivia]);
  assert.deepEqual(withoutKnownDates([date, friday]), [date, friday]);
});

test("what runs for weeks is one row until it's over, also when it's extended", () => {
  const tiles = (r: Recurrence, at = now) => row("Tiles of Lisbon", { category: "art", recurrence: r }, at);
  const first = tiles(run("2026-11-05", "2026-12-28", "18:00"), later(-7));
  const extended = tiles(run("2026-12-24", "2027-03-01"));
  assert.equal(first.expiresAt.toDate().toISOString(), "2026-12-30T00:00:00.000Z");
  assert.deepEqual([first.id, extended.expiresAt.toMillis()], [extended.id, later(28).toMillis()]);
  const { save, drop } = mergeNights([extended], [first]);
  assert.deepEqual([save.map((e) => e.recurrence), drop], [[{ ...extended.recurrence, startTime: "10:00", endTime: "18:00" }], []]);
  // Two exhibitions at one museum are two events.
  assert.notEqual(first.id, row("Boats of Lisbon", { category: "art", recurrence: first.recurrence }).id);
});

test("something that runs for weeks stands for its days, and their times aren't its own", () => {
  const show = row("Tiles of Lisbon", { category: "art", recurrence: run("2026-12-24", "2027-02-01") });
  const party = row("Tiles of Lisbon", { recurrence: once("2026-12-25", "19:00"), confidence: 1 });
  const lateNight = row("Tiles of Lisbon", { recurrence: weekly(4, "19:00") });
  assert.deepEqual(mergeNights([party, lateNight, show], []).save, [show]);
  assert.deepEqual(mergeNights([show], [party, lateNight]), { save: [show], drop: [party, lateNight] });
  assert.deepEqual(mergeNights([party, lateNight], [show]), { save: [], drop: [] });
  assert.deepEqual([party, lateNight].map((e) => isHidden(toHidden(show, now), e)), [true, true]);
  assert.deepEqual([party, lateNight].map((e) => isHidden(toHidden(e, now), show)), [false, false]);
});

test("a few days of a market don't replace its every Saturday", () => {
  const saturdays = row("LxMarket", { category: "market", recurrence: weekly(6, "10:00") });
  const christmas = row("LxMarket", { category: "market", recurrence: run("2026-12-24", "2026-12-27") });
  const saturday = row("LxMarket", { category: "market", recurrence: once("2027-01-09", "10:00") });
  assert.deepEqual(mergeNights([christmas], [saturdays, saturday]), { save: [christmas], drop: [] });
  assert.deepEqual(mergeNights([saturdays, christmas], []).save.length, 2);
  assert.deepEqual(mergeNights([saturdays], [christmas]), { save: [saturdays], drop: [] });
});

test("what runs until the same day at one place is one thing, however its name is put", () => {
  const until = (title: string, lastDate = "2027-01-03", category: FoundEvent["category"] = "market", at = now) =>
    row(title, { category, recurrence: { ...run("2026-12-24", lastDate), weekdays: [0, 6] } as Recurrence }, at);
  // Two searches of Lisbon on one day.
  const stored = until("Mercado de Natal – Wonderland Lisboa", undefined, undefined, later(-14));
  const again = row("Wonderland Lisboa'26 Christmas market", { category: "festival", recurrence: run("2026-12-24", "2027-01-03", "22:00") });
  const { save, drop } = mergeNights([again], [stored]);
  assert.deepEqual([save.map((e) => [e.id, e.title, e.category]), drop], [[[stored.id, "Wonderland Lisboa'26 Christmas market", "festival"]], []]);
  assert.deepEqual(save[0].recurrence, { ...again.recurrence, weekdays: [0, 6] }, "with the days that were known, and the hours that are new");
  assert.equal(mergeNights([stored], save).save[0].recurrence.endTime, "22:00", "which stay known");
  assert.equal(isHidden(toHidden(stored, now), again), true);

  const both = (a: LocalEvent, b: LocalEvent) => mergeNights([a, b], []).save.length;
  assert.equal(both(until("Haas Brothers: Uncanny Valley"), until("Uncanny Valley")), 1);
  assert.equal(both(until("Tiles of Lisbon"), until("Boats of Lisbon")), 2);
  assert.equal(both(until("Christmas Exhibition"), until("Christmas Market")), 2);
  for (const market of ["Mercado de Natal", "Feira de Natal", "Marché de Noël", "Weihnachtsmarkt"]) {
    const as = (title: string) => both(until(market), until(title));
    assert.deepEqual([as("Christmas Market"), as("Wonderland Lisboa Christmas Market"), as("Exposição de Natal")], [1, 1, 2], market);
  }
  assert.equal(both(until("Uncanny Valley"), until("Uncanny Valley: The Film", "2027-01-17")), 2);
  const open = (title: string, lastDate: string) => row(title, { category: "art", recurrence: run("2026-12-24", lastDate, "18:00") });
  assert.equal(both(open("Uncanny Valley", "2027-01-03"), open("Uncanny Valley: The Film", "2027-01-17")), 2, "though the museum opens them at the same time");
});

test("of two exhibitions that one stored row could be, only one gets its id", () => {
  const show = (title: string, at = now) => row(title, { category: "art", recurrence: run("2026-12-24", "2027-01-31") }, at);
  const { save, drop } = mergeNights([show("Monet"), show("Picasso")], [show("Monet and Picasso", later(-9))]);
  assert.deepEqual([new Set(save.map((e) => e.id)).size, drop], [2, []]);
});

test("of two reports in one answer the surer one is kept", () => {
  const listing = row("Karaoke", { category: "other", confidence: 0.75, sourceName: "listing.example" });
  assert.deepEqual(mergeNights([listing, row("Karaoke Night")], []).save.map((e) => e.sourceName), ["door.example"]);
});

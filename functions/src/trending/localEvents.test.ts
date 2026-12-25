// One row per night, whatever the searches call it, and nothing an editor hid comes back.

import { test } from "node:test";
import assert from "node:assert/strict";
import { Timestamp } from "firebase-admin/firestore";
import type { FoundEvent } from "./findEvents";
import { isHidden, mergeNights, toHidden, toLocalEvent, withoutKnownDates } from "./localEvents";
import { isOn, type Recurrence } from "./recurrence";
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
});

test("a start time that was known stays known, and one that is found out later is added", () => {
  const party = (startTime: string | null, at = now) => row("New Year's Eve Party", { category: "other", recurrence: once("2026-12-31", startTime) }, at);
  for (const [first, second] of [["20:00", null], [null, "20:00"]]) {
    assert.deepEqual(names(after([party(second)], [party(first, later(-3))])), [["New Year's Eve Party", "other", "20:00"]]);
  }
  const night = (title: string, startTime: string | null = null) => row(title, { recurrence: weekly(4, startTime) });
  assert.deepEqual(names(after([night("Karaoke")], [night("Karaoke Night", "21:00")])), [["Karaoke", "karaoke", "21:00"]]);
  // Two weekly nights share a row, but not a time.
  assert.deepEqual(names(after([night("Dinner with Fado"), { ...night("Fado at Midnight", "23:30"), confidence: 0.75 }], [])), [["Dinner with Fado", "karaoke", null]]);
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

test("a day off that was known stays known, and one that is found later is added", () => {
  const night = (notOn?: string[], title = "Karaoke", at = now) => row(title, { recurrence: { ...weekly(4), ...(notOn && { notOn }) } }, at);
  const off = (found: LocalEvent, stored: LocalEvent) => after([found], [stored])[0].recurrence.notOn;
  assert.deepEqual(off(night(), night(["2026-12-24"], "Karaoke Night", later(-7))), ["2026-12-24"]);
  assert.deepEqual(off(night(["2026-12-31", "2026-12-24"]), night(["2026-12-24"], undefined, later(-7))), ["2026-12-24", "2026-12-31"]);
  assert.equal("notOn" in after([night()], [night()])[0].recurrence, false, "Firestore takes no undefined");
  // Not when it was another night's, which shares the row.
  const [jam, trio] = [night(["2026-12-31"], "Blues Jam"), { ...night(undefined, "Late Trio"), confidence: 0.95 }];
  for (const kept of [after([jam, trio], []), after([trio], [jam])]) assert.deepEqual(kept.map((e) => [e.title, e.recurrence.notOn]), [["Late Trio", undefined]]);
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
});

test("on an evening when a weekly night is off, what is on instead has a row of its own", () => {
  const night = row("Karaoke Night", { recurrence: { ...weekly(4), notOn: ["2026-12-31"] } });
  const early = row("Karaoke Night", { recurrence: once("2026-12-31", "17:00") });
  for (const kept of [after([night, early], []), after([early], [night]), after([night], [early])]) {
    assert.deepEqual(withoutKnownDates(kept).map((e) => e.id).sort(), [night.id, early.id].sort());
  }
  const show = row("Tiles of Lisbon", { category: "art", recurrence: { ...run("2026-12-24", "2027-02-01"), notOn: ["2026-12-31"] } });
  const party = row("Tiles of Lisbon", { recurrence: once("2026-12-31", "19:00") });
  assert.equal(after([show, party], []).length, 2);
  assert.equal(isHidden(toHidden(night, now), early), true, "what an editor hid stays hidden");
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
  assert.equal("notOn" in quiz.recurrence, false, "what is stored stays as it is");
});

test("a concert that is called off takes the place of the one people see", () => {
  const concert = (notOn?: string[]) => row("Spoon", { category: "live_music", recurrence: { ...once("2026-12-31"), ...(notOn && { notOn }) } });
  assert.deepEqual(after([concert(["2026-12-31"])], [concert()]).map((e) => [e.id, isOn(e.recurrence, "2026-12-31")]), [[concert().id, false]]);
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
  const date = row("Karaoke Night", { recurrence: once("2026-12-31"), confidence: 1 });
  assert.deepEqual(mergeNights([date, night], []).save, [night]);
  assert.deepEqual(mergeNights([night], [date]), { save: [night], drop: [date] });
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

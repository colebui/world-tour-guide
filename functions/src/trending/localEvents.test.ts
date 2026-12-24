// One row per night, whatever the searches call it, and nothing an editor hid comes back.

import { test } from "node:test";
import assert from "node:assert/strict";
import { Timestamp } from "firebase-admin/firestore";
import type { FoundEvent } from "./findEvents";
import { isHidden, mergeNights, toHidden, toLocalEvent } from "./localEvents";
import type { Recurrence } from "./recurrence";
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

const names = (rows: LocalEvent[]) => rows.map((e) => [e.title, e.category, e.recurrence.startTime]);

test("a night that a later search files under another kind or name replaces the row it had", () => {
  const stored = [row("Salsa Night", { category: "dancing" }, later(-9)), row("Trivia", { category: "trivia" }, later(-9))];
  const { save, drop } = mergeNights([row("Salsa Nights", { category: "dj" })], stored);
  assert.deepEqual([names(save), names(drop)], [[["Salsa Nights", "dj", "21:00"]], [["Salsa Night", "dancing", "21:00"]]]);
  assert.equal(save[0].firstSeenAt.toMillis(), later(-9).toMillis());
});

test("a start time that was known stays known, and one that is found out later is added", () => {
  const party = (startTime: string | null, at = now) => row("New Year's Eve Party", { category: "other", recurrence: once("2026-12-31", startTime) }, at);
  for (const [first, second] of [["20:00", null], [null, "20:00"]]) {
    const { save, drop } = mergeNights([party(second)], [party(first, later(-3))]);
    assert.deepEqual([names(save), drop.length], [[["New Year's Eve Party", "other", "20:00"]], 1]);
  }
  assert.deepEqual(names(mergeNights([row("Karaoke", { recurrence: weekly(4, null) })], [row("Karaoke Night", {}, later(-3))]).save), [["Karaoke", "karaoke", "21:00"]]);
  // Doors at 19:00 and the show at 20:00 are one party, as the last search has it.
  const { save, drop } = mergeNights([party("19:00")], [party("20:00", later(-3))]);
  assert.deepEqual([names(save), drop.length], [[["New Year's Eve Party", "other", "19:00"]], 1]);
});

test("a weekly night stands for its dates, whichever is found first", () => {
  const night = row("Karaoke Night");
  const date = row("Karaoke Night", { recurrence: once("2026-12-31"), confidence: 1 });
  assert.deepEqual(mergeNights([date, night], []).save, [night]);
  assert.deepEqual(mergeNights([night], [date]), { save: [night], drop: [date] });
  assert.deepEqual(mergeNights([date], [night]), { save: [], drop: [] });
  // Not when it runs out before that date.
  assert.deepEqual(mergeNights([date], [row("Karaoke Night", {}, later(-25))]), { save: [date], drop: [] });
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

test("of two reports in one answer the surer one is kept", () => {
  const listing = row("Karaoke", { category: "other", confidence: 0.75, sourceName: "listing.example" });
  assert.deepEqual(mergeNights([listing, row("Karaoke Night")], []).save.map((e) => e.sourceName), ["door.example"]);
});

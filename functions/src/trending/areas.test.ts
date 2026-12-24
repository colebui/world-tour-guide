import { test } from "node:test";
import assert from "node:assert/strict";
import { Timestamp } from "firebase-admin/firestore";
import { areaFor, dueParts, isLooking } from "./areas";
import { cellCenter } from "./cells";
import { isHidden, toHidden, toLocalEvent } from "./localEvents";
import { areaText, whereIs } from "./where";

const now = Date.parse("2026-12-24T18:00:00Z");
const at = (hours: number) => Timestamp.fromMillis(now + hours * 3_600_000);

test("a new area needs everything, a known one only what has run out", () => {
  assert.deepEqual(dueParts({}, now), ["sights", "articles", "events"]);
  assert.deepEqual(dueParts({ due: { sights: at(-1), articles: at(5) } }, now), ["sights", "events"]);
  assert.deepEqual(dueParts({ due: { sights: at(1), articles: at(5), events: at(90) } }, now), []);
  assert.deepEqual([{ cell: "c" }, { cell: "c", lookingUntil: at(-1) }, { cell: "c", lookingUntil: at(1) }].map((a) => isLooking(a, now)),
    [false, false, true]);
});

test("a step over the edge of a cell stays in the same area, a trip across town doesn't", () => {
  const known = { cell: "302_-978", lookingUntil: at(1) }; // lat 30.2 to 30.3, middle at 30.25
  const point = (lat: number) => ({ ...cellCenter(known.cell), lat });
  assert.equal(areaFor(point(30.31), [known]), known);
  assert.deepEqual(areaFor(point(30.35), [known]), { cell: "303_-978" });
  assert.deepEqual(areaFor(point(30.25), []), { cell: "302_-978" });
  assert.equal(areaFor(point(30.302), [known, { cell: "303_-978" }]).cell, "303_-978", "the nearest middle wins");
});

test("Claude is told where the area is and which day it is there", () => {
  const w = whereIs("407_-740", { city: "New York City", areas: ["SoHo, Manhattan (Neighborhood in New York City)"] }, new Date("2026-12-25T03:00:00Z"));
  assert.equal(w.timeZone, "America/New_York");
  assert.equal(areaText(w), "AREA: within 8 km of 40.75, -73.95, which includes [\"SoHo, Manhattan (Neighborhood in New York City)\"]\n" +
    "TODAY: Thursday 2026-12-24, time zone America/New_York");
});

test("one row per kind of night and weekday, and a one-off goes the day after it happened", () => {
  const spot = { placeId: "ChIJdoor00000", lat: 30.25, lng: -97.75, cell: "302_-978", locatedAt: at(0) };
  const found = {
    venue: "The Blue Door", address: "", title: "Karaoke Night", category: "karaoke" as const, sourceUrl: "https://door.example/", sourceName: "door.example",
    confidence: 0.9, recurrence: { kind: "weekly" as const, weekday: 4, startTime: "21:00", endTime: null },
  };
  const row = (over: Partial<typeof found> = {}) => toLocalEvent({ ...found, ...over }, spot, { city: "Austin, Texas", timeZone: "America/Chicago" }, at(0));
  assert.equal(row().id, row({ title: "Thirsty Thursday Karaoke", recurrence: { ...found.recurrence, startTime: "20:00" as never } }).id);
  assert.notEqual(row().id, row({ recurrence: { ...found.recurrence, weekday: 5 } }).id);
  assert.equal(row().expiresAt.toMillis(), at(24 * 28).toMillis());
  const once = toLocalEvent({ ...found, recurrence: { kind: "once", date: "2026-12-31", startTime: null, endTime: null } }, spot, { city: null, timeZone: "UTC" }, at(0));
  assert.equal(once.expiresAt.toDate().toISOString(), "2027-01-02T00:00:00.000Z");
});

test("an event an editor hid stays hidden under another name or kind, but not on another day", () => {
  const spot = { placeId: "ChIJdoor00000", lat: 30.25, lng: -97.75, cell: "302_-978", locatedAt: at(0) };
  const row = (title: string, category: "karaoke" | "other", weekday: number, placeId = spot.placeId) => toLocalEvent({
    venue: "The Blue Door", address: "", title, category, sourceUrl: "https://door.example/", sourceName: "door.example", confidence: 0.9,
    recurrence: { kind: "weekly", weekday, startTime: "21:00", endTime: null },
  }, { ...spot, placeId }, { city: null, timeZone: "UTC" }, at(0));
  const hidden = toHidden(row("Karaoke Night", "karaoke", 4), at(0));
  assert.deepEqual([
    row("Sing Along", "karaoke", 4), row("Thursday Karaoke Night", "other", 4),
    row("Trivia", "other", 4), row("Karaoke Night", "karaoke", 5), row("Karaoke Night", "other", 4, "ChIJother0000"),
  ].map((e) => isHidden(hidden, e)), [true, true, false, false, false]);
});

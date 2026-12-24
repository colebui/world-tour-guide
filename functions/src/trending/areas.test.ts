import { test } from "node:test";
import assert from "node:assert/strict";
import { Timestamp } from "firebase-admin/firestore";
import { dueParts, isLooking } from "./areas";
import { toLocalEvent } from "./localEvents";
import { areaText, whereIs } from "./where";

const now = Date.parse("2026-12-24T18:00:00Z");
const at = (hours: number) => Timestamp.fromMillis(now + hours * 3_600_000);

test("a new area needs everything, a known one only what has run out", () => {
  assert.deepEqual(dueParts(undefined, now), ["sights", "articles", "events"]);
  assert.deepEqual(dueParts({ cell: "c", due: { sights: at(-1), articles: at(5) } }, now), ["sights", "events"]);
  assert.deepEqual(dueParts({ cell: "c", due: { sights: at(1), articles: at(5), events: at(90) } }, now), []);
  assert.deepEqual([undefined, { cell: "c" }, { cell: "c", lookingUntil: at(-1) }, { cell: "c", lookingUntil: at(1) }].map((a) => isLooking(a, now)),
    [false, false, false, true]);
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
  assert.equal(row().expiresAt.toMillis(), at(24 * 30).toMillis());
  const once = toLocalEvent({ ...found, recurrence: { kind: "once", date: "2026-12-31", startTime: null, endTime: null } }, spot, { city: null, timeZone: "UTC" }, at(0));
  assert.equal(once.expiresAt.toDate().toISOString(), "2027-01-02T00:00:00.000Z");
});

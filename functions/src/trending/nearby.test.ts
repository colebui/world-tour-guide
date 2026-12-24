import { test } from "node:test";
import assert from "node:assert/strict";
import { Timestamp } from "firebase-admin/firestore";
import { HttpError } from "../auth";
import { cellOf } from "./cells";
import { buildNearby, parseNearbyRequest } from "./nearby";
import { stableId, type CellDoc, type HotPlace, type LocalEvent } from "./store";

const NY = "America/New_York";
const now = new Date("2026-12-24T23:30:00Z"); // Thursday 6:30 PM in New York
const center = { lat: 40.758, lng: -73.9855 };
const later = Timestamp.fromDate(new Date("2027-01-10T00:00:00Z"));
const seen = Timestamp.fromDate(new Date("2026-12-23T00:00:00Z"));

const hot = (over: Partial<HotPlace>): HotPlace => ({
  id: "h1", placeId: "ChIJhot0000", name: "Old Pier", city: "New York", ...center, cell: cellOf(center), category: "sightseeing",
  score: 72, level: "hot", trend: { weekPct: 90, monthPct: 20 }, reasons: ["Up a lot this week"], signals: [],
  sourceName: "Wikipedia", sourceUrl: null, computedAt: seen, firstSeenAt: seen, expiresAt: later, ...over,
});
const event = (over: Partial<LocalEvent>): LocalEvent => ({
  id: "e1", placeId: "ChIJbar00000", placeName: "The Blue Door", city: "New York", ...center, cell: cellOf(center), timeZone: NY,
  title: "Karaoke Night", category: "karaoke", recurrence: { kind: "weekly", weekday: 4, startTime: "20:00", endTime: null },
  source: "website", sourceName: "thebluedoor.example", sourceUrl: "https://thebluedoor.example/events", confidence: 0.9,
  firstSeenAt: seen, lastVerifiedAt: seen, expiresAt: later, hidden: false, ...over,
});
const cell = (h: HotPlace[], e: LocalEvent[]): CellDoc => ({ cell: cellOf(center), hot: h, events: e, builtAt: seen });
const ask = (over: object = {}) => parseNearbyRequest({ ...center, radius_m: 1500, hours_ahead: 2, ...over });

test("a request needs a real point, and its limits are capped", () => {
  assert.throws(() => parseNearbyRequest({ lat: "40", lng: -73 }), (e) => e instanceof HttpError && e.status === 400);
  assert.throws(() => parseNearbyRequest(undefined), HttpError);
  const r = parseNearbyRequest({ ...center, radius_m: 9e9, hours_ahead: -4, place_ids: ["a", 7, "", "b"] });
  assert.deepEqual([r.radiusM, r.hoursAhead, r.includeUntimed, [...r.placeIds!]], [25_000, 1, false, ["a", "b"]]);
});

test("Walk mode gets hot places and what starts in the next two hours", () => {
  const out = buildNearby(ask(), [cell(
    [hot({ id: "low", score: 45 }), hot({ id: "cold", score: 10 }), hot({}), hot({ id: "far", lat: 40.79 })],
    [event({}), event({ id: "late", recurrence: { kind: "weekly", weekday: 4, startTime: "22:00", endTime: null } })],
  )], now);
  assert.deepEqual(out.hot.map((h) => [h.id, h.level, h.reason]), [["h1", "hot", "Up a lot this week"], ["low", "warming_up", "Up a lot this week"]]);
  assert.equal(out.events.length, 1);
  assert.equal(out.events[0].starts_at, "2026-12-24T20:00:00-05:00");
  assert.equal(out.events[0].reason, "Karaoke starts at 8 PM");
  assert.equal(out.events[0].weekly, true);
});

test("an event under way says so", () => {
  const during = new Date("2026-12-25T01:30:00Z"); // 8:30 PM
  const on = (endTime: string | null) =>
    buildNearby(ask(), [cell([], [event({ recurrence: { kind: "weekly", weekday: 4, startTime: "20:00", endTime } })])], during).events[0].reason;
  assert.equal(on(null), "Karaoke on now");
  assert.equal(on("23:30"), "Karaoke on until 11:30 PM");
});

test("hidden and expired rows never go out", () => {
  const old = Timestamp.fromDate(new Date("2026-12-24T00:00:00Z"));
  const out = buildNearby(ask(), [cell([hot({ expiresAt: old })], [event({ hidden: true }), event({ expiresAt: old })])], now);
  assert.deepEqual([out.hot, out.events], [[], []]);
});

test("a place page asks by place ID and gets the whole week, times known or not", () => {
  const jazz = event({ id: "jazz", title: "Sunday jazz", category: "live_music", recurrence: { kind: "weekly", weekday: 0, startTime: null, endTime: null } });
  const other = event({ id: "other", placeId: "ChIJother000" });
  const cells = [cell([hot({}), hot({ id: "unmatched", placeId: null })], [jazz, event({}), other])];
  const r = ask({ place_ids: ["ChIJbar00000", "ChIJhot0000"], hours_ahead: 168, include_untimed: true });
  const out = buildNearby(r, cells, now);
  assert.deepEqual(out.hot.map((h) => h.id), ["h1"]);
  assert.deepEqual(out.events.map((e) => [e.id, e.date, e.starts_at === null, e.reason]), [
    ["e1", "2026-12-24", false, "Karaoke starts at 8 PM"],
    ["jazz", "2026-12-27", true, "Live music every Sunday"],
  ]);
  assert.deepEqual(buildNearby(ask({ hours_ahead: 168 }), cells, now).events.map((e) => e.id).sort(), ["e1", "other"]);
});

test("the same thing keeps its id however it's written", () => {
  assert.equal(stableId("The Blue Door", "Karaoke  Night"), stableId("the blue door ", "karaoke night"));
  assert.notEqual(stableId("a", "bc"), stableId("ab", "c"));
});

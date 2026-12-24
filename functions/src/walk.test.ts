// Tests for Walk mode's backend calls: input limits, anonymous totals, background call caps.
// Run: npm test

import { test } from "node:test";
import assert from "node:assert/strict";
import { Timestamp } from "firebase-admin/firestore";
import { parseDayCursor } from "./admin";
import { INTERESTS, PLACE_TYPES } from "./interests";
import { nextQuietCall } from "./metering";
import { KINDS, parsePlaceIds, parseReport, toAlertDay, toHighlight, toIncrements, toNearby, toSearches, wasOn } from "./walk";

const PLACE = "ChIJLU7jZClu5kcR4PcOOO6p3I0";

test("place IDs: only valid ones, no repeats, at most 40", () => {
  assert.deepEqual(parsePlaceIds({ place_ids: [PLACE, PLACE, "../users/x", 7, null] }), [PLACE]);
  assert.equal(parsePlaceIds({ place_ids: Array.from({ length: 90 }, (_, i) => `ChIJplace${1000 + i}`) }).length, 40);
  assert.deepEqual(parsePlaceIds({ place_ids: [] }), []);
  assert.throws(() => parsePlaceIds({}), /place_ids/);
  assert.throws(() => parsePlaceIds(undefined), /place_ids/);
});

test("a nearby search looks for sights apart from the rest", () => {
  const searches = toSearches({ lat: 48.858, lng: 2.294, interests: ["museums", "food", "sightseeing", "spam", "food"] });
  assert.equal(searches.length, 2);
  assert.deepEqual(searches[0].types, [...PLACE_TYPES.sightseeing.types, ...PLACE_TYPES.museums.types]);
  assert.deepEqual(searches[1], { lat: 48.858, lng: 2.294, radius: 1_000, ...PLACE_TYPES.food, ratings: true, hours: true });
  assert.equal(toSearches({ lat: 0, lng: 0, interests: ["coffee"] }).length, 1);
  assert.ok(toSearches({ lat: 0, lng: 0, interests: INTERESTS }).every((s) => s.types.length <= 50), "Google's limit");
  for (const bad of [undefined, {}, { lat: "48", lng: 2, interests: ["food"] }, { lat: 91, lng: 2, interests: ["food"] },
    { lat: NaN, lng: 2, interests: ["food"] }, { lat: 1, lng: 2 }, { lat: 1, lng: 2, interests: ["spam"] }]) {
    assert.throws(() => toSearches(bad), { status: 400 });
  }
});

test("each nearby place is listed once, with its guide's teaser when there is one", () => {
  const tower = { id: PLACE, name: "Eiffel Tower", lat: 48.8584, lng: 2.2945, types: ["monument"], typeLabel: "Monument", address: null, rating: 4.7, ratingCount: 400_000 };
  const cafe = { id: "ChIJcafe000", name: "Café", lat: 48.857, lng: 2.295, types: ["cafe"], typeLabel: null, address: null, rating: null, ratingCount: null,
    hours: { openNow: true, opensAt: null, closesAt: "2026-12-24T17:00:00Z" } };
  const places = toNearby([tower, cafe, tower], [{ place_id: PLACE, blurb: "It grows in summer.", notify_worthy: true, richness: 97 }]);
  assert.deepEqual(places, [
    { place_id: PLACE, name: "Eiffel Tower", lat: 48.8584, lng: 2.2945, types: ["monument"], type_label: "Monument", rating: 4.7,
      rating_count: 400_000, open_now: null, opens_at: null, closes_at: null, blurb: "It grows in summer.", notify_worthy: true, richness: 97 },
    { place_id: "ChIJcafe000", name: "Café", lat: 48.857, lng: 2.295, types: ["cafe"], type_label: null, rating: null,
      rating_count: null, open_now: true, opens_at: null, closes_at: "2026-12-24T17:00:00Z", blurb: null, notify_worthy: null, richness: null },
  ]);
});

test("a highlight carries the teaser and nothing else from the guide", () => {
  assert.deepEqual(
    toHighlight(PLACE, { notification_blurb: "  It was meant to be torn down. ", notify_worthy: true, richness_score: 97.4, history: "long" }),
    { place_id: PLACE, blurb: "It was meant to be torn down.", notify_worthy: true, richness: 97 }
  );
  assert.deepEqual(toHighlight(PLACE, {}), { place_id: PLACE, blurb: null, notify_worthy: null, richness: null });
  assert.equal(toHighlight(PLACE, { notification_blurb: "x".repeat(500) }).blurb!.length, 160);
});

const REPORT = {
  sessions: 1, minutes_on: 75, sent: { favorite: 2, popular: 3 }, opened: { favorite: 1 }, muted: 1,
  ended: { timer: 1 },
  settings: { distance: "medium", frequency: "balanced", quiet_hours: true, auto_off: "h4", sources: ["favorite", "popular"] },
};

test("a report is capped and unknown values are dropped", () => {
  const r = parseReport({
    sessions: 1e9, minutes_on: -5, sent: { favorite: "12", popular: NaN, spam: 9 }, opened: "x", muted: 1.6,
    ended: null, settings: { distance: "teleport", quiet_hours: "yes", sources: ["hot", "spam"] }, lat: 40.7, uid: "abc",
  });
  assert.equal(r.sessions, 50);
  assert.equal(r.minutesOn, 0);
  assert.deepEqual(r.sent, { favorite: 12, popular: 0, hot: 0, event: 0 });
  assert.deepEqual(r.opened, { favorite: 0, popular: 0, hot: 0, event: 0 });
  assert.equal(r.muted, 2);
  assert.deepEqual(r.settings, { distance: null, frequency: null, quietHours: null, autoOff: null, sources: ["hot"] });
  assert.doesNotMatch(JSON.stringify(r), /40\.7|abc/, "location and identity never get through");
  assert.equal(wasOn(parseReport(undefined)), false);
});

test("a phone counts once a day, its alerts every time", () => {
  const r = parseReport(REPORT);
  const first = toIncrements(r, true);
  assert.equal(first.usersOn, 1);
  assert.deepEqual(first.sent, { favorite: 2, popular: 3, hot: 0, event: 0 });
  assert.deepEqual(first.settings.distance, { near: 0, medium: 1, far: 0 });
  assert.deepEqual(first.settings.quietHours, { on: 1, off: 0 });
  assert.deepEqual(first.settings.sources, { favorite: 1, popular: 1, hot: 0, event: 0 });

  const second = toIncrements(r, false);
  assert.equal(second.usersOn, 0);
  assert.equal(second.minutesOn, 75);
  assert.deepEqual(second.settings.distance, { near: 0, medium: 0, far: 0 });

  const lateTap = toIncrements(parseReport({ ...REPORT, sessions: 0, minutes_on: 0 }), true);
  assert.equal(lateTap.usersOn, 0, "opening yesterday's alert isn't using it today");
  assert.equal(lateTap.opened.favorite, 1);
});

test("a stored day always has every field", () => {
  const empty = toAlertDay("2026-12-24", {});
  assert.equal(empty.usersOn, 0);
  assert.equal(empty.updatedAt, null);
  assert.deepEqual(Object.keys(empty.sent), [...KINDS]);
  assert.deepEqual(empty.settings.autoOff, { h1: 0, h2: 0, h4: 0, h8: 0, never: 0 });
  const day = toAlertDay("2026-12-24", { updatedAt: new Timestamp(1_798_100_000, 0), usersOn: 3, sent: { favorite: 4 } });
  assert.equal(day.usersOn, 3);
  assert.equal(day.sent.favorite, 4);
  assert.match(day.updatedAt!, /^2026-12-2/);
});

test("background calls: capped per day, fresh the next day", () => {
  assert.deepEqual(nextQuietCall(undefined, "2026-12-24", "walk_highlights"), { date: "2026-12-24", count: 1 });
  assert.deepEqual(nextQuietCall({ date: "2026-12-24", count: 59 }, "2026-12-24", "walk_highlights"), { date: "2026-12-24", count: 60 });
  assert.equal(nextQuietCall({ date: "2026-12-24", count: 60 }, "2026-12-24", "walk_highlights"), null);
  assert.deepEqual(nextQuietCall({ date: "2026-12-24", count: 60 }, "2026-12-25", "walk_highlights"), { date: "2026-12-25", count: 1 });
  assert.equal(nextQuietCall({ date: "2026-12-24", count: 6 }, "2026-12-24", "walk_report"), null, "one phone can't drown everyone's totals");
});

test("the alert-stats cursor is a day", () => {
  assert.equal(parseDayCursor(undefined), null);
  assert.equal(parseDayCursor("2026-12-24"), "2026-12-24");
  assert.throws(() => parseDayCursor("../users"), /cursor/);
});

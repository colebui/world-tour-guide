import { test } from "node:test";
import assert from "node:assert/strict";
import { Timestamp } from "firebase-admin/firestore";
import { closestName, pickMatch, sameName } from "./matchPlace";

test("names match when one says everything the other does", () => {
  const same: [string, string][] = [
    ["The Blue Door", "Blue Door Bar & Grill"], ["Café Central", "Cafe Central"], ["McSorley's", "McSorley's Old Ale House"],
    ["The Pub", "The Pub"], ["Museum of Modern Art", "The Museum of Modern Art"],
  ];
  const other: [string, string][] = [["The Blue Door", "The Red Door"], ["The Pub", "The Bar"], ["", "The Pub"], ["Old Pier", "New Pier"]];
  for (const [a, b] of same) assert.equal(sameName(a, b), true, `${a} / ${b}`);
  for (const [a, b] of other) assert.equal(sameName(a, b), false, `${a} / ${b}`);
});

test("an answer belongs to the place with the closest name, because neighbors share words", () => {
  const asked = ["Brooklyn Bridge", "Brooklyn Bridge Park", "Central Park Zoo"];
  const about = (name: string) => closestName(name, asked);
  assert.deepEqual(["Brooklyn Bridge", "The Brooklyn Bridge", "brooklyn bridge park", "Brooklyn Bridge Park, Pier 1", "Central Park Zoo", "High Line"].map(about),
    ["Brooklyn Bridge", "Brooklyn Bridge", "Brooklyn Bridge Park", "Brooklyn Bridge Park", "Central Park Zoo", undefined]);
});

test("the match is the first open place with that name nearby", () => {
  const now = Timestamp.now();
  const place = (id: string, name: string, over: object = {}) =>
    ({ id, displayName: { text: name }, location: { latitude: 30.25, longitude: -97.75 }, businessStatus: "OPERATIONAL", ...over });
  const wanted = { name: "The Blue Door", address: "12 Main St, Austin", near: { lat: 30.26, lng: -97.74 }, maxMeters: 5_000 };
  const pick = (...places: unknown[]) => pickMatch({ places }, wanted, now)?.placeId ?? null;
  assert.deepEqual(pickMatch({ places: [place("a", "Blue Door")] }, wanted, now),
    { placeId: "a", lat: 30.25, lng: -97.75, cell: "302_-978", locatedAt: now });
  assert.equal(pick(
    place("red", "Red Door"), place("closed", "Blue Door", { businessStatus: "CLOSED_PERMANENTLY" }),
    place("far", "Blue Door", { location: { latitude: 31, longitude: -97.75 } }), place("ok", "Blue Door Bar"),
  ), "ok");
  const burnedDown = place("closed", "Blue Door", { businessStatus: "CLOSED_TEMPORARILY" });
  assert.equal(pick(burnedDown), null);
  assert.equal(pickMatch({ places: [burnedDown] }, { ...wanted, closedToo: true }, now)?.placeId, "closed");
  assert.equal(pick(), null);
  assert.equal(pickMatch({}, wanted, now), null);
});

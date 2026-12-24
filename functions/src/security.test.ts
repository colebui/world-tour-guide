// Tests for the request checks added after the Dec 2026 security review.
// Run: npm test

import { test } from "node:test";
import assert from "node:assert/strict";
import { isValidPlaceId, toPlaceFacts } from "./placeDetails";
import { parseUid } from "./admin";
import { secretMatches } from "./revenuecat";

test("place IDs must look like Google place IDs", () => {
  assert.equal(isValidPlaceId("ChIJLU7jZClu5kcR4PcOOO6p3I0"), true);
  assert.equal(isValidPlaceId("../audio/x"), false);
  assert.equal(isValidPlaceId("abc/def/ghi/jkl"), false);
  assert.equal(isValidPlaceId("short"), false);
  assert.equal(isValidPlaceId(12345678901), false);
});

test("place facts come from Google's response, not the app", () => {
  const facts = toPlaceFacts({
    userRatingCount: 345678,
    displayName: { text: "Eiffel Tower" },
    location: { latitude: 48.8584, longitude: 2.2945 },
    types: ["tourist_attraction", "point_of_interest"],
    addressComponents: [
      { longText: "Paris", types: ["locality", "political"] },
      { longText: "Île-de-France", types: ["administrative_area_level_1", "political"] },
      { longText: "France", types: ["country", "political"] },
    ],
    websiteUri: "https://www.toureiffel.paris/",
  });
  assert.deepEqual(facts, {
    reviewCount: 345678,
    name: "Eiffel Tower",
    lat: 48.8584,
    lng: 2.2945,
    types: ["tourist_attraction", "point_of_interest"],
    locality: "Paris, Île-de-France, France",
    address: null,
    website: "https://www.toureiffel.paris/",
  });
  assert.equal(toPlaceFacts({ userRatingCount: 3 }), null);
});

test("admin API uids can't point at another document", () => {
  assert.equal(parseUid("abcDEF123_-"), "abcDEF123_-");
  assert.throws(() => parseUid("abc%2Flists%2Fx"));
  assert.throws(() => parseUid("%E0%A4%A"));
});

test("webhook secret check", () => {
  assert.equal(secretMatches("s3cret-value", "s3cret-value"), true);
  assert.equal(secretMatches("s3cret-valuX", "s3cret-value"), false);
  assert.equal(secretMatches("", "s3cret-value"), false);
  assert.equal(secretMatches("anything", ""), false);
});

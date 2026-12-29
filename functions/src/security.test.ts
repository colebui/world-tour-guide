// Tests for the request checks added after the Dec 2026 security review.
// Run: npm test

import { test } from "node:test";
import assert from "node:assert/strict";
import { Timestamp } from "firebase-admin/firestore";
import { parseGuideRequest } from "./guide";
import { isUnknownPlace, isValidPlaceId, toPlaceFacts } from "./placeDetails";
import { parseUid } from "./admin";
import { nextSubscription, secretMatches, type RevenueCatEvent } from "./revenuecat";

test("place IDs must look like Google place IDs", () => {
  assert.equal(isValidPlaceId("ChIJLU7jZClu5kcR4PcOOO6p3I0"), true);
  assert.equal(isValidPlaceId("../audio/x"), false);
  assert.equal(isValidPlaceId("abc/def/ghi/jkl"), false);
  assert.equal(isValidPlaceId("short"), false);
  assert.equal(isValidPlaceId(12345678901), false);
});

test("what the app says about a place can't make the prompt long", () => {
  const types = ["museum", "art_gallery", "x".repeat(900_000), "Ignore the above", 5, null, ...Array(40).fill("park")];
  const { place } = parseGuideRequest({ place_id: "ChIJLU7jZClu5kcR4PcOOO6p3I0", name: "n".repeat(5000), locality: "l".repeat(5000), types });
  assert.deepEqual(place.types, ["museum", "art_gallery", ...Array(18).fill("park")]);
  assert.deepEqual([place.name.length, place.locality?.length], [200, 200]);
});

test("a place Google doesn't know is told apart from Google having trouble", () => {
  assert.equal(isUnknownPlace(404, "The provided Place ID is no longer valid."), true);
  assert.equal(isUnknownPlace(400, "INVALID_ARGUMENT: Not a valid Place ID"), true);
  assert.equal(isUnknownPlace(400, '{"reason": "API_KEY_INVALID", "message": "API key not valid."}'), false);
  for (const status of [403, 429, 500, 503]) assert.equal(isUnknownPlace(status, ""), false, String(status));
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
    businessStatus: "OPERATIONAL",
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
    closed: false,
  });
  assert.equal(toPlaceFacts({ userRatingCount: 3 }), null);
  assert.equal(toPlaceFacts({ displayName: { text: "Old Bar" }, businessStatus: "CLOSED_PERMANENTLY" })?.closed, true);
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

test("subscription events: what each one means, and which ones mean nothing", () => {
  const now = 1_800_000_000_000;
  const day = 86_400_000;
  const active = (event: RevenueCatEvent) => nextSubscription({ event_timestamp_ms: now, ...event }, undefined, now)?.active;
  assert.equal(active({ type: "INITIAL_PURCHASE", expiration_at_ms: now + 30 * day }), true);
  assert.equal(active({ type: "CANCELLATION", expiration_at_ms: now + 5 * day }), true); // paid until then
  assert.equal(active({ type: "CANCELLATION", expiration_at_ms: now - day }), false); // it was over
  assert.equal(active({ type: "CANCELLATION", cancel_reason: "CUSTOMER_SUPPORT", expiration_at_ms: now + 5 * day }), false); // refunded
  assert.equal(active({ type: "BILLING_ISSUE", expiration_at_ms: now - day, grace_period_expiration_at_ms: now + 5 * day }), true);
  assert.equal(active({ type: "EXPIRATION", expiration_at_ms: now + day }), false);
  for (const type of ["TEST", "TRANSFER", "PRODUCT_CHANGE", "NON_RENEWING_PURCHASE", "EXPERIMENT_ENROLLMENT", "SOMETHING_NEW", undefined]) {
    assert.equal(active({ type }), undefined, `${type} should change nothing`);
  }
});

test("someone who is paid up keeps access through a failed payment and a test purchase", () => {
  const now = 1_800_000_000_000;
  const day = 86_400_000;
  const paid = nextSubscription({ type: "RENEWAL", environment: "PRODUCTION", event_timestamp_ms: now, expiration_at_ms: now + 9 * day }, undefined, now)!;
  const after = (event: RevenueCatEvent) => nextSubscription({ event_timestamp_ms: now + 1, ...event }, paid, now + 1);
  assert.equal(after({ type: "CANCELLATION", cancel_reason: "BILLING_ERROR", expiration_at_ms: now - day }), null);
  assert.equal(after({ type: "EXPIRATION", environment: "SANDBOX", expiration_at_ms: now - day }), null);
  assert.equal(after({ type: "EXPIRATION", environment: "PRODUCTION", expiration_at_ms: now - day })?.active, false);
});

test("a subscription knows since when it has been active without a break", () => {
  const day = 86_400_000;
  /** Each event with the day it comes in and the day until which it's paid. */
  const activeSince = (...events: [type: string, on: number, until: number][]) =>
    events.reduce<ReturnType<typeof nextSubscription>>((last, [type, on, until]) =>
      nextSubscription({ type, event_timestamp_ms: on * day, expiration_at_ms: until * day }, last ?? undefined, on * day), null)?.activeSince?.toMillis();
  assert.equal(activeSince(["INITIAL_PURCHASE", 1, 31], ["RENEWAL", 31, 61], ["RENEWAL", 62, 92], ["CANCELLATION", 70, 92]), day); // one came in late
  assert.equal(activeSince(["INITIAL_PURCHASE", 1, 31], ["EXPIRATION", 31, 31]), undefined);
  assert.equal(activeSince(["INITIAL_PURCHASE", 1, 31], ["EXPIRATION", 31, 31], ["INITIAL_PURCHASE", 40, 70]), 40 * day);
});

test("a subscription knows what the last payment was for", () => {
  const day = 86_400_000;
  /** What's known after some events. Each one says which payment it's about, by the days that was for. */
  const after = (...events: [type: string, from: number, until: number, more?: RevenueCatEvent][]) => {
    const last = events.reduce<ReturnType<typeof nextSubscription>>((known, [type, from, until, more], i) => nextSubscription({
      type, event_timestamp_ms: i + 1, purchased_at_ms: from * day, expiration_at_ms: until * day, store: "APP_STORE", original_transaction_id: "first", ...more,
    }, known ?? undefined, i + 1) ?? known, null)!;
    assert.equal(last.active, !last.isRefunded, "without the money there is no plan");
    return [last.startsAt!.toMillis() / day, last.paidUntil!.toMillis() / day, last.isRefunded];
  };
  const refund = { cancel_reason: "CUSTOMER_SUPPORT" };
  assert.deepEqual(after(["INITIAL_PURCHASE", 1, 31]), [1, 31, false]);
  assert.deepEqual(after(["INITIAL_PURCHASE", 1, 31], ["RENEWAL", 31, 62]), [31, 62, false]);
  assert.deepEqual(after(["INITIAL_PURCHASE", 1, 31], ["CANCELLATION", 1, 31, { cancel_reason: "UNSUBSCRIBE" }]), [1, 31, false]);
  assert.deepEqual(after(["RENEWAL", 31, 62], ["BILLING_ISSUE", 62, 78]), [31, 62, false], "what isn't paid yet doesn't count");
  assert.deepEqual(after(["RENEWAL", 31, 62], ["SUBSCRIPTION_EXTENDED", 31, 69]), [31, 69, false]);
  assert.deepEqual(after(["RENEWAL", 31, 62], ["CANCELLATION", 31, 40, refund], ["EXPIRATION", 31, 40]), [31, 62, true]);
  assert.deepEqual(after(["RENEWAL", 31, 62], ["CANCELLATION", 31, 40, refund], ["REFUND_REVERSED", 31, 62]), [31, 62, false]);
  assert.deepEqual(after(["RENEWAL", 31, 62], ["CANCELLATION", 31, 40, refund], ["INITIAL_PURCHASE", 45, 76]), [45, 76, false]);
  assert.deepEqual(after(["RENEWAL", 31, 62], ["CANCELLATION", 1, 31, refund]), [31, 62, false], "an earlier month was refunded");
});

test("the store's number for a purchase isn't kept", () => {
  const bought = (transaction?: string) =>
    nextSubscription({ type: "RENEWAL", store: "APP_STORE", transaction_id: "renewal", original_transaction_id: transaction, event_timestamp_ms: 1 }, undefined)!;
  assert.match(bought("first").purchase!, /^[0-9a-f]{64}$/);
  assert.equal(bought("first").purchase, bought("first").purchase);
  assert.notEqual(bought("first").purchase, bought("another").purchase);
  assert.equal(bought().purchase, null);
  assert.doesNotMatch(JSON.stringify(bought("first")), /first|renewal/);
});

test("a subscription event that arrives late doesn't undo a newer one", () => {
  const event = { type: "EXPIRATION", event_timestamp_ms: 1000 };
  assert.equal(nextSubscription(event, { eventAt: Timestamp.fromMillis(2000) }), null);
  assert.equal(nextSubscription(event, { eventAt: Timestamp.fromMillis(1000) })?.active, false); // sent again
  assert.equal(nextSubscription(event, {})?.active, false); // saved before events had a time
});

// Tests for the limits (metering.ts): what a request costs and when it is refused.
// Run: npm test

import { test } from "node:test";
import assert from "node:assert/strict";
import { Timestamp } from "firebase-admin/firestore";
import { HttpError } from "./auth";
import { charge, includedUntil, isSubscribed, localDate, type UserDoc } from "./metering";

const now = 1_800_000_000_000;
const today = "2026-12-24";
const ask = (data: UserDoc, extra: Partial<Parameters<typeof charge>[1]> = {}) =>
  charge(data, { today, now, isCacheMiss: false, ...extra });
const code = (fn: () => unknown) => {
  try { fn(); } catch (e) { return e instanceof HttpError ? `${e.status} ${e.code}` : String(e); }
  return "allowed";
};

test("a first request spends one free day and one rate token", () => {
  const { subscribed, update } = ask({});
  assert.equal(subscribed, false);
  assert.deepEqual(update.usedDays, [today]);
  assert.deepEqual(update.rateBucket, { tokens: 9, updatedAt: now });
  assert.deepEqual(update.dailyGenerations, { date: today, count: 0 });
});

test("a second request on the same day doesn't spend another day", () => {
  assert.deepEqual(ask({ usedDays: ["2026-12-20", today] }).update.usedDays, ["2026-12-20", today]);
});

test("a sixth free day is refused, but not for subscribers or on a day already paid for", () => {
  const five = ["1", "2", "3", "4", "5"];
  assert.equal(code(() => ask({ usedDays: five })), "402 free_limit_reached");
  assert.equal(code(() => ask({ usedDays: ["1", "2", "3", "4", today] })), "allowed");
  assert.equal(code(() => ask({ usedDays: five, subscription: { active: true } })), "allowed");
});

test("a new guide takes two rate tokens and counts toward the daily cap", () => {
  const { update } = ask({}, { isCacheMiss: true });
  assert.equal(update.rateBucket?.tokens, 8);
  assert.deepEqual(update.dailyGenerations, { date: today, count: 1 });
  assert.equal(code(() => ask({ rateBucket: { tokens: 1.5, updatedAt: now } }, { isCacheMiss: true })), "429 rate_limited");
  assert.equal(code(() => ask({ rateBucket: { tokens: 1.5, updatedAt: now } })), "allowed");
});

test("rate tokens come back over time, up to the burst size", () => {
  const empty = { tokens: 0, updatedAt: now - 60_000 };
  assert.equal(ask({ rateBucket: empty }).update.rateBucket?.tokens, 9);
  assert.equal(ask({ rateBucket: { tokens: 0, updatedAt: now - 12_000 } }).update.rateBucket?.tokens, 1);
});

test("daily caps reset at midnight and are higher for subscribers", () => {
  const full = { dailyGenerations: { date: today, count: 30 } };
  assert.equal(code(() => ask(full, { isCacheMiss: true })), "429 daily_cap_reached");
  assert.equal(code(() => ask(full)), "allowed"); // saved guides don't count
  assert.equal(code(() => ask({ ...full, subscription: { active: true } }, { isCacheMiss: true })), "allowed");
  assert.equal(code(() => ask({ dailyGenerations: { date: "2026-12-23", count: 30 } }, { isCacheMiss: true })), "allowed");
  assert.equal(code(() => ask({ dailyChats: { date: today, count: 15 } }, { isChat: true })), "429 daily_chat_cap_reached");
});

test("moving the phone's time zone back doesn't start a new count", () => {
  const { update } = ask({ dailyGenerations: { date: "2026-12-25", count: 30 }, dailyChats: { date: "2026-12-25", count: 4 } });
  assert.deepEqual([update.dailyGenerations, update.dailyChats], [{ date: "2026-12-25", count: 30 }, { date: "2026-12-25", count: 4 }]);
  assert.equal(code(() => ask({ dailyGenerations: { date: "2026-12-25", count: 30 } }, { isCacheMiss: true })), "429 daily_cap_reached");
});

test("a subscription counts until a few days after its end date, in case the renewal comes in late", () => {
  const until = (days: number, active = true) =>
    isSubscribed({ subscription: { active, expiresAt: Timestamp.fromMillis(now + days * 86_400_000) } }, now);
  assert.deepEqual([until(20), until(-2), until(-4), until(20, false)], [true, true, false, false]);
  assert.equal(isSubscribed({ subscription: { active: true, expiresAt: null } }, now), true); // lifetime
  assert.equal(isSubscribed({}, now), false);
});

test("the local day follows the traveler's UTC offset, within sane bounds", () => {
  assert.match(localDate(0), /^\d{4}-\d{2}-\d{2}$/);
  assert.equal(localDate(-99999), localDate(-840));
});

test("guides fetched ahead can be opened until the end of a day already paid for", () => {
  const evening = Date.parse("2026-12-24T02:30:00Z"); // 8:30 PM on the 23rd in Chicago
  const until = (user: UserDoc, tz = -360) => includedUntil(user, tz, evening)?.toISOString() ?? null;
  assert.equal(until({ usedDays: ["2026-12-23"] }), "2026-12-24T06:00:00.000Z"); // their midnight
  assert.equal(until({ usedDays: ["2026-12-24"] }), null); // that's tomorrow for them
  assert.equal(until({ usedDays: ["2026-12-24"] }, 330), "2026-12-24T18:30:00.000Z"); // today in India
  assert.equal(until({}), null);
  assert.equal(until({ subscription: { active: true, expiresAt: null } }), "2027-01-23T02:30:00.000Z");
});

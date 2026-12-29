// Tests for the plans: what they include, for which month, and that nobody can use up more than they pay.
// Run: npm test

import { test } from "node:test";
import assert from "node:assert/strict";
import { Timestamp } from "firebase-admin/firestore";
import { ALL_DAYS_USED, type UserDoc } from "./metering";
import { allowanceOf, carriedOver, PACKS, paidMonth, planOf, PLANS, START_TOKENS, SUBSCRIPTIONS, TOKEN_USD, type Subscription } from "./plans";

const DAY = 86_400_000;
const at = (time: string) => Date.parse(time);
const day = (date: Date) => date.toISOString().slice(0, 10);

/** Someone whose plan was paid from one day to another. */
const paying = (from: string, until: string, { productId = "worldguide.plus.monthly", ...more }: Partial<Subscription> = {}): UserDoc => ({
  subscription: {
    active: true, productId, purchase: "abc", startsAt: Timestamp.fromMillis(at(from)), paidUntil: Timestamp.fromMillis(at(until)),
    expiresAt: Timestamp.fromMillis(at(until)), environment: "PRODUCTION", ...more,
  },
});
/** Plan, tokens and the day they start over. */
const standsAt = (user: UserDoc, time: string) => {
  const { plan, tokens, endsAt } = allowanceOf(user, at(time));
  return [plan, tokens, day(endsAt)];
};

test("nobody can use up more than what is left of their money after Apple's 15%", () => {
  const offers = [...Object.values(PLANS), ...Object.values(PACKS)].filter((offer) => offer.usd);
  assert.equal(offers.length, 5);
  for (const { name, tokens, usd } of offers) assert.ok(tokens * TOKEN_USD <= usd * 0.85, `${name} costs up to $${tokens * TOKEN_USD} and brings in $${(usd * 0.85).toFixed(2)}`);
  for (const [product, { name, tokens }] of Object.entries(PACKS)) {
    assert.equal(product, `worldguide.tokens.${tokens}`);
    assert.equal(name, `${tokens.toLocaleString("en-US")} tokens`);
  }
  const each = Object.values(PACKS).map((pack) => pack.usd / pack.tokens);
  assert.deepEqual(each, [...each].sort((a, b) => b - a), "a bigger pack is never the worse deal");
});

test("each subscription gives its plan, and one that isn't known here counts as Plus", () => {
  const planWith = (productId: string) => planOf({ subscription: { active: true, productId } });
  for (const [product, plan] of Object.entries(SUBSCRIPTIONS)) assert.equal(planWith(product), plan);
  assert.deepEqual(["worldguide.pro.yearly", "worldguide.something.else"].map(planWith), ["pro", "plus"]);
});

test("without a plan there are 50 tokens a month, and 300 to start with", () => {
  assert.deepEqual(standsAt({}, "2026-12-29T23:59:59Z"), ["free", 50, "2027-01-01"]);
  assert.deepEqual(standsAt({}, "2027-01-01T00:00:00Z"), ["free", 50, "2027-02-01"]);
  assert.equal(allowanceOf({}, at("2026-12-29T12:00:00Z")).id, "2026-12");
  assert.equal(PLANS.free.tokens + START_TOKENS, 300);
});

test("a plan's tokens are for a paid month, so one payment never gives two months' tokens", () => {
  const plus = paying("2026-12-20T15:00:00Z", "2027-01-20T15:00:00Z");
  const [december, january] = ["2026-12-20T15:00:01Z", "2027-01-20T14:59:00Z"].map((time) => allowanceOf(plus, at(time)));
  assert.deepEqual([december.plan, december.tokens, day(december.endsAt)], ["plus", 400, "2027-01-20"]);
  assert.equal(january.id, december.id);
  const next = allowanceOf(paying("2027-01-20T15:00:00Z", "2027-02-20T15:00:00Z"), at("2027-01-20T16:00:00Z"));
  assert.notEqual(next.id, december.id);

  // While the next payment is late, someone keeps their plan, but not with new tokens.
  const late = { ...plus.subscription, expiresAt: Timestamp.fromMillis(at("2027-02-05T15:00:00Z")) };
  assert.equal(allowanceOf({ subscription: late }, at("2027-02-04T12:00:00Z")).id, december.id);
  assert.equal(allowanceOf(plus, at("2027-02-04T12:00:00Z")).plan, "free");
});

test("a plan that's paid by the year has twelve months of tokens", () => {
  const yearly = paying("2027-01-31T12:00:00Z", "2028-01-31T12:00:00Z", { productId: "worldguide.pro.yearly" });
  const months = Array.from({ length: 365 }, (_, i) => allowanceOf(yearly, at("2027-01-31T13:00:00Z") + i * DAY));
  assert.deepEqual([new Set(months.map((month) => month.id)).size, new Set(months.map((month) => month.tokens))], [12, new Set([800])]);
  assert.equal(day(months[364].endsAt), "2028-01-31");
});

test("a week to try a plan comes with a part of the tokens", () => {
  assert.deepEqual(standsAt(paying("2027-03-01T12:00:00Z", "2027-03-08T12:00:00Z"), "2027-03-02T12:00:00Z"), ["plus", 100, "2027-03-08"]);
  assert.deepEqual(standsAt(paying("2027-02-10T12:00:00Z", "2027-03-10T12:00:00Z"), "2027-02-12T12:00:00Z"), ["plus", 400, "2027-03-10"], "February is a whole month");
});

test("purchases from Apple's test environment renew every few minutes, so their tokens are for a calendar month", () => {
  const tester = paying("2026-12-29T12:00:00Z", "2026-12-29T12:05:00Z", { environment: "SANDBOX", productId: "worldguide.pro.monthly" });
  assert.deepEqual(standsAt(tester, "2026-12-29T12:01:00Z"), ["pro", 800, "2027-01-01"]);
  assert.equal(paidMonth(tester, at("2026-12-29T12:01:00Z")), null);
  // The same goes for a plan that RevenueCat gives out while the App Store can't be reached. It has no purchase yet.
  assert.deepEqual(standsAt(paying("2026-12-29T12:00:00Z", "2026-12-30T12:00:00Z", { purchase: null }), "2026-12-29T13:00:00Z"), ["plus", 400, "2027-01-01"]);
});

test("a product that isn't known here counts as Plus", () => {
  const plan = (productId?: string | null) => planOf({ subscription: { active: true, productId } });
  assert.deepEqual(["worldguide.pro.monthly", "worldguide.plus.monthly", "something.new", null, undefined].map(plan), ["pro", "plus", "plus", "plus", "plus"]);
  assert.equal(planOf({ subscription: { active: false, productId: "worldguide.pro.monthly" } }), "free");
});

test("an admin can give someone another number, also none", () => {
  const plus = paying("2026-12-20T15:00:00Z", "2027-01-20T15:00:00Z");
  for (const user of [{}, plus]) {
    assert.equal(allowanceOf({ ...user, tokenLimitUsd: 4.99 }, at("2026-12-29T12:00:00Z")).tokens, 499);
    assert.equal(allowanceOf({ ...user, tokenLimitUsd: 0 }, at("2026-12-29T12:00:00Z")).tokens, 0);
  }
});

test("whoever deletes their account and comes back gets no second tokens in the same month", () => {
  const back: UserDoc = { ...ALL_DAYS_USED, createdAt: Timestamp.fromMillis(at("2026-12-28T12:00:00Z")) };
  assert.deepEqual(standsAt(back, "2026-12-29T12:00:00Z"), ["free", 0, "2027-01-01"]);
  assert.deepEqual(standsAt(back, "2027-01-02T12:00:00Z"), ["free", 50, "2027-02-01"]);
  assert.equal(allowanceOf({ ...back, ...paying("2026-12-28T15:00:00Z", "2027-01-28T15:00:00Z") }, at("2026-12-29T12:00:00Z")).tokens, 400);
});

test("what someone used beyond the days they paid for goes along to a bigger plan", () => {
  const [plus, now] = [paying("2026-12-01T00:00:00Z", "2026-12-31T00:00:00Z"), at("2026-12-05T00:00:00Z")];
  const old = paidMonth(plus, now)!;
  const from = (time: string) => ({ startsAt: Timestamp.fromMillis(at(time)) });
  const carried = (used: number, time: string, more: Partial<Subscription> = {}) => carriedOver(used, old, { ...plus.subscription, ...more }, from(time));
  assert.equal(carried(400, "2026-12-01T00:05:00Z"), 400, "all of it, when Apple gives back almost everything");
  assert.equal(carried(400, "2026-12-16T00:00:00Z"), 200, "half of the month was paid for");
  assert.equal(carried(150, "2026-12-16T00:00:00Z"), 0);
  assert.equal(carried(410, "2026-12-31T00:00:00Z"), 0, "just the next month");
  assert.equal(carried(400, "2026-12-01T00:00:00Z"), 0, "the same payment, sent again");
  assert.equal(carried(320, "2027-02-10T00:00:00Z", { isRefunded: true }), 320, "nothing was paid for these");
});

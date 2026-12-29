// What comes with each plan, and what the App Store charges for it.
//
//   - Everyone gets 250 tokens once, for a start, and 50 a month as long as they have no plan.
//   - World Guide Plus and World Guide Pro come with more, for each month that is paid.
//   - Packs of tokens come on top. Apple doesn't let bought tokens expire (App Review Guidelines, 3.1.1).
//
// A token stands for a cent that something costs us (tokens.ts), and Apple keeps 15% of every price, or 30% without its
// Small Business Program. So what someone gets for a price has to be fewer tokens than 85% of it in cents, or a person who
// uses them all costs more than they pay. plans.test.ts checks that.
//
// A plan's tokens are for a paid month, from one payment to the next. With calendar months, one payment would
// give someone two months' tokens.
//
// The products have to have the IDs below in App Store Connect and RevenueCat (docs/DESIGN.md, section 19).

import type { Timestamp } from "firebase-admin/firestore";
import { ALL_DAYS_USED, isSubscribed, type UserDoc } from "./metering";

export const TOKEN_USD = 0.01;

/** Everyone gets these once. With the first month's that makes 300, enough for five free days. */
export const START_TOKENS = 250;

export type PlanId = "free" | "plus" | "pro";
export interface Offer { name: string; tokens: number; usd: number }

/** What a month costs in the App Store, and how many tokens come with it. */
export const PLANS: Record<PlanId, Offer> = {
  free: { name: "No plan", tokens: 50, usd: 0 },
  plus: { name: "World Guide Plus", tokens: 400, usd: 4.99 },
  pro: { name: "World Guide Pro", tokens: 800, usd: 9.99 },
};

/** What there is to subscribe to, by its product in the App Store. */
export const SUBSCRIPTIONS: Record<string, PlanId> = { "worldguide.plus.monthly": "plus", "worldguide.pro.monthly": "pro" };

/** Tokens to buy on top of a plan, by their product in the App Store. */
export const PACKS: Record<string, Offer> = {
  "worldguide.tokens.200": { name: "200 tokens", tokens: 200, usd: 2.99 },
  "worldguide.tokens.500": { name: "500 tokens", tokens: 500, usd: 6.99 },
  "worldguide.tokens.1200": { name: "1,200 tokens", tokens: 1_200, usd: 14.99 },
};

/** Someone's plan. A product that isn't known here counts as Plus, so nobody pays for nothing. */
export function planOf(user: Pick<UserDoc, "subscription">, now = Date.now()): PlanId {
  if (!isSubscribed(user, now)) return "free";
  return user.subscription?.productId?.startsWith("worldguide.pro.") ? "pro" : "plus";
}

/** The tokens for the month that someone is in. They don't add up: what's left of them ends with it. */
export interface Allowance {
  plan: PlanId;
  tokens: number;
  startsAt: Date;
  endsAt: Date;
  /**
   * Names the document that counts what was used of it (purses.ts). For a month that is paid that's the purchase, and the
   * day on which it began. So someone who pays twice on one day goes on with what they have used.
   */
  id: string;
  isPaid: boolean;
}

/** What revenuecat.ts knows about someone's plan. */
export interface Subscription {
  active: boolean;
  productId: string | null;
  store: string | null;
  environment: string | null;
  expiresAt: Timestamp | null;
  /** Since when it has been active without a break. The risk score trusts someone who has paid for a while (risk/score.ts). */
  activeSince: Timestamp | null;
  /** Which purchase it is, as a hash of the store's number for it. It stays the same when the plan is renewed, changed or restored. */
  purchase: string | null;
  /** What the last payment was for. Someone whose next one is late can have access for a while longer. */
  startsAt: Timestamp | null;
  paidUntil: Timestamp | null;
  /** The store gave that payment back. */
  isRefunded: boolean;
  lastEvent: string;
  /** When RevenueCat made the event. Events can arrive late or twice, so older ones are ignored. */
  eventAt: Timestamp;
  updatedAt: Timestamp;
}

const DAY_MS = 86_400_000;
const MONTH_MS = 30.4 * DAY_MS;
const dayOf = (ms: number) => new Date(ms).toISOString().slice(0, 10); // in UTC

/**
 * The paid month that `now` is in, or null when nobody paid for one, such as in Apple's test environment. A plan that's
 * paid by the year has twelve, all of the same length. The last one goes on until a late payment is in. For less than a
 * month, such as a week to try it, there are fewer tokens. Pure; tested.
 */
export function paidMonth(user: Pick<UserDoc, "subscription" | "tokenLimitUsd">, now: number): Allowance | null {
  const { productId, purchase, startsAt, paidUntil, environment } = user.subscription ?? {};
  if (!purchase || !startsAt || !paidUntil || environment === "SANDBOX") return null;
  const plan = planOf({ subscription: { active: true, productId } }, now);
  const [start, end] = [startsAt.toMillis(), paidUntil.toMillis()];
  const months = Math.max(1, Math.round((end - start) / MONTH_MS));
  const length = Math.max(DAY_MS, end - start) / months;
  const nth = Math.min(months - 1, Math.max(0, Math.floor((now - start) / length)));
  const from = start + nth * length;
  return {
    plan, tokens: ownLimit(user) ?? Math.round(PLANS[plan].tokens * Math.min(1, length / (28 * DAY_MS))),
    startsAt: new Date(from), endsAt: new Date(from + length), id: `${purchase}_${dayOf(from)}`, isPaid: true,
  };
}

/** An admin can give a person a number of their own. */
const ownLimit = ({ tokenLimitUsd }: Pick<UserDoc, "tokenLimitUsd">) => (tokenLimitUsd === undefined ? undefined : Math.round(tokenLimitUsd / TOKEN_USD));

/** The tokens someone has for this month. Pure; tested. */
export function allowanceOf(user: UserDoc, now = Date.now()): Allowance {
  const plan = planOf(user, now);
  const paid = plan === "free" ? null : paidMonth(user, now);
  if (paid) return paid;
  const [year, month] = dayOf(now).split("-").map(Number);
  const [startsAt, endsAt] = [new Date(Date.UTC(year, month - 1, 1)), new Date(Date.UTC(year, month, 1))]; // months count from 0 here
  // Whoever had their free days with an account that's deleted now had this month's tokens with it, too.
  const isBack = plan === "free" && hadStart(user) && (user.createdAt?.toMillis() ?? 0) >= startsAt.getTime();
  return { plan, tokens: ownLimit(user) ?? (isBack ? 0 : PLANS[plan].tokens), startsAt, endsAt, id: dayOf(now).slice(0, 7), isPaid: false };
}

/** Whether they had their free days, and the tokens for a start, with an account that is deleted now. */
export const hadStart = ({ usedDays }: Pick<UserDoc, "usedDays">) => usedDays?.[0] === ALL_DAYS_USED.usedDays![0];

/**
 * How much of what someone used goes along to a new paid month. Someone who changes to a bigger plan starts one at once, and
 * Apple gives back the money for the days that were left of the old one. So that's what they used beyond the days they
 * paid for. When the old one was refunded, that's all of it. Pure; tested.
 */
export function carriedOver(used: number, old: Allowance, { startsAt, paidUntil, isRefunded }: Partial<Subscription>, next: Partial<Subscription>): number {
  if (!startsAt || !paidUntil || !next.startsAt || startsAt.isEqual(next.startsAt)) return 0;
  const at = next.startsAt.toMillis();
  if (!isRefunded && at > paidUntil.toMillis() - DAY_MS) return 0; // it was over anyway
  const share = Math.min(1, Math.max(0, (at - old.startsAt.getTime()) / (old.endsAt.getTime() - old.startsAt.getTime())));
  return Math.max(0, Math.round(used - (isRefunded ? 0 : old.tokens * share)));
}

// Ceilings on what the hot meter and local events may use in a day, for everyone together. An area
// costs the same however many people look at it, so they only bite when many new areas open at once.
// Work that doesn't fit waits for the next day.
//
// They sit below the ceilings for the whole backend (../budget.ts), so a rush of new areas can't use
// up the money for guides, and once the whole backend is over its ceiling nothing is searched either.

import { getFirestore, Timestamp } from "firebase-admin/firestore";
import { assertWithinBudget } from "../budget";
import { daysFrom } from "./store";

export const BUDGET_COLLECTION = "now_budget";
/** USD for Claude's searches per UTC day. */
export const DAILY_LIMIT_USD = 2;
/** Google look-ups per UTC day. 31 days of these stay inside the 5,000 that are free each month. */
export const DAILY_MATCHES = 150;

export class OverBudget extends Error {
  constructor() {
    super("today's budget for searches is used up");
  }
}

interface Spent {
  usd: number;
  matches: number;
}

/** Changes today's totals. `change` gets the totals so far and may throw to leave them as they are. */
async function update<T>(day: string, change: (spent: Spent) => { spent: Spent; result: T }): Promise<T> {
  const ref = getFirestore().collection(BUDGET_COLLECTION).doc(day);
  return getFirestore().runTransaction(async (tx) => {
    const { spent, result } = change({ usd: 0, matches: 0, ...((await tx.get(ref)).data() as Spent | undefined) });
    tx.set(ref, { ...spent, usd: Math.max(0, Math.round(spent.usd * 1e4) / 1e4), expiresAt: daysFrom(Timestamp.now(), 60) });
    return result;
  });
}

const today = () => new Date().toISOString().slice(0, 10);

/**
 * Runs a paid search if its estimate still fits today's budget. The estimate is set aside first, so
 * searches running side by side can't overspend together, and corrected to the real cost afterwards.
 * A search that fails keeps its estimate counted, because it has usually spent most of the money.
 */
export async function withinBudget<T extends { costUsd: number }>(estimateUsd: number, work: () => Promise<T>): Promise<T> {
  // What Claude finds still has to be looked up on Google, so without that there's no point in asking.
  await Promise.all([assertWithinBudget("ai"), assertWithinBudget("google")]);
  const day = today();
  await update(day, (s) => {
    if (s.usd + estimateUsd > DAILY_LIMIT_USD) throw new OverBudget();
    return { spent: { ...s, usd: s.usd + estimateUsd }, result: undefined };
  });
  const result = await work();
  await update(day, (s) => ({ spent: { ...s, usd: s.usd + result.costUsd - estimateUsd }, result: undefined }));
  return result;
}

/** How many of `wanted` Google look-ups still fit today. They count as used. */
export async function takeMatches(wanted: number): Promise<number> {
  if (!wanted) return 0;
  await assertWithinBudget("google");
  return update(today(), (s) => {
    const result = Math.min(wanted, Math.max(0, DAILY_MATCHES - s.matches));
    return { spent: { ...s, matches: s.matches + result }, result };
  });
}

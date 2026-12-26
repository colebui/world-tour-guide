// Ceilings on what the hot meter and local events may use in a day, for everyone together. An area
// costs the same however many people look at it, so they bite when a second new one is opened on a day.
// Work that doesn't fit waits for the next day.
//
// They sit below the ceilings for the whole backend (../budget.ts), so a rush of new areas can't use
// up the money for guides, and once the whole backend is over its ceiling nothing is searched either.

import * as logger from "firebase-functions/logger";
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
 * Runs a paid search if it still fits today's budget. Its estimate is set aside first, so searches
 * running side by side can't overspend together, and corrected to the real cost afterwards. An error
 * says what it cost until then (`costUsd`), because an outage at Claude must not use up the day. When a
 * reply broke off halfway, nobody knows the rest, so at least the estimate counts.
 *
 * `matches` is how many finds will need a look-up on Google. Without those they would be thrown away,
 * so the search only starts when they are left. They are given back when it ends, for takeMatches().
 *
 * A search that others come before says how much money it has to leave for them.
 */
export async function withinBudget<T extends { costUsd: number }>({ usd, matches }: Spent, work: () => Promise<T>, leave = 0): Promise<T> {
  await Promise.all([assertWithinBudget("ai"), assertWithinBudget("google")]);
  const day = today();
  await update(day, (s) => {
    if (s.usd + usd + leave > DAILY_LIMIT_USD || s.matches + matches > DAILY_MATCHES) throw new OverBudget();
    return { spent: { usd: s.usd + usd, matches: s.matches + matches }, result: undefined };
  });
  let cost = usd;
  try {
    const result = await work();
    cost = result.costUsd;
    return result;
  } catch (err) {
    const { costUsd = 0, brokeOff = true } = err as { costUsd?: number; brokeOff?: boolean };
    cost = brokeOff ? Math.max(usd, costUsd) : costUsd;
    throw err;
  } finally {
    // What the search found is paid for, so it's kept even when this can't be written down.
    await update(day, (s) => ({ spent: { usd: s.usd + cost - usd, matches: Math.max(0, s.matches - matches) }, result: undefined }))
      .catch((err) => logger.error("could not correct today's search budget", { error: String(err) }));
  }
}

/**
 * How many of `wanted` Google look-ups still fit today. They count as used. When they are for a search
 * that still has to start and would cost `usd`, none are given out once it no longer fits.
 */
export async function takeMatches(wanted: number, usd = 0): Promise<number> {
  if (!wanted) return 0;
  await assertWithinBudget("google");
  return update(today(), (s) => {
    const inTime = !usd || s.usd + usd <= DAILY_LIMIT_USD;
    const result = inTime ? Math.min(wanted, Math.max(0, DAILY_MATCHES - s.matches)) : 0;
    return { spent: { ...s, matches: s.matches + result }, result };
  });
}

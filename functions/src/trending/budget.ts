// A ceiling on what the hot meter and local events may spend in a day, for everyone together. An
// area costs the same however many people look at it, so this only bites when many new areas open
// at once. A search that doesn't fit waits for the next day.

import { getFirestore, Timestamp } from "firebase-admin/firestore";
import { daysFrom } from "./store";

export const BUDGET_COLLECTION = "now_budget";
/** USD per UTC day. */
export const DAILY_LIMIT_USD = 2;

export class OverBudget extends Error {
  constructor() {
    super("today's budget for searches is used up");
  }
}

async function addSpending(day: string, usd: number, limit = Infinity): Promise<void> {
  const db = getFirestore();
  const ref = db.collection(BUDGET_COLLECTION).doc(day);
  await db.runTransaction(async (tx) => {
    const spent = Number((await tx.get(ref)).get("spentUsd") ?? 0) + usd;
    if (spent > limit) throw new OverBudget();
    tx.set(ref, { spentUsd: Math.max(0, Math.round(spent * 1e4) / 1e4), expiresAt: daysFrom(Timestamp.now(), 60) });
  });
}

/**
 * Runs a paid step if its estimate still fits today's budget. The estimate is set aside first, so
 * steps running side by side can't overspend together, and corrected to the real cost afterwards.
 * A step that fails keeps its estimate counted, because it has usually spent most of the money.
 */
export async function withinBudget<T extends { costUsd: number }>(estimateUsd: number, work: () => Promise<T>): Promise<T> {
  const day = new Date().toISOString().slice(0, 10);
  await addSpending(day, estimateUsd, DAILY_LIMIT_USD);
  const result = await work();
  await addSpending(day, result.costUsd - estimateUsd);
  return result;
}

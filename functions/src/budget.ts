// Spending ceilings for the whole backend: whatever happens, about this much a day and a month.
//
// Every paid call already has an estimated cost (usage.ts). Those estimates are added up in one
// document a month, spend/{YYYY-MM}, and checked before new paid work starts. Past a ceiling, new
// guides, trip plans and map searches wait until the next day or month (UTC). Guides that are
// already written keep opening, because reading one costs next to nothing.
//
// AI (Claude, narration) and Google each have their own ceiling, so using up one doesn't switch off
// the other. The estimates are list prices without Google's free monthly calls, so the real bill is
// lower than the total here. At 80% and at 100% an entry goes into the audit log.
//
// Speed: the check reads memory. The document is read again at most every REFRESH_MS, next to the
// request's other reads (see prepareBudget), and costs are saved in batches. The total can overshoot
// by what the running instances spend in those few seconds.
//
// To change a ceiling, set it in functions/.env and deploy (see functions/.env.example).

import * as logger from "firebase-functions/logger";
import { FieldValue, getFirestore } from "firebase-admin/firestore";
import { recordAudit } from "./audit";
import { HttpError } from "./auth";

export const SPEND_COLLECTION = "spend";
export type Purse = "ai" | "google";
export interface Spent { day: number; month: number }

const PURSES: Purse[] = ["ai", "google"];
const PERIODS = ["day", "month"] as const;
const REFRESH_MS = 15_000;
const SAVE_EVERY_MS = 10_000;
const SAVE_EVERY_USD = 0.2;

// ---- The rules, as pure functions --------------------------------------------------------------

/** A dollar amount from the environment, or `fallback` when it's missing or not a number. */
export function dollars(name: string, fallback: number): number {
  const value = parseFloat(process.env[name] ?? "");
  return Number.isFinite(value) && value >= 0 ? value : fallback;
}

export function ceiling(purse: Purse): Spent {
  return purse === "ai"
    ? { day: dollars("AI_DAILY_USD", 20), month: dollars("AI_MONTHLY_USD", 200) }
    : { day: dollars("GOOGLE_DAILY_USD", 20), month: dollars("GOOGLE_MONTHLY_USD", 200) };
}

/** How far along a ceiling is, in the steps worth telling someone about. */
export function step(spent: number, limit: number): 0 | 80 | 100 {
  if (spent >= limit) return 100;
  return spent >= limit * 0.8 ? 80 : 0;
}

// ---- This instance's view of the totals --------------------------------------------------------

type Amounts = Record<Purse, number>;
const none = (): Amounts => ({ ai: 0, google: 0 });

interface Totals { date: string; readAt: number; spent: Record<Purse, Spent> }
/** What Firestore said, plus what this instance has saved since. */
let totals: Totals | null = null;
/** The read under way, shared by everyone who needs it. */
let reading: Promise<Totals> | null = null;
/** Spent here and not saved yet. */
let unsaved = none();
let savedAt = 0;
/** Audit entries this instance has already written, so it doesn't try again on every request. */
const reported = new Set<string>();

const today = () => new Date().toISOString().slice(0, 10); // UTC
const document = (date: string) => getFirestore().collection(SPEND_COLLECTION).doc(date.slice(0, 7));

async function readTotals(date: string): Promise<Totals> {
  const doc = (await document(date).get()).data() ?? {};
  const day = doc.days?.[date.slice(8)] ?? {};
  const amount = (value: unknown) => (typeof value === "number" ? value : 0);
  totals = {
    date,
    readAt: Date.now(),
    spent: {
      ai: { day: amount(day.ai), month: amount(doc.total?.ai) },
      google: { day: amount(day.google), month: amount(doc.total?.google) },
    },
  };
  return totals;
}

/** The totals from memory, or from Firestore when those are too old. Rejects when they can't be read. */
async function freshTotals(): Promise<Totals> {
  const date = today();
  if (totals?.date === date && Date.now() - totals.readAt <= REFRESH_MS) return totals;
  reading ??= readTotals(date).finally(() => { reading = null; });
  const view = await reading;
  void report(view); // never rejects
  return view;
}

/** Reads the totals ahead of time if they're too old. Free, so it can run next to other reads. */
export function prepareBudget(): void {
  freshTotals().catch(() => undefined); // assertWithinBudget() reports it
}

/** Writes an audit entry the first time a ceiling reaches 80% and 100% in its day or month. */
async function report(view: Totals): Promise<void> {
  await Promise.all(PURSES.flatMap((purse) => PERIODS.map(async (period) => {
    const spent = view.spent[purse][period];
    const limit = ceiling(purse)[period];
    const percent = step(spent, limit);
    const id = `budget-${purse}-${period === "day" ? view.date : view.date.slice(0, 7)}-${percent}`;
    if (!percent || reported.has(id)) return;
    reported.add(id);
    logger.error("spending ceiling", { purse, period, percent, spent, limit }); // for log alerts
    await recordAudit({
      action: percent === 100 ? "budget.reached" : "budget.warning",
      actor: { type: "system", id: "backend" },
      source: "backend",
      details: { purse, period, percent, spentUsd: Math.round(spent * 100) / 100, limitUsd: limit },
    }, id);
  })));
}

/**
 * Refuses with 503 once a ceiling is reached. Await it before paid work, next to the other checks.
 * If the totals can't be read the work goes ahead, because everyone's own limits still apply.
 */
export async function assertWithinBudget(purse: Purse): Promise<void> {
  let view: Totals;
  try {
    view = await freshTotals();
  } catch (err) {
    logger.error("couldn't read the spending totals", { err: String(err) });
    return;
  }
  const limit = ceiling(purse);
  const used = (period: keyof Spent) => view.spent[purse][period] + unsaved[purse] >= limit[period];
  if (!used("day") && !used("month")) return;
  throw new HttpError(503, "budget_reached",
    `World Guide has reached its limit for ${used("month") ? "this month" : "today"}. ` +
    "Guides that are already written still open.");
}

/** Adds the cost of one paid call to the totals. Never throws. */
export async function addSpend(purse: Purse, usd: number): Promise<void> {
  if (!(usd > 0)) return;
  unsaved[purse] += usd;
  if (unsaved.ai + unsaved.google < SAVE_EVERY_USD && Date.now() - savedAt < SAVE_EVERY_MS) return;

  const date = today();
  const batch = unsaved;
  unsaved = none();
  savedAt = Date.now();
  try {
    const increments = () =>
      Object.fromEntries(PURSES.filter((p) => batch[p] > 0).map((p) => [p, FieldValue.increment(batch[p])]));
    await document(date).set({ total: increments(), days: { [date.slice(8)]: increments() } }, { merge: true });
  } catch (err) {
    for (const p of PURSES) unsaved[p] += batch[p]; // goes along with the next call
    logger.error("couldn't save the spending totals", { err: String(err) });
    return;
  }
  if (totals?.date !== date) return;
  for (const p of PURSES) {
    totals.spent[p].day += batch[p];
    totals.spent[p].month += batch[p];
  }
  await report(totals);
}

/** Spent and allowed so far, for the admin console. */
export async function budgetStatus() {
  const { date, spent } = await readTotals(today());
  const status = (purse: Purse) => {
    const limit = ceiling(purse);
    return {
      day: { spentUsd: spent[purse].day, limitUsd: limit.day },
      month: { spentUsd: spent[purse].month, limitUsd: limit.month },
    };
  };
  return { date, ai: status("ai"), google: status("google") };
}

/** For tests: forget everything this instance knows. */
export function forgetTotals(): void {
  totals = null;
  reading = null;
  unsaved = none();
  savedAt = 0;
  reported.clear();
}

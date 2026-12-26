// Spending ceilings for the whole backend: whatever happens, about this much a day and a month.
//
// Every paid call already has an estimated cost (usage.ts). Those estimates are added up in one
// document a month, spend/{YYYY-MM}, and checked before new paid work starts. Past a ceiling, new
// guides, trip plans and map searches wait until the next day or month (UTC). Guides that are
// already written keep opening, because reading one costs next to nothing.
//
// AI (Claude, narration) and Google each have their own ceiling, so using up one doesn't switch off
// the other. Google's free calls each month are counted, but as $0, so a ceiling is real money. At
// 50%, 80% and 100% an entry goes into the audit log. From half on, requests that can't show they come
// from the real app are refused (UNPROVEN_SHARE in gate.ts).
//
// Work is counted in the same step as it's checked, before it starts (SetAside). Otherwise a hundred
// guides or map searches started in the same second would all fit under the same last dollar.
//
// Speed: the check reads memory. The document is read again every REFRESH_MS, without anyone waiting
// for it, and costs are saved in batches. Other instances spend too, so once this one has spent
// REREAD_AFTER_USD it does wait for a new read. That keeps a flood within about 65 cents of a ceiling
// for each instance: that much, and one more guide.
//
// To change a ceiling, set it in functions/.env and deploy (see functions/.env.example).

import * as logger from "firebase-functions/logger";
import { FieldValue, getFirestore, type Timestamp } from "firebase-admin/firestore";
import { recordAudit } from "./audit";
import { HttpError } from "./auth";
import { freeRequests } from "./pricing";

export const SPEND_COLLECTION = "spend";
export type Purse = "ai" | "google";
export interface Spent { day: number; month: number }

const PURSES: Purse[] = ["ai", "google"];
const PERIODS = ["day", "month"] as const;
const REFRESH_MS = 15_000;
const REREAD_AFTER_USD = 0.25;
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

/** How far along a ceiling is in percent, in the steps worth telling someone about. */
export function step(spent: number, limit: number): number {
  return [100, 80, 50].find((percent) => spent >= limit * percent / 100) ?? 0;
}

// ---- This instance's view of the totals --------------------------------------------------------

/** Dollars per purse, and Google calls by what they're billed as (the `model` of a usage row). */
interface Amounts extends Record<Purse, number> { calls: Record<string, number> }
/**
 * Amounts that are saved together. `size` is how many dollars went in and out, at the list price: the
 * others have to hear about free calls too, because they share the month's free ones.
 */
interface Batch extends Amounts { size: number; saving?: Promise<void>; savedAt?: Timestamp }
const nothing = (): Batch => ({ ai: 0, google: 0, calls: {}, size: 0 });

/** What Firestore said, and when the document had last changed there. */
interface Totals { date: string; readAt: number; changedAt?: Timestamp; spent: Record<Purse, Spent>; calls: Record<string, number> }
let totals: Totals | null = null;
/** The read under way, shared by everyone who needs it. */
let reading: Promise<Totals> | null = null;
/** Counted here and not saved yet. */
let unsaved = nothing();
/** On their way to Firestore, or saved there after `totals` was read. */
let batches: Batch[] = [];
/** What this instance has counted since it last read the totals, at the list price. */
let sinceRead = 0;
/** How much paid work is under way here. */
let running = 0;
/** Audit entries this instance has already written, so it doesn't try again on every request. */
const reported = new Set<string>();

const today = () => new Date().toISOString().slice(0, 10); // UTC
const document = (date: string) => getFirestore().collection(SPEND_COLLECTION).doc(date.slice(0, 7));

/** Adds up something this instance has counted that isn't in `totals` yet. */
const own = (amount: (batch: Batch) => number) => [unsaved, ...batches].reduce((sum, b) => sum + amount(b), 0);

/**
 * Drops the batches that are in `totals` by now: a document has every save up to its own last change.
 * Both times are Firestore's, so no batch counts twice and none is left out.
 */
function dropSaved(): void {
  const changedAt = totals?.changedAt;
  batches = batches.filter((b) => !changedAt || !b.savedAt || b.savedAt > changedAt);
}

function spentSoFar(view: Totals, purse: Purse): Spent {
  const here = own((b) => b[purse]);
  return { day: view.spent[purse].day + here, month: view.spent[purse].month + here };
}

async function readTotals(date: string): Promise<Totals> {
  const saved = await document(date).get();
  await Promise.all(batches.map((b) => b.saving)); // only then it's clear which of them are in it
  const doc = saved.data() ?? {};
  const day = doc.days?.[date.slice(8)] ?? {};
  const amount = (value: unknown) => (typeof value === "number" ? value : 0);
  totals = {
    date,
    readAt: Date.now(),
    changedAt: saved.updateTime,
    spent: {
      ai: { day: amount(day.ai), month: amount(doc.total?.ai) },
      google: { day: amount(day.google), month: amount(doc.total?.google) },
    },
    calls: doc.calls ?? {},
  };
  dropSaved();
  sinceRead = 0;
  void report(); // never rejects
  return totals;
}

/** The totals to check against. Rejects when they can't be read. */
async function currentTotals(): Promise<Totals> {
  for (;;) {
    const date = today();
    const usable = totals?.date === date && sinceRead < REREAD_AFTER_USD ? totals : null;
    if (usable && Date.now() - usable.readAt <= REFRESH_MS) return usable;
    const read = (reading ??= readTotals(date).finally(() => { reading = null; }));
    if (usable) {
      read.catch(() => undefined); // tried again by the next request
      return usable;
    }
    await read;
  }
}

/** Reads the totals ahead of time if they're needed. Free, so it can run next to other reads. */
export function prepareBudget(): void {
  currentTotals().catch(() => undefined); // assertWithinBudget() reports it
}

/** Writes an audit entry the first time a ceiling reaches each step in its day or month. */
async function report(): Promise<void> {
  const view = totals;
  if (!view) return;
  await Promise.all(PURSES.flatMap((purse) => PERIODS.map(async (period) => {
    const spent = spentSoFar(view, purse)[period];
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
 * Refuses with 503 once a ceiling is reached, or `share` of it. Await it before paid work. `usd` counts
 * as spent in the same step, so requests that are checked at the same moment see each other. When the
 * work is over, call `takeBack`, once, with the part of `usd` it didn't need. `paid` is the part of a call
 * to Google that isn't free. If the totals can't be read the work goes ahead, because everyone's own
 * limits still apply.
 */
export async function assertWithinBudget(
  purse: Purse,
  { usd = 0, google, share = 1 }: { usd?: number; google?: GoogleCall; share?: number } = {}
): Promise<{ paid: number; takeBack: (usd: number) => Promise<void> }> {
  let view: Totals | null;
  do {
    view = await currentTotals().catch((err) => {
      logger.error("couldn't read the spending totals", { err: String(err) });
      return null;
    });
  } while (view && sinceRead >= REREAD_AFTER_USD); // others waited for the same read and went first
  if (view) {
    const limit = ceiling(purse);
    const spent = spentSoFar(view, purse);
    const month = spent.month >= limit.month * share;
    if (month || spent.day >= limit.day * share) {
      throw new HttpError(503, "budget_reached",
        `World Guide has reached its limit for ${month ? "this month" : "today"}. Guides that are already written still open.`);
    }
  }
  const paid = google ? paidShare(google) : 1;
  if (!usd) return { paid, takeBack: async () => undefined };
  const date = today();
  running += 1;
  void count(purse, usd, paid, google);
  const takeBack = async (unused: number) => {
    running -= 1;
    // After midnight it stays with the day before: the new one never had it.
    if (!unused || today() !== date) return;
    await count(purse, -unused, paid, google && { model: google.model, requests: -google.requests * unused / usd });
  };
  return { paid, takeBack };
}

// ---- Counting ----------------------------------------------------------------------------------

/** The part of a call to Google that has to be paid. None of it while the month's free calls last. */
export function paidShare({ model, requests }: GoogleCall): number {
  if (!totals || !requests) return 1;
  const left = freeRequests(model) - (totals.calls[model] ?? 0) - own((b) => b.calls[model] ?? 0);
  return Math.max(0, requests - Math.max(0, left)) / requests;
}

export interface GoogleCall { model: string; requests: number }

/**
 * Adds a cost to the totals. For a call to Google `usd` is the list price, which isn't counted while
 * that kind of call is still free. Never throws.
 */
export async function addSpend(purse: Purse, usd: number, google?: GoogleCall): Promise<void> {
  if (usd || google) await count(purse, usd, google ? paidShare(google) : 1, google);
}

/** Adds the paid share of a cost, or takes it back when `usd` is negative. Never throws. */
async function count(purse: Purse, usd: number, paid: number, google?: GoogleCall): Promise<void> {
  unsaved[purse] += usd * paid;
  if (google) unsaved.calls[google.model] = (unsaved.calls[google.model] ?? 0) + google.requests;
  unsaved.size += Math.abs(usd);
  sinceRead += Math.max(0, usd);
  if (unsaved.size >= SAVE_EVERY_USD) await save();
}

/**
 * Saves what is left once no paid work is running here, because an instance with nothing to do can be
 * shut down at any time. Resolves when nothing is on its way to Firestore anymore. Call it when some
 * work is over. Never throws.
 */
export async function saveRest(): Promise<void> {
  if (unsaved.size && !running) await save();
  await Promise.all(batches.map((b) => b.saving));
}

async function save(): Promise<void> {
  const batch = unsaved;
  unsaved = nothing();
  batches.push(batch);
  batch.saving = write(batch);
  await batch.saving;
  await report();
}

/** Adds a batch to the document. When that fails, it goes along with the next one. */
async function write(batch: Batch): Promise<void> {
  const date = today();
  try {
    // Always both purses: merging an empty map into the document would wipe what's there.
    const amounts = { ai: FieldValue.increment(batch.ai), google: FieldValue.increment(batch.google) };
    const calls = Object.entries(batch.calls).map(([model, n]) => [model, FieldValue.increment(n)]);
    const { writeTime } = await document(date).set({
      total: amounts,
      days: { [date.slice(8)]: amounts },
      ...(calls.length ? { calls: Object.fromEntries(calls) } : {}),
    }, { merge: true });
    batch.savedAt = writeTime;
    dropSaved();
  } catch (err) {
    logger.error("couldn't save the spending totals", { err: String(err) });
    batches = batches.filter((b) => b !== batch);
    for (const purse of PURSES) unsaved[purse] += batch[purse];
    for (const [model, n] of Object.entries(batch.calls)) unsaved.calls[model] = (unsaved.calls[model] ?? 0) + n;
    unsaved.size += batch.size;
  }
}

/**
 * Money that counted as spent before the work began. What the work really costs is taken out of it
 * (recordUsage in usage.ts), and release() gives back the rest.
 */
export class SetAside {
  private released?: Promise<void>;

  /** `paid` is the part of the list price that counts, for calls to Google (paidShare). */
  constructor(
    readonly purse: Purse,
    private left: number,
    private readonly giveBack: (usd: number) => Promise<void>,
    readonly paid = 1
  ) {}

  /** Takes out a real cost. Returns the part that wasn't set aside. */
  cover(usd: number): number {
    const covered = Math.min(this.left, usd);
    this.left -= covered;
    return usd - covered;
  }

  /** Call it when the work is over. Only the first time does something. */
  release(): Promise<void> {
    const rest = this.left;
    this.left = 0;
    return (this.released ??= this.giveBack(rest));
  }
}

// ------------------------------------------------------------------------------------------------

/** Spent and allowed so far, for the admin console. */
export async function budgetStatus() {
  const view = await readTotals(today());
  const status = (purse: Purse) => {
    const limit = ceiling(purse);
    const spent = spentSoFar(view, purse);
    return {
      day: { spentUsd: spent.day, limitUsd: limit.day },
      month: { spentUsd: spent.month, limitUsd: limit.month },
    };
  };
  return { date: view.date, ai: status("ai"), google: status("google") };
}

/** For tests: forget everything this instance knows, once nothing is on its way to Firestore. */
export async function forgetTotals(): Promise<void> {
  await Promise.all([reading?.catch(() => undefined), ...batches.map((b) => b.saving)]);
  totals = null;
  reading = null;
  unsaved = nothing();
  batches = [];
  sinceRead = 0;
  running = 0;
  reported.clear();
}

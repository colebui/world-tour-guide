// Per-user usage metering — the free-tier engine.
//
// Enforced server-side so the client can't bypass it. What opening a guide costs lives in
// users/{uid} and is checked inside ONE Firestore transaction per request, so concurrent
// requests can't race past a limit and a request waits for as few round trips as possible.
//
// Free model (per the product decision):
//   * A user gets 5 lifetime "active days". The FIRST guide opened on a new
//     local calendar day spends one day-token; unused days cost nothing and the
//     5 days need not be consecutive. After 5 distinct active days a non-
//     subscriber is blocked (402) until they subscribe.
//   * A token-bucket rate limiter applies to EVERYONE (incl. subscribers) to
//     stop scripted abuse within an active day.
//   * A per-day cap on cache-MISS generations bounds worst-case API cost.
//   * A per-day cap on itinerary chat messages (the premium AI planner) does the same for chat.
//   * Looking around costs no free day: map pins, Discover, search, transit routes and what Walk
//     mode does by itself only have daily caps of their own (countCall, called from gate.ts).
//
// Subscribers skip the day-token gate and get higher generation and chat caps.
//
// These limits are per person. So is the one on what they may cost us in a month, which their plan sets (plans.ts)
// and tokens.ts keeps. budget.ts limits what the whole backend spends.
//
// Someone can have several accounts (people.ts). They share the free days: a day that one of them starts is
// written to all of them, so each has every day in its own document. The other limits here only stop a
// burst or a script, and count for each account.

import * as logger from "firebase-functions/logger";
import {
  FieldValue, getFirestore, Timestamp, type DocumentSnapshot, type QueryDocumentSnapshot, type Transaction,
} from "firebase-admin/firestore";
import { HttpError } from "./auth";
import type { Subscription } from "./plans";
import type { Tab } from "./tokens";

// ---- Tunables -------------------------------------------------------------
const FREE_ACTIVE_DAYS = 5;          // lifetime free calendar-days
const BUCKET_CAPACITY = 10;          // burst size
const BUCKET_REFILL_PER_SEC = 1 / 6; // ~10 requests/min sustained
const FREE_DAILY_GEN_CAP = 30;       // new (cache-miss) generations per active day, free
const SUB_DAILY_GEN_CAP = 300;       // abuse ceiling for subscribers
const TRIAL_DAILY_CHAT_CAP = 15;     // itinerary chat messages per day during the free trial
const SUB_DAILY_CHAT_CAP = 150;      // abuse ceiling for subscribers
/**
 * The itinerary chat is a premium feature. While RevenueCat isn't set up nobody can subscribe, so
 * free-trial users get it too (with a smaller daily cap). Flip to true to make it subscribers-only:
 * trial users then get 402 premium_required and the app shows the paywall.
 */
export const CHAT_REQUIRES_SUBSCRIPTION = false;
const DAY_MS = 86_400_000;
const LATE_RENEWAL_MS = 3 * DAY_MS;
/** How long a subscriber's phone may open the guides it fetched ahead, also without a connection. */
const SUBSCRIBER_AHEAD_MS = 30 * DAY_MS;
/**
 * Most calls per person per UTC day for each call that isn't opening a guide. Far above normal use
 * (Walk mode looks around at most 25 times a day); they only stop a script.
 */
const QUIET_DAILY_CAPS = {
  walk_highlights: 60,
  // Few, so one phone can't drown everyone's totals. What's refused stays on the phone and comes with the next one.
  walk_report: 6,
  walk_late_report: 6,
  nearby_now: 200,
  nearby_guides: 250, // asked again whenever new pins come in
  known_places: 400, // each time the map comes to rest somewhere new, once for each row of Discover, and for what's missing
  timings: 100, // sent in batches
  journey: 200, // sent each time someone leaves the app, a hundred steps at once
  tokens: 200, // Settings asks how many are left
  app_store_account: 20, // once for each account
  // Each of these is one paid Google request (places.ts). The app only asks after a tap, except in Walk mode.
  map_pins: 250,
  popular_places: 100, // Discover asks once per row for a new city
  place_search: 100,
  transit_route: 50,
  walk_nearby: 40,
  // These start searches by Claude, which also share a daily budget of their own (trending/budget.ts).
  look_around: 10,
  place_events: 15,
} as const;
export type QuietKind = keyof typeof QUIET_DAILY_CAPS;
// ---------------------------------------------------------------------------

// Lazy — must not run before index.ts calls initializeApp() (this module is imported first).
function db() {
  return getFirestore();
}
export const userRef = (uid: string) => db().collection("users").doc(uid);

/**
 * A transaction that can refuse. The database client puts whatever is thrown in one on its own step of the trace, as a
 * failure and with all of its text, which can say when someone's plan renews. A refusal is no failure, so it leaves the
 * transaction as its result and is only thrown here. Refuse before the first write, because writes would be saved.
 */
export async function transact<T>(work: (tx: Transaction) => Promise<T>): Promise<T> {
  const result = await db().runTransaction((tx) => work(tx).catch((err) => {
    if (err instanceof HttpError) return err;
    throw err;
  }));
  if (result instanceof HttpError) throw result;
  return result;
}

export interface MeterInput {
  /** Minutes the client is offset from UTC (e.g. -240 for EDT). Used to derive the user's local day. */
  tzOffsetMinutes: number;
  /**
   * True when this request will actually generate something new (the expensive path). May be a
   * promise, so the cache lookup that decides it can run while the user's document is being read.
   */
  isCacheMiss: boolean | Promise<boolean>;
  /** True for an itinerary chat message: charges the daily chat cap (and the premium gate). */
  isChat?: boolean;
  /** What it takes from the month's tokens, if something new has to be made. */
  tab?: Tab;
}

export interface Admission {
  /**
   * Resolves once the limits are checked, before the charge is saved. Enough to send something that
   * is already paid for. Rejects with HttpError 402/429 when a limit is hit.
   */
  allowed: Promise<{ subscribed: boolean }>;
  /** Resolves once the charge is saved. Await this before any PAID work. Same rejections. */
  recorded: Promise<{ subscribed: boolean }>;
  /**
   * For work that failed: gives back the free day this request started, if it did. Not when something
   * else was opened since, which used the day too. The other counts stay, because a guide that fails
   * can cost us as much as one that doesn't. Never rejects.
   */
  giveBackDay(): Promise<void>;
}

interface DayCount { date: string; count: number }

export interface UserDoc {
  usedDays?: string[];
  dailyGenerations?: DayCount;
  dailyChats?: DayCount;
  rateBucket?: { tokens: number; updatedAt: number };
  subscription?: Partial<Subscription>;
  /** What this person may cost in a month, if an admin has set that just for them. It takes the place of their plan's tokens (plans.ts). */
  tokenLimitUsd?: number;
  /** Whose account it is, once the App Store has said so. All accounts with the same one share (people.ts). */
  person?: string;
  /** Someone else had free days on this iPhone before, with another Apple account (phoneMark.ts). For the risk score. */
  isUsedPhone?: true;
  createdAt?: Timestamp;
}

/**
 * True while a subscription is paid up. RevenueCat tells us when one ends (revenuecat.ts). If that
 * message never arrives, it stops counting a few days after its end date, which leaves a renewal
 * time to come in.
 */
export function isSubscribed(user: Pick<UserDoc, "subscription">, now = Date.now()): boolean {
  const { active, expiresAt } = user.subscription ?? {};
  return active === true && (!expiresAt || expiresAt.toMillis() + LATE_RENEWAL_MS > now);
}

/** Nobody has this many. Reading all of a person's accounts would get expensive if a script made thousands. */
const MOST_ACCOUNTS = 50;

/** The other accounts of the person that this one belongs to. */
export async function othersOf(tx: Transaction, uid: string, person: string | undefined): Promise<QueryDocumentSnapshot[]> {
  if (!person) return [];
  const { docs } = await tx.get(db().collection("users").where("person", "==", person).limit(MOST_ACCOUNTS));
  return docs.filter((doc) => doc.id !== uid);
}

/** The free days that a person's accounts have used together. If that's too many, the first ones count. */
export const usedDaysOf = (accounts: readonly UserDoc[]): string[] =>
  [...new Set(accounts.flatMap((account) => account.usedDays ?? []))].sort().slice(0, FREE_ACTIVE_DAYS);

/** For someone who had their free days with an account that is deleted now. Nobody knows any more which days those were. */
export const ALL_DAYS_USED: UserDoc = { usedDays: Array.from({ length: FREE_ACTIVE_DAYS }, (_, i) => `2000-01-0${i + 1}`) };

/**
 * True while someone can still open guides: with a plan, with a free day left, or on their last one. Where this is asked,
 * nobody knows their time zone, so a day ends when it's over everywhere.
 */
export function canOpenGuides(user: UserDoc, now = Date.now()): boolean {
  const { usedDays = [] } = user;
  return isSubscribed(user, now) || usedDays.length < FREE_ACTIVE_DAYS || usedDays.at(-1)! >= localDate(-720, now);
}

/** A person's offset from UTC in milliseconds, held to what exists on Earth. */
const offsetMs = (tzOffsetMinutes: number) => Math.max(-840, Math.min(840, Math.trunc(tzOffsetMinutes || 0))) * 60_000;

/** Server-derived local calendar date ("YYYY-MM-DD") for the given tz offset. Never trusts the device clock. */
export function localDate(tzOffsetMinutes: number, now = Date.now()): string {
  return new Date(now + offsetMs(tzOffsetMinutes)).toISOString().slice(0, 10);
}

/**
 * Until when someone can open guides without spending a free day: the end of a day they have
 * already spent, or weeks ahead for a subscriber. Null when the next guide would cost a day.
 */
export function includedUntil(user: UserDoc, tzOffsetMinutes: number, now = Date.now()): Date | null {
  if (isSubscribed(user, now)) return new Date(now + SUBSCRIBER_AHEAD_MS);
  if (!user.usedDays?.includes(localDate(tzOffsetMinutes, now))) return null;
  const offset = offsetMs(tzOffsetMinutes);
  return new Date((Math.floor((now + offset) / DAY_MS) + 1) * DAY_MS - offset); // their next midnight
}

/**
 * The last count if it's from today, or else a new one. The local date comes from the phone's time
 * zone, and moving that back must not start a new count, so a later date still counts as today.
 */
const countOf = (last: DayCount | undefined, today: string): DayCount =>
  last && last.date >= today ? last : { date: today, count: 0 };

/**
 * The rules, as a pure function: what this request costs the user, or an HttpError (402/429) when
 * a limit is hit. A new generation takes two rate-limit tokens, anything else takes one.
 */
export function charge(
  data: UserDoc,
  input: { today: string; now: number; isCacheMiss: boolean; isChat?: boolean }
): { subscribed: boolean; update: UserDoc } {
  const { today, now } = input;
  const subscribed = isSubscribed(data, now);

  // 0) Premium gate for the itinerary chat (off while there's no way to subscribe).
  if (input.isChat && CHAT_REQUIRES_SUBSCRIPTION && !subscribed) {
    throw new HttpError(402, "premium_required", "The trip planner is part of World Guide Plus");
  }

  // 1) Day-token gate (subscribers exempt).
  let usedDays = data.usedDays ?? [];
  if (!subscribed && !usedDays.includes(today)) {
    if (usedDays.length >= FREE_ACTIVE_DAYS) {
      throw new HttpError(402, "free_limit_reached", "Out of free days — subscribe to keep exploring");
    }
    usedDays = [...usedDays, today];
  }

  // 2) Token-bucket rate limit (everyone).
  const cost = input.isCacheMiss ? 2 : 1;
  const bucket = data.rateBucket ?? { tokens: BUCKET_CAPACITY, updatedAt: now };
  const elapsedSec = Math.max(0, (now - bucket.updatedAt) / 1000);
  const tokens = Math.min(BUCKET_CAPACITY, bucket.tokens + elapsedSec * BUCKET_REFILL_PER_SEC);
  if (tokens < cost) {
    throw new HttpError(429, "rate_limited", "Too many requests — slow down a moment");
  }

  // 3) Per-day generation cap (only charged on a real generation).
  let daily = countOf(data.dailyGenerations, today);
  if (input.isCacheMiss) {
    if (daily.count >= (subscribed ? SUB_DAILY_GEN_CAP : FREE_DAILY_GEN_CAP)) {
      throw new HttpError(429, "daily_cap_reached", "Daily limit reached — try again tomorrow");
    }
    daily = { ...daily, count: daily.count + 1 };
  }

  // 4) Per-day chat cap (only charged on an itinerary chat message).
  let chats = countOf(data.dailyChats, today);
  if (input.isChat) {
    if (chats.count >= (subscribed ? SUB_DAILY_CHAT_CAP : TRIAL_DAILY_CHAT_CAP)) {
      throw new HttpError(429, "daily_chat_cap_reached", "You've planned a lot today — try again tomorrow");
    }
    chats = { ...chats, count: chats.count + 1 };
  }

  return {
    subscribed,
    update: {
      usedDays,
      rateBucket: { tokens: tokens - cost, updatedAt: now },
      dailyGenerations: daily,
      dailyChats: chats,
    },
  };
}

/**
 * Atomically applies all limits for one request: one read, then one commit. Handlers call this
 * through admit() in gate.ts, which also traces it.
 */
export function consume(uid: string, input: MeterInput): Admission {
  const ref = userRef(uid);
  let allow!: (r: { subscribed: boolean }) => void;
  let deny!: (err: unknown) => void;
  const allowed = new Promise<{ subscribed: boolean }>((resolve, reject) => { allow = resolve; deny = reject; });

  // It can be refused before the transaction below gets to it, which is when that's handled. Until
  // then Node calls it an unhandled rejection, and the caller would get a bare 500.
  const cacheMiss = Promise.resolve(input.isCacheMiss);
  cacheMiss.catch(() => undefined);

  /** The free day this request started, and when. */
  let started: { day: string; at: number } | null = null;

  const recorded = transact(async (tx) => {
    const [snap, isCacheMiss] = await Promise.all([tx.get(ref), cacheMiss]);
    const user = snap.exists ? (snap.data() as UserDoc) : {};
    const now = Date.now();
    const today = localDate(input.tzOffsetMinutes, now);
    // A new day is one less for the person's other accounts, too.
    const isNewDay = !isSubscribed(user, now) && !user.usedDays?.includes(today);
    const others = isNewDay ? await othersOf(tx, uid, user.person) : [];
    if (others.length) user.usedDays = usedDaysOf([user, ...others.map((other) => other.data())]);
    const { subscribed, update } = charge(user, { today, now, isCacheMiss, isChat: input.isChat });
    started = subscribed || user.usedDays?.includes(today) ? null : { day: today, at: now };
    if (!snap.exists) update.createdAt = Timestamp.now();
    if (isCacheMiss || input.isChat) await input.tab?.hold(tx, user);
    tx.set(ref, update, { merge: true });
    for (const other of others) tx.update(other.ref, { usedDays: update.usedDays });
    allow({ subscribed }); // the commit happens after this callback returns
    return { subscribed };
  });
  recorded.catch(deny); // no effect if already allowed
  allowed.catch(() => undefined); // for those who only wait for the other, which fails with the same error

  const giveBackDay = async () => {
    const mine = await recorded.then(() => started, () => null);
    if (!mine) return;
    await db().runTransaction(async (tx) => {
      const account = await tx.get(ref);
      const accounts = [account, ...(await othersOf(tx, uid, account.get("person")))];
      const lastCharge = Math.max(...accounts.map((a) => a.get("rateBucket.updatedAt") ?? 0)); // every charge changes this
      if (lastCharge !== mine.at) return;
      for (const a of accounts) tx.update(a.ref, { usedDays: FieldValue.arrayRemove(mine.day) });
    }).catch((err) => logger.warn("free day not given back", { uid, err: String(err) }));
  };
  return { allowed, recorded, giveBackDay };
}

/** How often someone called for anything but a guide or a trip plan, on the last day on which they did. */
export const callsRef = (uid: string) => userRef(uid).collection("limits").doc("calls");

/**
 * Counts one more call of a kind today and returns how many that makes. Throws HttpError 429 past the
 * daily cap. Unlike consume() it never spends a free trial day, never touches the guide rate limit,
 * and works after the trial. Days are UTC, so the phone's time zone doesn't matter.
 *
 * The counts have a document of their own, users/{uid}/limits/calls. An exact count takes a
 * transaction, and calls made at the same moment wait for each other then. The rows in Discover are
 * such calls, so gate.ts doesn't ask for an exact one: it has a limit a minute that stops a burst.
 * Never ask for one that nobody waits for. When the server is frozen in the middle of it, the document
 * stays locked, and the person's next calls to another server wait for up to a minute.
 */
export async function countCall(uid: string, kind: QuietKind, { exact = true } = {}): Promise<number> {
  const user = userRef(uid);
  const calls = callsRef(uid);
  const today = localDate(0);
  const count = async (read: () => Promise<DocumentSnapshot>, write: (change: object) => unknown) => {
    const saved = await read();
    const days = (saved.data() ?? {}) as Record<string, Partial<Record<QuietKind, number>>>;
    const made = (days[today]?.[kind] ?? 0) + 1;
    if (made > QUIET_DAILY_CAPS[kind]) {
      throw new HttpError(429, "daily_cap_reached", "Daily limit reached. Try again tomorrow.");
    }
    const oldDays = Object.keys(days).filter((day) => day < today).map((day) => [day, FieldValue.delete()]);
    await write({ ...Object.fromEntries(oldDays), [today]: { [kind]: FieldValue.increment(1) } });
    return { made, isNew: !saved.exists };
  };
  const { made, isNew } = await (exact
    ? transact((tx) => count(() => tx.get(calls), (change) => tx.set(calls, change, { merge: true })))
    : count(() => calls.get(), (change) => calls.set(change, { merge: true })));
  // The console lists the documents in `users`, so someone who hasn't opened a guide yet needs one too.
  // The app's first calls come all at once. With create(), every one but the fastest would fail here.
  if (isNew && !(await user.get()).exists) await user.set({ createdAt: Timestamp.now() }, { merge: true });
  return made;
}

/** Someone's limits and subscription as they are now. */
export async function readUser(uid: string): Promise<UserDoc> {
  return ((await userRef(uid).get()).data() ?? {}) as UserDoc;
}

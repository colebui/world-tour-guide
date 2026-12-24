// Per-user usage metering — the free-tier engine.
//
// Enforced server-side so the client can't bypass it. All state lives in
// users/{uid} and every check runs inside ONE Firestore transaction per request, so concurrent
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
//     mode does by itself (consumeQuietly) only have daily caps of their own.
//
// Subscribers skip the day-token gate and get higher generation and chat caps.
//
// These limits are per person. budget.ts limits what the whole backend spends.

import { getFirestore, Timestamp } from "firebase-admin/firestore";
import { HttpError } from "./auth";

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
 * Most calls per person per day for each call that isn't opening a guide. Far above normal use (Walk
 * mode looks around at most 25 times a day); they only stop a script.
 */
const QUIET_DAILY_CAPS = {
  walk_highlights: 60,
  // Few, so one phone can't drown everyone's totals. What's refused stays on the phone and comes with the next one.
  walk_report: 6,
  walk_late_report: 6,
  nearby_now: 200,
  nearby_guides: 250, // asked again whenever new pins come in
  timings: 100, // sent in batches
  // Each of these is one paid Google request (places.ts), or two for walk_nearby.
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
}

export interface Admission {
  /**
   * Resolves once the limits are checked, before the charge is saved. Enough to send something that
   * is already paid for. Rejects with HttpError 402/429 when a limit is hit.
   */
  allowed: Promise<{ subscribed: boolean }>;
  /** Resolves once the charge is saved. Await this before any PAID work. Same rejections. */
  recorded: Promise<{ subscribed: boolean }>;
}

export interface UserDoc {
  usedDays?: string[];
  dailyGenerations?: { date: string; count: number };
  dailyChats?: { date: string; count: number };
  rateBucket?: { tokens: number; updatedAt: number };
  quietCalls?: Partial<Record<QuietKind, { date: string; count: number }>>;
  subscription?: { active?: boolean; expiresAt?: Timestamp | null };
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
  let daily = data.dailyGenerations ?? { date: today, count: 0 };
  if (daily.date !== today) daily = { date: today, count: 0 };
  if (input.isCacheMiss) {
    if (daily.count >= (subscribed ? SUB_DAILY_GEN_CAP : FREE_DAILY_GEN_CAP)) {
      throw new HttpError(429, "daily_cap_reached", "Daily limit reached — try again tomorrow");
    }
    daily = { date: today, count: daily.count + 1 };
  }

  // 4) Per-day chat cap (only charged on an itinerary chat message).
  let chats = data.dailyChats ?? { date: today, count: 0 };
  if (chats.date !== today) chats = { date: today, count: 0 };
  if (input.isChat) {
    if (chats.count >= (subscribed ? SUB_DAILY_CHAT_CAP : TRIAL_DAILY_CHAT_CAP)) {
      throw new HttpError(429, "daily_chat_cap_reached", "You've planned a lot today — try again tomorrow");
    }
    chats = { date: today, count: chats.count + 1 };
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
  const ref = db().collection("users").doc(uid);
  let allow!: (r: { subscribed: boolean }) => void;
  let deny!: (err: unknown) => void;
  const allowed = new Promise<{ subscribed: boolean }>((resolve, reject) => { allow = resolve; deny = reject; });

  // It can be refused before the transaction below gets to it, which is when that's handled. Until
  // then Node calls it an unhandled rejection, and Cloud Functions stops the server for those.
  const cacheMiss = Promise.resolve(input.isCacheMiss);
  cacheMiss.catch(() => undefined);

  const recorded = db().runTransaction(async (tx) => {
    const [snap, isCacheMiss] = await Promise.all([tx.get(ref), cacheMiss]);
    const { subscribed, update } = charge(snap.exists ? (snap.data() as UserDoc) : {}, {
      today: localDate(input.tzOffsetMinutes),
      now: Date.now(),
      isCacheMiss,
      isChat: input.isChat,
    });
    if (!snap.exists) update.createdAt = Timestamp.now();
    tx.set(ref, update, { merge: true });
    allow({ subscribed }); // the commit happens after this callback returns
    return { subscribed };
  });
  recorded.catch(deny); // no effect if already allowed
  return { allowed, recorded };
}

/** One more call of a kind today, or null when the day's cap is used up. Pure; exported for tests. */
export function nextQuietCall(
  previous: { date: string; count: number } | undefined,
  today: string,
  kind: QuietKind
): { date: string; count: number } | null {
  const count = previous?.date === today ? previous.count + 1 : 1;
  return count > QUIET_DAILY_CAPS[kind] ? null : { date: today, count };
}

/**
 * Limits a call the app makes on its own, such as Walk mode looking around. Unlike consume() it
 * never spends a free trial day, never touches the guide rate limit, and works after the trial.
 * Throws HttpError 429 past the daily cap. Returns how many calls of this kind were made today, and
 * the person's document as it was before this call.
 */
export async function consumeQuietly(
  uid: string,
  tzOffsetMinutes: number,
  kind: QuietKind
): Promise<{ countToday: number; user: UserDoc }> {
  const ref = db().collection("users").doc(uid);
  const today = localDate(tzOffsetMinutes);
  return db().runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    const user = (snap.data() ?? {}) as UserDoc;
    const next = nextQuietCall(user.quietCalls?.[kind], today, kind);
    if (!next) throw new HttpError(429, "daily_cap_reached", "Daily limit reached — try again tomorrow");
    const update: UserDoc = { quietCalls: { [kind]: next } };
    if (!snap.exists) update.createdAt = Timestamp.now();
    tx.set(ref, update, { merge: true });
    return { countToday: next.count, user };
  });
}

// RevenueCat webhook → the server's source of truth for subscription state.
//
// RevenueCat POSTs subscription events here. We check the shared secret it sends in the
// Authorization header, then write `users/{uid}.subscription`. The metering reads that document, so
// the app can't claim to be subscribed. `app_user_id` is the Firebase uid because the app calls
// Purchases.logIn(uid).
//
// Set the secret once:  firebase functions:secrets:set REVENUECAT_WEBHOOK_SECRET
// and paste the same value into RevenueCat → Integrations → Webhooks → Authorization header.
//
// Anything other than 200 makes RevenueCat send the event again, so events we have no use for are
// answered with 200 too.

import { createHash, timingSafeEqual } from "crypto";
import { onRequest } from "firebase-functions/v2/https";
import { defineSecret } from "firebase-functions/params";
import * as logger from "firebase-functions/logger";
import { getAuth } from "firebase-admin/auth";
import { getFirestore, Timestamp } from "firebase-admin/firestore";
import { recordAudit } from "./audit";
import { isUid } from "./auth";
import { isSubscribed } from "./metering";

const REVENUECAT_WEBHOOK_SECRET = defineSecret("REVENUECAT_WEBHOOK_SECRET");

/** Constant-time check: compares fixed-length digests so neither length nor content leaks through timing. */
export function secretMatches(given: string, expected: string): boolean {
  if (!given || !expected) return false;
  const a = createHash("sha256").update(given).digest();
  const b = createHash("sha256").update(expected).digest();
  return timingSafeEqual(a, b);
}

/** Fields: https://www.revenuecat.com/docs/integrations/webhooks/event-types-and-fields */
export interface RevenueCatEvent {
  type?: string;
  app_user_id?: string;
  event_timestamp_ms?: number;
  expiration_at_ms?: number | null;
  grace_period_expiration_at_ms?: number | null;
  product_id?: string;
  store?: string;
  environment?: string;
  cancel_reason?: string;
  /** Only in a TRANSFER, which has no app_user_id. */
  transferred_from?: string[];
  transferred_to?: string[];
}

/**
 * The events that say whether someone is paid up. Others, such as experiments, never do. Changing to
 * another plan (PRODUCT_CHANGE) doesn't either: when the new plan starts, that's a RENEWAL.
 */
const SUBSCRIPTION_EVENTS = new Set([
  "INITIAL_PURCHASE", "RENEWAL", "CANCELLATION", "UNCANCELLATION", "BILLING_ISSUE",
  "SUBSCRIPTION_PAUSED", "SUBSCRIPTION_EXTENDED", "EXPIRATION", "NON_RENEWING_PURCHASE",
  "TEMPORARY_ENTITLEMENT_GRANT", "REFUND_REVERSED",
]);

export interface Subscription {
  active: boolean;
  productId: string | null;
  store: string | null;
  environment: string | null;
  expiresAt: Timestamp | null;
  /** Since when it has been active without a break. The risk score trusts someone who has paid for a while (risk/score.ts). */
  activeSince: Timestamp | null;
  lastEvent: string;
  /** When RevenueCat made the event. Events can arrive late or twice, so older ones are ignored. */
  eventAt: Timestamp;
  updatedAt: Timestamp;
}

/**
 * The subscription after an event, or null when the event changes nothing: another kind of event, or
 * one from before the last one applied. Pure; tested.
 */
export function nextSubscription(
  event: RevenueCatEvent,
  previous: Partial<Subscription> | undefined,
  now = Date.now()
): Subscription | null {
  const type = event.type ?? "";
  if (!SUBSCRIPTION_EVENTS.has(type)) return null;
  // A payment that failed also sends a BILLING_ISSUE, and only that one says how long access goes on.
  if (type === "CANCELLATION" && event.cancel_reason === "BILLING_ERROR") return null;
  // A test purchase doesn't touch a real one.
  if (event.environment === "SANDBOX" && previous?.environment === "PRODUCTION" && isSubscribed({ subscription: previous }, now)) return null;
  const eventAt = event.event_timestamp_ms ?? now;
  if (previous?.eventAt && eventAt < previous.eventAt.toMillis()) return null;
  // While Apple retries a failed payment, access runs until the grace period ends.
  const expiresMs = Math.max(event.expiration_at_ms ?? 0, event.grace_period_expiration_at_ms ?? 0);
  const active = type !== "EXPIRATION" && (!expiresMs || expiresMs > now);
  const wasActive = isSubscribed({ subscription: previous }, now);
  return {
    active,
    productId: event.product_id ?? null,
    store: event.store ?? null,
    environment: event.environment ?? null,
    expiresAt: expiresMs ? Timestamp.fromMillis(expiresMs) : null,
    activeSince: active ? (wasActive && previous?.activeSince) || Timestamp.fromMillis(eventAt) : null,
    lastEvent: type,
    eventAt: Timestamp.fromMillis(eventAt),
    updatedAt: Timestamp.fromMillis(now),
  };
}

const accountExists = (uid: string) =>
  getAuth().getUser(uid).then(() => true, (err) => {
    if (err?.code === "auth/user-not-found") return false;
    throw err;
  });

const audit = (uid: string, { active, productId, store, environment, lastEvent }: Subscription) =>
  recordAudit({
    action: "subscription.update",
    actor: { type: "system", id: "revenuecat" },
    targetUid: uid,
    source: "revenuecat",
    details: { eventType: lastEvent, active, productId, store, environment },
  });

type Result = "applied" | "ignored" | "unknown person";

const endOf = ({ expiresAt }: Subscription) => expiresAt?.toMillis() ?? Infinity;

/** The one of two paid-up subscriptions to keep: a real one before a test one, then the one that ends later. */
function better(a: Subscription, b: Subscription): Subscription {
  const [aIsTest, bIsTest] = [a, b].map(({ environment }) => environment === "SANDBOX");
  if (aIsTest !== bIsTest) return aIsTest ? b : a;
  return endOf(b) > endOf(a) ? b : a;
}

/**
 * Someone restored their purchase on another account, so the subscription moves there, unless that
 * account has a better one already. The event doesn't say what was bought, only who had it.
 *
 * TO DO before purchases are switched on: ask RevenueCat what the new account has
 * (GET /v1/subscribers/{uid}, which needs a secret key), and save that. What is stored here can be out
 * of date, and there is nothing to move when the other account was deleted.
 */
async function applyTransfer(event: RevenueCatEvent): Promise<Result> {
  const [from, to] = [event.transferred_from, event.transferred_to].map((ids) => (ids ?? []).filter(isUid));
  const target = to[0];
  if (!target || !(await accountExists(target))) return "unknown person";

  const db = getFirestore();
  const user = (uid: string) => db.collection("users").doc(uid);
  const changes = await db.runTransaction(async (tx) => {
    const [mine, ...old] = await tx.getAll(...[...new Set([target, ...from])].map(user));
    const paid = [mine, ...old].filter((doc) => isSubscribed(doc.data() ?? {}));
    const sources = paid.filter((doc) => doc !== mine);
    if (!sources.length) return [];
    const subscriptionOf = (doc: (typeof paid)[number]) => doc.get("subscription") as Subscription;
    const best = paid.map(subscriptionOf).reduce(better);
    const now = Timestamp.now();
    const stamp = { lastEvent: "TRANSFER", updatedAt: now };
    // It keeps the time of the event it comes from, or a renewal that was sent just before this
    // event, and comes in just after it, would look old.
    const next = { ...best, ...stamp };
    tx.set(mine.ref, { subscription: next }, { merge: true });
    const ended = { active: false, activeSince: null, ...stamp, eventAt: Timestamp.fromMillis(event.event_timestamp_ms ?? now.toMillis()) };
    for (const doc of sources) tx.set(doc.ref, { subscription: ended }, { merge: true });
    return [[mine.id, next] as const, ...sources.map((doc) => [doc.id, { ...subscriptionOf(doc), ...ended }] as const)];
  });
  await Promise.all(changes.map(([uid, subscription]) => audit(uid, subscription)));
  return changes.length ? "applied" : "ignored";
}

/** Applies one event. Returns what happened, for the log. */
export async function applyEvent(event: RevenueCatEvent): Promise<Result> {
  if (event.type === "TRANSFER") return applyTransfer(event);
  const uid = event.app_user_id;
  // RevenueCat's own "$RCAnonymousID:…" ids and deleted accounts have nobody to update.
  if (!isUid(uid) || !(await accountExists(uid))) return "unknown person";

  const db = getFirestore();
  const user = db.collection("users").doc(uid);
  const subscription = await db.runTransaction(async (tx) => {
    const next = nextSubscription(event, (await tx.get(user)).get("subscription"));
    if (next) tx.set(user, { subscription: next }, { merge: true });
    return next;
  });
  if (!subscription) return "ignored";
  await audit(uid, subscription);
  return "applied";
}

export const revenuecatWebhook = onRequest(
  { secrets: [REVENUECAT_WEBHOOK_SECRET], maxInstances: 2 },
  async (req, res) => {
    if (!secretMatches(req.get("Authorization") ?? "", REVENUECAT_WEBHOOK_SECRET.value())) {
      res.status(401).json({ error: "unauthorized" });
      return;
    }
    const event = req.body?.event as RevenueCatEvent | undefined;
    if (!event || typeof event !== "object") {
      res.status(400).json({ error: "missing event" });
      return;
    }
    try {
      const result = await applyEvent(event);
      logger.info("revenuecat event", { type: event.type, uid: event.app_user_id, result });
      res.json({ ok: true, result });
    } catch (err) {
      logger.error("revenuecat event failed", { type: event.type, err: String(err) });
      res.status(500).json({ error: "internal" }); // RevenueCat tries again later
    }
  }
);

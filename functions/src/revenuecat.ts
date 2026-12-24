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
}

/** The events that say whether someone is paid up. Others, such as experiments, never do. */
const SUBSCRIPTION_EVENTS = new Set([
  "INITIAL_PURCHASE", "RENEWAL", "PRODUCT_CHANGE", "CANCELLATION", "UNCANCELLATION", "BILLING_ISSUE",
  "SUBSCRIPTION_PAUSED", "SUBSCRIPTION_EXTENDED", "EXPIRATION", "NON_RENEWING_PURCHASE",
  "TEMPORARY_ENTITLEMENT_GRANT", "REFUND_REVERSED",
]);

export interface Subscription {
  active: boolean;
  productId: string | null;
  store: string | null;
  environment: string | null;
  expiresAt: Timestamp | null;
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
  previous: { eventAt?: Timestamp } | undefined,
  now = Date.now()
): Subscription | null {
  const type = event.type ?? "";
  if (!SUBSCRIPTION_EVENTS.has(type)) return null;
  const eventAt = event.event_timestamp_ms ?? now;
  if (previous?.eventAt && eventAt < previous.eventAt.toMillis()) return null;
  // While Apple retries a failed payment, access runs until the grace period ends.
  const expiresMs = Math.max(event.expiration_at_ms ?? 0, event.grace_period_expiration_at_ms ?? 0);
  return {
    active: type !== "EXPIRATION" && (!expiresMs || expiresMs > now),
    productId: event.product_id ?? null,
    store: event.store ?? null,
    environment: event.environment ?? null,
    expiresAt: expiresMs ? Timestamp.fromMillis(expiresMs) : null,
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

/** Applies one event. Returns what happened, for the log. */
export async function applyEvent(event: RevenueCatEvent): Promise<"applied" | "ignored" | "unknown person"> {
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

  const { active, productId, store, environment, lastEvent } = subscription;
  await recordAudit({
    action: "subscription.update",
    actor: { type: "system", id: "revenuecat" },
    targetUid: uid,
    source: "revenuecat",
    details: { eventType: lastEvent, active, productId, store, environment },
  });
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

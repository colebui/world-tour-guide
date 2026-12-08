// RevenueCat webhook → the server's source of truth for subscription state.
//
// RevenueCat POSTs subscription lifecycle events here; we verify the shared secret it sends in the
// Authorization header, then write `users/{uid}.subscription`. The metering function reads that doc,
// so the client can't fake "subscribed". `app_user_id` is the Firebase uid because the app calls
// Purchases.logIn(uid).
//
// Set the secret once:  firebase functions:secrets:set REVENUECAT_WEBHOOK_SECRET
// and paste the same value into RevenueCat → Integrations → Webhooks → Authorization header.

import { createHash, timingSafeEqual } from "crypto";
import { onRequest } from "firebase-functions/v2/https";
import { defineSecret } from "firebase-functions/params";
import * as logger from "firebase-functions/logger";
import { getFirestore, Timestamp } from "firebase-admin/firestore";
import { recordAudit } from "./usage";

const REVENUECAT_WEBHOOK_SECRET = defineSecret("REVENUECAT_WEBHOOK_SECRET");

/** Constant-time check: compares fixed-length digests so neither length nor content leaks through timing. */
export function secretMatches(given: string, expected: string): boolean {
  if (!given || !expected) return false;
  const a = createHash("sha256").update(given).digest();
  const b = createHash("sha256").update(expected).digest();
  return timingSafeEqual(a, b);
}

export const revenuecatWebhook = onRequest(
  { secrets: [REVENUECAT_WEBHOOK_SECRET] },
  async (req, res) => {
    if (!secretMatches(req.get("Authorization") ?? "", REVENUECAT_WEBHOOK_SECRET.value())) {
      res.status(401).json({ error: "unauthorized" });
      return;
    }
    const event = req.body?.event;
    const uid: string | undefined = event?.app_user_id;
    if (!event || !uid) {
      res.status(400).json({ error: "missing event or app_user_id" });
      return;
    }

    const type: string = event.type ?? "";
    const expiresMs: number | undefined = event.expiration_at_ms;
    // Active unless this is an expiration, and only while the expiry is in the future.
    const active = type !== "EXPIRATION" && (!expiresMs || expiresMs > Date.now());

    await getFirestore().collection("users").doc(uid).set(
      {
        subscription: {
          active,
          productId: event.product_id ?? null,
          store: event.store ?? null,
          expiresAt: expiresMs ? Timestamp.fromMillis(expiresMs) : null,
          lastEvent: type,
          updatedAt: Timestamp.now(),
        },
      },
      { merge: true }
    );

    await recordAudit({
      action: "subscription.update",
      actor: { type: "system", id: "revenuecat" },
      targetUid: uid,
      source: "revenuecat",
      details: { eventType: type, active, productId: event.product_id ?? null, store: event.store ?? null },
    });

    logger.info("revenuecat webhook applied", { uid, type, active });
    res.json({ ok: true });
  }
);

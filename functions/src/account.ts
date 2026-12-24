// Account deletion, called by the app. Required for in-app deletion (Apple Guideline 5.1.1(v)).

import type { Request } from "firebase-functions/v2/https";
import type { Response } from "express";
import * as logger from "firebase-functions/logger";
import { getFirestore } from "firebase-admin/firestore";
import { requireUser, sendError } from "./auth";
import { anonymizeUsage, recordAudit } from "./usage";
import { anonymizeTraces } from "./tracing";

/**
 * Deletes all of a user's data (their saved lists + the users/{uid} doc holding metering +
 * subscription state), unlinks their usage_events rows (uid -> "deleted"), and writes an
 * account.delete audit entry. The client calls this with its Firebase token, then deletes its own
 * Auth account.
 */
export async function deleteUserData(req: Request, res: Response): Promise<void> {
  try {
    if (req.method !== "POST") { res.status(405).json({ error: "Use POST" }); return; }
    const uid = await requireUser(req);
    const db = getFirestore();
    const userRef = db.collection("users").doc(uid);
    const lists = await userRef.collection("lists").get();
    const batch = db.batch();
    lists.forEach((d) => batch.delete(d.ref));
    batch.delete(userRef);
    await batch.commit();
    // Best-effort: a failure here must not block account deletion; it is flagged in the audit row.
    const usageRowsAnonymized = await anonymizeUsage(uid).catch((e) => {
      logger.error("anonymizeUsage failed", { uid, err: String(e) });
      return -1;
    });
    const tracesAnonymized = await anonymizeTraces(uid).catch((e) => {
      logger.error("anonymizeTraces failed", { uid, err: String(e) });
      return -1;
    });
    await recordAudit({
      action: "account.delete",
      actor: { type: "user", id: uid },
      targetUid: uid,
      source: "app",
      details: { listsDeleted: lists.size, usageRowsAnonymized, tracesAnonymized },
    });
    logger.info("deleted user data", { uid, lists: lists.size });
    res.json({ ok: true });
  } catch (err) {
    sendError(res, err);
  }
}

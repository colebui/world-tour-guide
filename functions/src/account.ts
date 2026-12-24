// Account deletion, called by the app. Required for in-app deletion (Apple Guideline 5.1.1(v)).

import type { Request } from "firebase-functions/v2/https";
import type { Response } from "express";
import * as logger from "firebase-functions/logger";
import { getAuth } from "firebase-admin/auth";
import { getFirestore } from "firebase-admin/firestore";
import { recordAudit } from "./audit";
import { requireUser, sendError } from "./auth";
import { anonymizeTraces } from "./tracing";
import { anonymizeUsage } from "./usage";

/** Runs a cleanup step that must not stop the deletion. A failure is logged, and shows as -1. */
const bestEffort = (step: string, uid: string, work: Promise<number>) =>
  work.catch((err) => {
    logger.error(`${step} failed`, { uid, err: String(err) });
    return -1;
  });

/**
 * Deletes a person: everything under users/{uid} (saved lists, limits, subscription state), the link
 * between them and their usage and trace records, and last their login, if asked. Because the login
 * goes last, a run that fails halfway can simply be repeated from the app.
 */
export async function deleteAccount(uid: string, { login }: { login: boolean }): Promise<void> {
  const db = getFirestore();
  const user = db.collection("users").doc(uid);
  const listsDeleted = (await user.collection("lists").count().get()).data().count;
  await db.recursiveDelete(user);
  const [usageRowsAnonymized, tracesAnonymized] = await Promise.all([
    bestEffort("anonymizeUsage", uid, anonymizeUsage(uid)),
    bestEffort("anonymizeTraces", uid, anonymizeTraces(uid)),
  ]);
  if (login) {
    await getAuth().deleteUser(uid).catch((err) => {
      if (err?.code !== "auth/user-not-found") throw err;
    });
  }
  await recordAudit({
    action: "account.delete",
    actor: { type: "user", id: uid },
    targetUid: uid,
    source: "app",
    details: { listsDeleted, usageRowsAnonymized, tracesAnonymized },
  });
  logger.info("account deleted", { uid, listsDeleted });
}

/**
 * POST { deleteLogin?: boolean }. The app from before December 24, 2026 doesn't send that: it deletes
 * the login itself right after, and would be stuck if it were gone already. It doesn't send an App
 * Check token here either, so this never asks for one. The sign-in token is enough to be sure that
 * it's someone's own account.
 */
export async function deleteUserData(req: Request, res: Response): Promise<void> {
  if (req.method !== "POST") { res.status(405).json({ error: "Use POST" }); return; }
  try {
    const uid = await requireUser(req);
    await deleteAccount(uid, { login: req.body?.deleteLogin === true });
    res.json({ ok: true });
  } catch (err) {
    sendError(res, err);
  }
}

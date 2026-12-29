// Account deletion, called by the app. Required for in-app deletion (Apple Guideline 5.1.1(v)).

import type { Request } from "firebase-functions/v2/https";
import type { Response } from "express";
import * as logger from "firebase-functions/logger";
import { getAuth } from "firebase-admin/auth";
import { getFirestore } from "firebase-admin/firestore";
import type { Span } from "@opentelemetry/api";
import { readAppTransaction } from "./appStore";
import { recordAudit } from "./audit";
import { requireUser, sendError } from "./auth";
import { deleteJourney } from "./journeys";
import { userRef } from "./metering";
import { markPhone } from "./phoneMark";
import { deletePurses } from "./purses";
import { riskRef } from "./risk/signs";
import { deleteTokenMonths } from "./tokens";
import { A, anonymizeTraces } from "./tracing";
import { anonymizeUsage, DELETED_UID, SYSTEM_UID } from "./usage";

/** Runs a cleanup step that must not stop the deletion. A failure is logged, and shows as -1. */
const bestEffort = (step: string, uid: string, work: Promise<number>) =>
  work.catch((err) => {
    logger.error(`${step} failed`, { uid, err: String(err) });
    return -1;
  });

/** What is about them outside users/{uid}. Their tokens are the person's, if it's known who that is (people.ts). */
const deleteOwn = (uid: string, person?: string) =>
  Promise.all([deleteTokenMonths(uid), deletePurses(uid, person), riskRef(uid).delete()]).then(([months]) => months);

/** All documents that are about nobody else. Returns how many months of tokens there were. */
export async function deleteDocuments(uid: string, person?: string): Promise<number> {
  const theirs = person ?? (await userRef(uid).get()).get("person");
  await getFirestore().recursiveDelete(userRef(uid));
  return deleteOwn(uid, theirs);
}

/**
 * Deletes a person: everything under users/{uid} (saved lists, limits, subscription state), their tokens and what
 * they used each month, the signs for their risk score, the link between them and their usage and trace records, and
 * last their login, if asked.
 * Because the login goes last, a run that fails halfway can simply be repeated from the app.
 */
export async function deleteAccount(uid: string, { login }: { login: boolean }): Promise<void> {
  const user = userRef(uid);
  const [listsDeleted, person] = await Promise.all([
    user.collection("lists").count().get().then((lists) => lists.data().count),
    user.get().then((account) => account.get("person")),
  ]);
  await getFirestore().recursiveDelete(user);
  const [usageRowsAnonymized, tracesAnonymized] = await Promise.all([
    bestEffort("anonymizeUsage", uid, anonymizeUsage(uid)),
    bestEffort("anonymizeTraces", uid, anonymizeTraces(uid)),
    bestEffort("deleteOwn", uid, deleteOwn(uid, person)),
  ]);
  if (login) {
    await getAuth().deleteUser(uid).catch((err) => {
      if (err?.code !== "auth/user-not-found") throw err;
    });
  }
  // A call that was still under way may have counted itself, and made these documents again.
  await bestEffort("second deleteUserData", uid, deleteDocuments(uid, person));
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
 * For the end of a call that takes seconds: if the account was deleted in the meantime, what the call
 * has recorded since is unlinked from it too. The call has made users/{uid} itself, so it's only
 * missing after a deletion. `root` is the call's trace, if that says who called. Never throws.
 */
export async function unlinkIfDeleted(uid: string, root?: Span): Promise<void> {
  if (uid === SYSTEM_UID) return; // nobody's account, so it can't have been deleted
  try {
    if ((await userRef(uid).get()).exists) return;
    root?.setAttribute(A.USER_ID, DELETED_UID);
    await Promise.all([anonymizeUsage(uid), deleteTokenMonths(uid)]); // tokens.ts never makes a purse again
  } catch (err) {
    logger.error("unlinkIfDeleted failed", { err: String(err) });
  }
}

/** If someone has used a free day, their iPhone says so from now on, because soon nothing else will (phoneMark.ts). Never throws. */
async function markPhoneIfUsed(uid: string, body: any): Promise<void> {
  if (!body?.device_token) return; // an older app
  try {
    const copy = readAppTransaction(body.app_transaction);
    if ((await userRef(uid).get()).get("usedDays")?.length) await markPhone(copy, body.device_token);
  } catch (err) {
    logger.error("the iPhone wasn't marked", { uid, err: String(err) });
  }
}

/**
 * POST { deleteLogin?: boolean, app_transaction?, device_token?, journey? }. The app from before December 24, 2026
 * doesn't send the first: it deletes the login itself right after, and would be stuck if it were gone
 * already. It doesn't send an App Check token here either, so this never asks for one. The sign-in token
 * is enough to be sure that it's someone's own account. The journey isn't tied to the account, so nothing here
 * writes down that the two belong together.
 */
export async function deleteUserData(req: Request, res: Response): Promise<void> {
  if (req.method !== "POST") { res.status(405).json({ error: "Use POST" }); return; }
  try {
    const uid = await requireUser(req);
    await markPhoneIfUsed(uid, req.body);
    await deleteJourney(req.body?.journey);
    await deleteAccount(uid, { login: req.body?.deleteLogin === true });
    res.json({ ok: true });
  } catch (err) {
    sendError(res, err);
  }
}

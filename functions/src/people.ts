// One person, several accounts. Someone who signs out goes on as a new guest, and a second phone starts
// with a guest too. Each of them would have a free trial and a month's tokens of its own.
//
//   POST /appStoreAccount { app_transaction, device_token? }  -> { ok: true }
//
// So the app sends what the App Store signed for it (appStore.ts). All accounts that come with the same
// Apple account get the same `person` in users/{uid}. From then on they share
//   - the free days. Each account has all of them in its usedDays, where the app and the console read them.
//   - the month's tokens. Each account still counts its own, and the limit is for all of them (tokens.ts).
//   - the limit of its own that an admin gave one of them.
//
// That is settled once. When someone else signs in to the App Store on the phone, the account stays with the
// person it belongs to. An account that never says so is on its own, as it was before: the App Store doesn't
// always answer, and nobody should be locked out for that.
//
// Privacy: Apple's ID isn't kept, only a hash of it, and that goes when the account is deleted. The call
// isn't traced. Someone who has deleted all of their accounts is only known by a mark on their iPhone, which
// says that the free days are used (phoneMark.ts).

import { createHash } from "crypto";
import type { Request } from "firebase-functions/v2/https";
import type { Response } from "express";
import * as logger from "firebase-functions/logger";
import { getFirestore } from "firebase-admin/firestore";
import { deleteDocuments } from "./account";
import { readAppTransaction, type AppStoreAccount } from "./appStore";
import { recordAudit } from "./audit";
import { accountExists, HttpError, sendError } from "./auth";
import { authenticate } from "./gate";
import { ALL_DAYS_USED, countCall, othersOf, usedDaysOf, type UserDoc } from "./metering";
import { whoHadFreeDays, type HadFreeDays } from "./phoneMark";
import { monthRef, userRef } from "./tokens";

/** The same for everything that comes with this Apple account. Someone in Apple's test environment is somebody else. */
const personOf = ({ id, environment }: AppStoreAccount) => createHash("sha256").update(`${environment}/${id}`).digest("hex");

/** Makes an account one of a person's, unless it belongs to someone already. True if they had their free days before. */
export async function join(uid: string, person: string, had: HadFreeDays = "nobody"): Promise<boolean> {
  return getFirestore().runTransaction(async (tx) => {
    const [account, month] = await tx.getAll(userRef(uid), monthRef(uid));
    const own: UserDoc = account.data() ?? {};
    if (own.person || !account.exists) return false; // countCall made the document, so without one the account was just deleted
    const others = await othersOf(tx, uid, person);
    const theirs = others.map((other) => other.data() as UserDoc);
    // Another account of theirs knows better than the iPhone, also when an admin has given the days back.
    const hadThem = had === "them" && !others.length;
    if (hadThem) theirs.push(ALL_DAYS_USED);
    const limit = [...theirs, own].find((user) => user.tokenLimitUsd !== undefined)?.tokenLimitUsd;
    const shared: UserDoc = { usedDays: usedDaysOf([own, ...theirs]), ...(limit !== undefined && { tokenLimitUsd: limit }) };
    tx.set(account.ref, { person, ...shared, ...(had === "someone else" && { isUsedPhone: true }) }, { merge: true });
    if (month.exists) tx.update(month.ref, { person });
    for (const other of others) tx.update(other.ref, { ...shared });
    return hadThem;
  });
}

/**
 * A phone can go on for up to an hour with an account that was deleted on another one. With this call the account
 * would come back for good, as one of the person's, and the mark on their iPhone would count for nothing.
 * The app gets a new sign-in token when it reads this error, and learns that way that the account is gone.
 */
async function refuseDeleted(uid: string): Promise<void> {
  if (await accountExists(uid)) return;
  await deleteDocuments(uid);
  throw new HttpError(401, "invalid_token", "This account was deleted");
}

export async function appStoreAccount(req: Request, res: Response): Promise<void> {
  if (req.method !== "POST") { res.status(405).json({ error: "Use POST" }); return; }
  try {
    const uid = await authenticate(req, null);
    const copy = readAppTransaction(req.body?.app_transaction);
    await refuseDeleted(uid);
    await countCall(uid, "app_store_account");
    const hadThem = await join(uid, personOf(copy), await whoHadFreeDays(copy, req.body?.device_token));
    await refuseDeleted(uid); // it can have been deleted since, and what this wrote may have come after that
    if (hadThem) await recordAudit({ action: "trial.deny", actor: { type: "system", id: "backend" }, targetUid: uid, source: "backend" });
    res.json({ ok: true });
  } catch (err) {
    if (err instanceof HttpError && err.status === 400) logger.warn("app transaction refused", { why: err.message });
    sendError(res, err);
  }
}

// Who is calling, and is it really our app?
//
// Every call from the app carries two tokens:
//
//   Authorization: Bearer <Firebase ID token>   who it is. Guests have one too, so every request
//                                               belongs to a uid and its limits (metering.ts).
//   X-Firebase-AppCheck: <App Check token>      that it comes from our app on a real iPhone (Apple's
//                                               App Attest), not from a script.
//
// Until APP_CHECK=enforce is set in functions/.env, requests without a good App Check token are let
// in, but only half of the money can go to them (gate.ts). Turn it on once the traces (wg.app_check)
// show "valid" for the builds people use; before that it would lock them out.

import { setTimeout as wait } from "node:timers/promises";
import type { Request } from "firebase-functions/v2/https";
import * as logger from "firebase-functions/logger";
import { getAuth } from "firebase-admin/auth";
import { getAppCheck } from "firebase-admin/app-check";

export class HttpError extends Error {
  constructor(public status: number, public code: string, message?: string) {
    super(message ?? code);
  }
}

/** True for something shaped like a Firebase uid, so it's safe to use as a document name. */
export function isUid(value: unknown): value is string {
  return typeof value === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(value);
}

/** Extracts and verifies the Firebase ID token; returns the caller's uid. */
export async function requireUser(req: Request): Promise<string> {
  const header = req.get("Authorization") ?? "";
  const match = header.match(/^Bearer (.+)$/i);
  if (!match) {
    throw new HttpError(401, "missing_token", "Authorization bearer token required");
  }
  try {
    const decoded = await getAuth().verifyIdToken(match[1]);
    return decoded.uid;
  } catch (err) {
    logger.warn("ID token verification failed", { err: String(err) });
    throw new HttpError(401, "invalid_token", "Invalid or expired token");
  }
}

/** False once the account is deleted. The sign-in token that a phone has then stays good for up to an hour. */
export const accountExists = (uid: string): Promise<boolean> =>
  getAuth().getUser(uid).then(() => true, (err) => {
    if (err?.code === "auth/user-not-found") return false;
    throw err;
  });

export type AppCheck = "valid" | "missing" | "invalid";
/** The check needs Google's keys, which change now and then. When they don't come, the real app must not have to wait. */
const APP_CHECK_MS = 2_000;

/** Verifies the App Check token. Refuses anything but "valid" when APP_CHECK=enforce. */
export async function checkApp(req: Request): Promise<AppCheck> {
  const token = req.get("X-Firebase-AppCheck");
  const result: AppCheck = !token
    ? "missing"
    : await Promise.race([
      getAppCheck().verifyToken(token).then(() => "valid" as const, () => "invalid" as const),
      wait(APP_CHECK_MS, "invalid" as const, { ref: false }),
    ]);
  if (result !== "valid" && process.env.APP_CHECK === "enforce") {
    throw new HttpError(401, `${result}_app_check`, "This request didn't come from the World Guide app");
  }
  return result;
}

/** Writes an HttpError (or a generic 500) to an Express-style response as JSON. */
export function sendError(res: { status: (n: number) => { json: (b: object) => void } }, err: unknown): void {
  if (err instanceof HttpError) {
    res.status(err.status).json({ error: err.code, message: err.message });
  } else {
    logger.error("unhandled error", err as Error);
    res.status(500).json({ error: "internal" });
  }
}

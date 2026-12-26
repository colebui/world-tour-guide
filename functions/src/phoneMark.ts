// Has this iPhone had its free days already?
//
// When an account is deleted, what said whose it was is gone too (people.ts). Whoever opens the app next on that
// iPhone would be somebody new, with five new free days, and so on after every deletion. For this, Apple keeps two
// marks for each iPhone, yes or no, that only the developer of its apps can set and read (DeviceCheck). They outlast
// deleting the app and erasing the iPhone. We use the first one:
//   - The iPhone gets it when an account is deleted that has used a free day (account.ts).
//   - A new guest on an iPhone that has it gets no free days (people.ts).
//
// An iPhone can have a new owner, and the mark doesn't say so. The App Store does: it signs when an Apple account
// first got the app. If that was after the iPhone was marked, it's somebody else, who gets their free days.
//
// The app sends a token that stands for the iPhone. Only Apple can read it, and it isn't kept or logged. Nobody is
// stopped by anything that goes wrong here: the account is deleted all the same, and a guest has their free days.
//
// It needs a key from Apple (.env.example), and does nothing without one. In Apple's test environment, no iPhone is
// marked and no mark counts, because testers and Apple's own reviewers may want to start over. Apple is asked there
// all the same, so that a key that doesn't work shows in the log before the App Store needs it.
// https://developer.apple.com/documentation/devicecheck/accessing-and-modifying-per-device-data

import { randomUUID, sign } from "crypto";
import * as logger from "firebase-functions/logger";
import type { AppStoreAccount } from "./appStore";
import { DEVICECHECK_KEY } from "./secrets";

/** Who we are to Apple. The same as in the Xcode project. */
const TEAM_ID = "S6MHP2LH57";

const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url");

/** Shows Apple that a request is ours: a JWT, signed with our key. */
function pass(key: string): string {
  const text = `${encode({ alg: "ES256", kid: process.env.DEVICECHECK_KEY_ID })}.${encode({ iss: TEAM_ID, iat: Math.floor(Date.now() / 1_000) })}`;
  return `${text}.${sign("sha256", Buffer.from(text), { key, dsaEncoding: "ieee-p1363" }).toString("base64url")}`;
}

interface Marks { bit0?: boolean; /** The month in which one of them changed last, "2026-12". */ last_update_time?: string }

/** Asks Apple about an iPhone, or to mark it. Empty when there are no marks, or no answer. Never throws. */
async function askApple(what: "query_two_bits" | "update_two_bits", phone: unknown, marks: Marks = {}): Promise<Marks> {
  if (!DEVICECHECK_KEY || typeof phone !== "string" || !phone) return {}; // an older app sends none
  try {
    const res = await fetch(`https://api.devicecheck.apple.com/v1/${what}`, {
      method: "POST",
      headers: { Authorization: `Bearer ${pass(DEVICECHECK_KEY.value())}`, "Content-Type": "application/json" },
      body: JSON.stringify({ device_token: phone, transaction_id: randomUUID(), timestamp: Date.now(), ...marks }),
      signal: AbortSignal.timeout(5_000),
    });
    const answer = await res.text();
    if (!res.ok) throw new Error(`${res.status} ${answer.slice(0, 200)}`);
    return answer.startsWith("{") ? JSON.parse(answer) : {}; // "Bit State Not Found" for an iPhone that never had one
  } catch (err) {
    logger.error("Apple didn't answer about an iPhone's mark", { what, err: String(err) });
    return {};
  }
}

/** Marks an iPhone as one that has had its free days. Never throws. */
export async function markPhone({ environment }: AppStoreAccount, phone: unknown): Promise<void> {
  if (environment === "Production") await askApple("update_two_bits", phone, { bit0: true });
}

/** Who had free days on an iPhone before, with an account that is deleted now. "them" is whoever has the Apple account. */
export type HadFreeDays = "nobody" | "them" | "someone else";

/** Never throws. */
export async function whoHadFreeDays({ environment, firstDownload }: AppStoreAccount, phone: unknown): Promise<HadFreeDays> {
  const { bit0, last_update_time: month } = await askApple("query_two_bits", phone);
  if (!bit0 || environment !== "Production") return "nobody";
  const marked = new Date(`${month}`);
  const latest = Date.UTC(marked.getUTCFullYear(), marked.getUTCMonth() + 1); // Apple doesn't say the day
  return firstDownload < latest ? "them" : "someone else";
}

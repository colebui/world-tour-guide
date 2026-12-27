// The admin console's view of the risk score (score.ts). adminApi (../admin.ts) checks the key and hands these over:
//
//   GET  /risk         everyone who asked for a guide or a plan in the last four weeks, latest first. Until there are rules,
//                      nobody -> { accounts: [{ uid, seenAt, score, level, reasons, highest }], rules, nextCursor: null }
//   POST /risk/rules   body { actor: { id, email? }, rules, reason? } -> { ok }. What each sign gives, see Rules in score.ts

import type { Request } from "firebase-functions/v2/https";
import * as logger from "firebase-functions/logger";
import { getAuth, type UserRecord } from "firebase-admin/auth";
import { getFirestore } from "firebase-admin/firestore";
import { adminOf, recordAudit } from "../audit";
import { HttpError } from "../auth";
import { isSubscribed, type UserDoc } from "../metering";
import { dateOf, userRef } from "../tokens";
import { highestScore, KINDS, lookAtAll, scoreOn, SIGN_NAMES, type Account, type Rules } from "./score";
import { RISK_COLLECTION, type Signs } from "./signs";

const rulesRef = () => getFirestore().doc("settings/risk");
/** Enough for now. The console reads all of them on every sync. */
const MOST_ACCOUNTS = 2_000;

/** What people signed in with. Firebase looks up 100 at a time. */
async function signInsOf(uids: string[]): Promise<Map<string, UserRecord>> {
  const hundreds = Array.from({ length: Math.ceil(uids.length / 100) }, (_, i) => uids.slice(100 * i, 100 * (i + 1)));
  const found = await Promise.all(hundreds.map((some) => getAuth().getUsers(some.map((uid) => ({ uid })))));
  return new Map(found.flatMap(({ users }) => users).map((user) => [user.uid, user]));
}

async function listRisks() {
  const db = getFirestore();
  const [settings, { docs }] = await Promise.all([
    rulesRef().get(), db.collection(RISK_COLLECTION).orderBy("seenAt", "desc").limit(MOST_ACCOUNTS).get(),
  ]);
  const rules = settings.get("rules") as Rules | undefined;
  if (!rules || !docs.length) return { accounts: [], rules: rules ?? null, nextCursor: null };

  const uids = docs.map((doc) => doc.id);
  const all = docs.map((doc) => doc.data() as Signs);
  const [profiles, signIns] = await Promise.all([db.getAll(...uids.map(userRef)), signInsOf(uids)]);
  const users = profiles.map((profile) => (profile.data() ?? {}) as UserDoc);
  /** When the accounts of each person were made. */
  const accountsOf = new Map<string, number[]>();
  for (const { person, createdAt } of users) {
    if (person && createdAt) accountsOf.set(person, [...(accountsOf.get(person) ?? []), createdAt.toMillis()]);
  }

  const everyone = lookAtAll(all);
  const accounts = uids.map((uid, i) => {
    const { person, createdAt, subscription, isUsedPhone = false } = users[i];
    const signIn = signIns.get(uid);
    const account: Account = {
      signs: all[i],
      madeAt: createdAt?.toMillis() ?? null,
      accountsMadeAt: accountsOf.get(person ?? "") ?? [],
      isUsedPhone,
      email: signIn?.email ?? null,
      hasAppleSignIn: signIn?.providerData.some(({ providerId }) => providerId === "apple.com") ?? false,
      payingSince: isSubscribed(users[i]) ? subscription?.activeSince?.toMillis() ?? Date.now() : null,
    };
    return {
      uid, seenAt: all[i].seenAt.toDate().toISOString(),
      ...scoreOn(dateOf(), account, everyone, rules), highest: highestScore(account, everyone, rules),
    };
  });
  return { accounts, rules, nextCursor: null };
}

/** Reads the rules from a request. Throws 400 when they make no sense. */
export function parseRules(value: any): Rules {
  const { points, most, levels, blockNeeds } = value ?? {};
  const isNumber = (n: unknown) => typeof n === "number" && Number.isFinite(n) && Math.abs(n) <= 100;
  const isMap = (map: unknown, isKey: (key: string) => boolean, isValue: (value: unknown) => boolean) =>
    typeof map === "object" && map !== null && Object.entries(map).every(([key, value]) => isKey(key) && isValue(value));
  const isSteps = (steps: unknown) => isMap(steps, (from) => Number(from) > 0, isNumber);
  const { check, block, review } = levels ?? {};
  const makesSense =
    isMap(points, (sign) => (SIGN_NAMES as string[]).includes(sign), isSteps) &&
    isMap(most, (kind) => (KINDS as string[]).includes(kind), isNumber) &&
    [check, block, review, blockNeeds].every(isNumber) && 0 < check && check < block && block < review;
  if (!makesSense) throw new HttpError(400, "bad_request", "body.rules must have points, most, levels and blockNeeds, see risk/score.ts");
  return { points, most, levels: { check, block, review }, blockNeeds };
}

async function setRules(req: Request) {
  const actor = adminOf(req);
  const rules = parseRules(req.body.rules);
  await rulesRef().set({ rules });
  const { reason } = req.body;
  await recordAudit({ action: "risk.rules", actor, source: "admin_api", details: { rules, reason: typeof reason === "string" ? reason.slice(0, 500) : null } });
  logger.info("risk rules changed via admin api", { by: actor.id });
  return { ok: true };
}

/** Answers a path about the risk score, or returns null when the path isn't one of them. */
export async function riskAdmin(req: Request, path: string): Promise<object | null> {
  if (req.method === "GET" && path === "/risk") return listRisks();
  if (req.method === "POST" && path === "/risk/rules") return setRules(req);
  return null;
}

// What the app and the admin console can ask about tokens (tokens.ts).
//
// The app, for Settings (a route in api.ts):
//   POST /tokens   -> { used, limit, resets_at, prices: { guide: 17, ... }, used_for: { guide: { times, tokens }, ... } }
//
// The console. adminApi (admin.ts) checks the key and hands these paths over:
//   GET  /tokens?cursor=&limit=     everyone's months, by id -> { months, nextCursor }
//   GET  /token-prices              -> { version, usdPerToken, limit: { tokens, usd }, actions }
//   POST /users/{uid}/token-limit   body { actor: { id, email? }, limitUsd, reason? } -> { ok, limitUsd, previousLimitUsd }
//                                   `limitUsd: null` gives them the usual limit again
//
// A cursor is the last id returned, such as "2026-12_{uid}". A month alone works too: with "2026-11" the
// list starts with the first one of November.

import type { Request } from "firebase-functions/v2/https";
import * as logger from "firebase-functions/logger";
import { FieldValue, getFirestore } from "firebase-admin/firestore";
import { adminOf, recordAudit } from "./audit";
import { HttpError, sendError } from "./auth";
import { authenticate, withinCap } from "./gate";
import { othersOf, type UserDoc } from "./metering";
import {
  dateOf, limitOf, MONTHS_COLLECTION, monthRef, monthsOfOthers, PRICES, startsOver, TOKEN_PRICES_VERSION, TOKEN_USD, tokensFor, usedOf, userRef,
  type Action, type TokenMonth, type Use,
} from "./tokens";
import type { Handler } from "./tracing";
import { pageById } from "./trending/admin";

const ACTIONS = Object.keys(PRICES) as Action[];
/** Costs are added up as fractions, which leaves a tail such as 0.30000000000000004. */
const rounded = (usd = 0) => Math.round(usd * 1e6) / 1e6;

// ---- The app -----------------------------------------------------------------------------------

/** What Settings shows someone about their month: their own, and those of their other accounts. Pure; tested. */
export function balanceOf(user: UserDoc, months: readonly TokenMonth[], now = Date.now()) {
  const usedFor: Partial<Record<Action, { times: number; tokens: number }>> = {};
  for (const [action, use] of months.flatMap((month) => Object.entries(month.actions ?? {}) as [Action, Use][])) {
    if (!use.tokens) continue;
    const sum = (usedFor[action] ??= { times: 0, tokens: 0 });
    sum.times += use.new;
    sum.tokens += use.tokens;
  }
  return {
    used: months.reduce((sum, month) => sum + usedOf(month), 0),
    limit: limitOf(user),
    resets_at: startsOver(now).toISOString(),
    prices: Object.fromEntries(ACTIONS.map((action) => [action, tokensFor(action)])),
    used_for: usedFor,
  };
}

export const tokens: Handler = async (req, res, root) => {
  if (req.method !== "POST") { res.status(405).json({ error: "Use POST" }); return; }
  try {
    const uid = await authenticate(req, root);
    const [user, months] = await withinCap(uid, "tokens", async () => {
      const [user, own] = await getFirestore().getAll(userRef(uid), monthRef(uid));
      const data: UserDoc = user.data() ?? {};
      return [data, [own.data() ?? {}, ...(await monthsOfOthers(own.ref, data))]] as const;
    });
    res.json(balanceOf(user, months));
  } catch (err) {
    sendError(res, err);
  }
};

// ---- The admin console -------------------------------------------------------------------------

/** A month as the console stores it. Pure; tested. */
export function tokenMonthRow(m: TokenMonth) {
  const use = ({ costUsd, savedUsd, ...counts }: Use): Use => ({ ...counts, costUsd: rounded(costUsd), savedUsd: rounded(savedUsd) });
  return {
    uid: m.uid, month: m.month, used: usedOf(m), limit: m.limit, costUsd: rounded(m.costUsd), savedUsd: rounded(m.savedUsd),
    limitReachedAt: m.limitReachedAt?.toDate().toISOString() ?? null,
    updatedAt: m.updatedAt?.toDate().toISOString() ?? `${m.month}-01T00:00:00.000Z`,
    days: m.days ?? {},
    actions: Object.fromEntries(Object.entries(m.actions ?? {}).map(([action, amounts]) => [action, use(amounts)])),
  };
}

async function listMonths(req: Request, limit: number) {
  const { rows, nextCursor } = await pageById<TokenMonth>(MONTHS_COLLECTION, req, limit);
  // Nobody looks at a limit before a free call to Google, so a month with nothing else doesn't have it.
  const without = rows.filter((month) => month.limit === undefined);
  const users = without.length ? await getFirestore().getAll(...without.map((month) => userRef(month.uid!))) : [];
  without.forEach((month, i) => { month.limit = limitOf(users[i].data() ?? {}); });
  return { months: rows.map(tokenMonthRow), nextCursor };
}

const listPrices = () => ({
  version: TOKEN_PRICES_VERSION,
  usdPerToken: TOKEN_USD,
  limit: { tokens: limitOf({}), usd: rounded(limitOf({}) * TOKEN_USD) },
  actions: ACTIONS.map((action) => ({ action, ...PRICES[action], usd: rounded(PRICES[action].usd), tokens: tokensFor(action) })),
});

/** The most an admin can give one person, so that a typing mistake can't become expensive. */
const MAX_LIMIT_USD = 1_000;

async function setLimit(uid: string, req: Request) {
  const actor = adminOf(req);
  const { limitUsd, reason } = req.body;
  if (limitUsd !== null && !(typeof limitUsd === "number" && limitUsd >= 0 && limitUsd <= MAX_LIMIT_USD)) {
    throw new HttpError(400, "bad_request", `body.limitUsd must be 0 to ${MAX_LIMIT_USD}, or null for the usual limit`);
  }
  const previousLimitUsd = await getFirestore().runTransaction(async (tx) => {
    const user = await tx.get(userRef(uid));
    if (!user.exists) throw new HttpError(404, "user_not_found", "No users doc for that uid");
    const { person, tokenLimitUsd = null } = user.data() as UserDoc;
    const limit = limitOf({ tokenLimitUsd: limitUsd ?? undefined });
    // It's the person's limit, so it holds for all of their accounts.
    for (const { id, ref } of [user, ...(await othersOf(tx, uid, person))]) {
      tx.update(ref, { tokenLimitUsd: limitUsd ?? FieldValue.delete() });
      // The console reads the limit from the month, also of someone who has none yet.
      const month: TokenMonth = { uid: id, month: dateOf().slice(0, 7), limit, limitReachedAt: null };
      tx.set(monthRef(id), month, { merge: true });
    }
    return tokenLimitUsd;
  });
  await recordAudit({
    action: "tokens.limit", actor, targetUid: uid, source: "admin_api",
    details: { limitUsd, previousLimitUsd, reason: typeof reason === "string" ? reason.slice(0, 500) : null },
  });
  logger.info("token limit changed via admin api", { uid, by: actor.id });
  return { ok: true, limitUsd, previousLimitUsd };
}

/** Answers a path about tokens, or returns null when the path isn't one of them. */
export async function tokenAdmin(req: Request, path: string, limit: number): Promise<object | null> {
  if (req.method === "GET" && path === "/tokens") return listMonths(req, limit);
  if (req.method === "GET" && path === "/token-prices") return listPrices();
  const person = path.match(/^\/users\/([A-Za-z0-9_-]{1,128})\/token-limit$/);
  if (req.method === "POST" && person) return setLimit(person[1], req);
  return null;
}

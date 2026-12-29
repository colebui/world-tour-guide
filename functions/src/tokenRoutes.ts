// What the app and the admin console can ask about tokens (tokens.ts).
//
// The app, for Settings and the page with the plans (a route in api.ts):
//   POST /tokens   -> { used, limit, resets_at, extra, used_for: { guide: { times, tokens }, ... }, prices: { guide: 17, ... },
//                       plans: { "worldguide.plus.monthly": 400, ... }, packs: { "worldguide.tokens.200": 200, ... } }
//                     The last two are what there is to buy in the App Store, and how many tokens come with it
//
// The console. adminApi (admin.ts) checks the key and hands these paths over:
//   GET  /tokens?cursor=&limit=     what everyone used in each month, by id -> { months, nextCursor }
//   GET  /token-prices              -> { version, usdPerToken, startTokens, actions, plans, packs }
//   POST /users/{uid}/token-limit   body { actor: { id, email? }, limitUsd, reason? } -> { ok, limitUsd, previousLimitUsd }
//                                   It takes the place of their plan's tokens. `limitUsd: null` gives them those again
//
// What everyone has left comes with GET /users (admin.ts).
//
// A cursor is the last id returned, such as "2026-12_{uid}". A month alone works too: with "2026-11" the
// list starts with the first one of November.

import type { Request } from "firebase-functions/v2/https";
import * as logger from "firebase-functions/logger";
import { FieldValue, getFirestore } from "firebase-admin/firestore";
import { adminOf, recordAudit } from "./audit";
import { HttpError, sendError } from "./auth";
import { authenticate, withinCap } from "./gate";
import { othersOf, readUser, userRef, type UserDoc } from "./metering";
import { PACKS, PLANS, START_TOKENS, SUBSCRIPTIONS, TOKEN_USD } from "./plans";
import { readPurses, usedOf, type Balance, type Purse } from "./purses";
import { MONTHS_COLLECTION, PRICES, TOKEN_PRICES_VERSION, tokensFor, type Action, type TokenMonth, type Use } from "./tokens";
import type { Handler } from "./tracing";
import { pageById } from "./trending/admin";

const ACTIONS = Object.keys(PRICES) as Action[];
/** Costs are added up as fractions, which leaves a tail such as 0.30000000000000004. */
const rounded = (usd = 0) => Math.round(usd * 1e6) / 1e6;

// ---- The app -----------------------------------------------------------------------------------

/** What the app shows someone about their tokens. `extra` are those that never run out. Pure; tested. */
export function tokensReply({ allowance, used, extra }: Balance, { actions = {} }: Purse) {
  return {
    used,
    limit: allowance.tokens,
    resets_at: allowance.endsAt.toISOString(),
    extra,
    used_for: Object.fromEntries(Object.entries(actions).filter(([, use]) => use.tokens)),
    prices: Object.fromEntries(ACTIONS.map((action) => [action, tokensFor(action)])),
    plans: Object.fromEntries(Object.entries(SUBSCRIPTIONS).map(([product, plan]) => [product, PLANS[plan].tokens])),
    packs: Object.fromEntries(Object.entries(PACKS).map(([product, { tokens }]) => [product, tokens])),
  };
}

export const tokens: Handler = async (req, res, root) => {
  if (req.method !== "POST") { res.status(405).json({ error: "Use POST" }); return; }
  try {
    const uid = await authenticate(req, root);
    const { balance, docs } = await withinCap(uid, "tokens", async () => readPurses(uid, await readUser(uid)));
    res.json(tokensReply(balance, docs[0]));
  } catch (err) {
    sendError(res, err);
  }
};

// ---- The admin console -------------------------------------------------------------------------

/** A month as the console stores it. Pure; tested. */
export function tokenMonthRow(m: TokenMonth) {
  const use = ({ costUsd, savedUsd, ...counts }: Use): Use => ({ ...counts, costUsd: rounded(costUsd), savedUsd: rounded(savedUsd) });
  return {
    uid: m.uid, month: m.month, used: usedOf(m), costUsd: rounded(m.costUsd), savedUsd: rounded(m.savedUsd),
    limitReachedAt: m.limitReachedAt?.toDate().toISOString() ?? null,
    updatedAt: m.updatedAt?.toDate().toISOString() ?? `${m.month}-01T00:00:00.000Z`,
    days: m.days ?? {},
    actions: Object.fromEntries(Object.entries(m.actions ?? {}).map(([action, amounts]) => [action, use(amounts)])),
  };
}

async function listMonths(req: Request, limit: number) {
  const { rows, nextCursor } = await pageById<TokenMonth>(MONTHS_COLLECTION, req, limit);
  return { months: rows.map(tokenMonthRow), nextCursor };
}

/** Where someone stands, as the console stores it. Pure; tested. */
export const balanceRow = ({ allowance: { plan, tokens, endsAt }, used, extra }: Balance) => ({ plan, used, limit: tokens, extra, resetsAt: endsAt.toISOString() });

const listPrices = () => ({
  version: TOKEN_PRICES_VERSION,
  usdPerToken: TOKEN_USD,
  startTokens: START_TOKENS,
  actions: ACTIONS.map((action) => ({ action, ...PRICES[action], usd: rounded(PRICES[action].usd), tokens: tokensFor(action) })),
  plans: Object.entries(PLANS).map(([plan, offer]) => ({ plan, ...offer })),
  packs: Object.entries(PACKS).map(([product, offer]) => ({ product, ...offer })),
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
    // It's the person's limit, so it holds for all of their accounts.
    for (const { ref } of [user, ...(await othersOf(tx, uid, person))]) tx.update(ref, { tokenLimitUsd: limitUsd ?? FieldValue.delete() });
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

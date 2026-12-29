// Read/admin API for the separate admin console (Next.js + Postgres).
//
// The console PULLS from here on a schedule and upserts into its own database, so the backend
// never needs to know where the console runs. Every call must send
//   Authorization: Bearer <ADMIN_API_KEY>
// where ADMIN_API_KEY is a Functions secret:  firebase functions:secrets:set ADMIN_API_KEY
//
// Routes (paths are relative to the function URL):
//   GET  /usage?cursor=&limit=          usage_events, oldest first      -> { events, nextCursor }
//   GET  /audit?cursor=&limit=          audit_log, oldest first         -> { events, nextCursor }
//   GET  /users?cursor=&limit=          users + Auth profile + tokens   -> { users, nextCursor }
//   GET  /traces?cursor=&limit=         OpenTelemetry traces, oldest first -> { events, nextCursor }
//   GET  /timings?cursor=&limit=        how long things took on phones, oldest first -> { events, nextCursor }
//   GET  /journeys?cursor=&limit=       what people do in the app, step by step, oldest first -> { events, nextCursor }
//   GET  /alert-stats?cursor=&limit=    Walk mode's anonymous daily totals, oldest first -> { days, nextCursor }
//   GET  /budget                        spent and allowed today and this month -> { date, ai, google }
//   GET  /jobs?cursor=&limit=           collector runs, oldest first    -> { events, nextCursor }
//   GET  /hot, GET /local-events, POST /local-events/{id}/hide   see trending/admin.ts
//   GET  /tokens, GET /token-prices, POST /users/{uid}/token-limit   see tokenRoutes.ts
//   GET  /risk, POST /risk/rules        see risk/admin.ts
//   POST /guides/prepare                save texts that a batch wrote, see prepared.ts
//   GET  /guides/batches, POST /guides/batches   what each batch made and cost, see prepared.ts
//   POST /guides/find, POST /guides     write a guide before anyone asks for it, see writeAhead.ts
//   POST /users/{uid}/reset-trial       body { actor: { id, email? }, reason? } -> { ok, previousUsedDays }
//
// Paging: pass back `nextCursor` until it is null. Re-reading with an old cursor is safe because
// every event has a stable `id`. Full reference: docs/usage-and-audit.md

import { createHash, timingSafeEqual } from "crypto";
import { onRequest } from "firebase-functions/v2/https";
import type { HttpsOptions, Request } from "firebase-functions/v2/https";
import { defineSecret } from "firebase-functions/params";
import * as logger from "firebase-functions/logger";
import { getFirestore, FieldPath, Timestamp } from "firebase-admin/firestore";
import { getAuth } from "firebase-admin/auth";
import { AUDIT_COLLECTION, recordAudit } from "./audit";
import { HttpError, isUid, sendError } from "./auth";
import { budgetStatus } from "./budget";
import { isSubscribed, othersOf, userRef, type UserDoc } from "./metering";
import { pursesFrom, pursesOf, startAgain } from "./purses";
import { riskAdmin } from "./risk/admin";
import { APP_SECRETS } from "./secrets";
import { USAGE_COLLECTION } from "./usage";
import { JOURNEYS_COLLECTION } from "./journeys";
import { TIMINGS_COLLECTION } from "./timings";
import { TRACES_COLLECTION } from "./tracing";
import { ALERT_STATS_COLLECTION, toAlertDay } from "./walk";
import { balanceRow, tokenAdmin } from "./tokenRoutes";
import { trendingAdmin } from "./trending/admin";
import { JOBS_COLLECTION } from "./trending/store";
import { listBatches, saveBatch, savePrepared } from "./prepared";
import { findPlace, writeAhead } from "./writeAhead";

const ADMIN_API_KEY = defineSecret("ADMIN_API_KEY");
const DEFAULT_LIMIT = 200;
const MAX_LIMIT = 500;

// ---- Cursor helpers (exported for tests) ------------------------------------

/** Event cursor: the (occurredAt, id) of the last row returned, at full nanosecond precision. */
export function encodeEventCursor(ts: Timestamp, id: string): string {
  return Buffer.from(JSON.stringify({ s: ts.seconds, n: ts.nanoseconds, id })).toString("base64url");
}

export function decodeEventCursor(cursor: string): { ts: Timestamp; id: string } {
  try {
    const { s, n, id } = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8"));
    if (!Number.isInteger(s) || !Number.isInteger(n) || typeof id !== "string") throw new Error("shape");
    return { ts: new Timestamp(s, n), id };
  } catch {
    throw new HttpError(400, "bad_cursor", "cursor is not valid");
  }
}

export function parseLimit(raw: unknown): number {
  const n = Number(raw ?? DEFAULT_LIMIT);
  if (!Number.isFinite(n) || n < 1) return DEFAULT_LIMIT;
  return Math.min(MAX_LIMIT, Math.floor(n));
}

/** Converts Firestore Timestamps in a doc to ISO strings for JSON output. */
export function serialize(doc: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(doc)) {
    out[k] = v instanceof Timestamp ? v.toDate().toISOString() : v;
  }
  return out;
}

/** A day cursor ("YYYY-MM-DD", exclusive), or null to start from the beginning. */
export function parseDayCursor(raw: unknown): string | null {
  if (raw === undefined || raw === "") return null;
  if (typeof raw !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(raw)) {
    throw new HttpError(400, "bad_cursor", "cursor must be a day like 2026-12-24");
  }
  return raw;
}

/** A Firebase uid from the URL. Refuses anything that could point at another document (a decoded "/"). */
export function parseUid(raw: string): string {
  let uid: string;
  try {
    uid = decodeURIComponent(raw);
  } catch {
    throw new HttpError(400, "bad_uid", "uid is not valid");
  }
  if (!isUid(uid)) throw new HttpError(400, "bad_uid", "uid is not valid");
  return uid;
}

// ---- Auth ------------------------------------------------------------------

function requireAdminKey(req: Request): void {
  const expected = ADMIN_API_KEY.value();
  const header = req.get("Authorization") ?? "";
  const given = header.match(/^Bearer (.+)$/i)?.[1] ?? "";
  // Compare fixed-length digests so neither length nor content leaks through timing.
  const a = createHash("sha256").update(given).digest();
  const b = createHash("sha256").update(expected).digest();
  if (!expected || !given || !timingSafeEqual(a, b)) {
    throw new HttpError(401, "unauthorized", "Admin API key required");
  }
}

// ---- Handlers ---------------------------------------------------------------

async function listEvents(collection: string, req: Request) {
  const limit = parseLimit(req.query.limit);
  let q = getFirestore()
    .collection(collection)
    .orderBy("occurredAt")
    .orderBy(FieldPath.documentId())
    .limit(limit);
  if (typeof req.query.cursor === "string" && req.query.cursor) {
    const c = decodeEventCursor(req.query.cursor);
    q = q.startAfter(c.ts, c.id);
  }
  const snap = await q.get();
  const events = snap.docs.map((d) => serialize(d.data()));
  const last = snap.docs[snap.docs.length - 1];
  const nextCursor =
    snap.size === limit && last ? encodeEventCursor(last.get("occurredAt") as Timestamp, last.id) : null;
  return { events, nextCursor };
}

async function listUsers(req: Request) {
  const limit = Math.min(100, parseLimit(req.query.limit)); // getUsers() takes at most 100 ids
  let q = getFirestore().collection("users").orderBy(FieldPath.documentId()).limit(limit);
  if (typeof req.query.cursor === "string" && req.query.cursor) q = q.startAfter(req.query.cursor);
  const snap = await q.get();

  const authUsers = snap.empty
    ? []
    : (await getAuth().getUsers(snap.docs.map((d) => ({ uid: d.id })))).users;
  const byUid = new Map(authUsers.map((u) => [u.uid, u]));

  const refs = snap.docs.map((d) => pursesOf(d.id, d.data()));
  const purses = snap.empty ? [] : await getFirestore().getAll(...refs.flat());

  const users = snap.docs.map((d, i) => {
    const data = d.data();
    const auth = byUid.get(d.id);
    return {
      uid: d.id,
      email: auth?.email ?? null,
      displayName: auth?.displayName ?? null,
      providers: auth?.providerData.map((p) => p.providerId) ?? [],
      isAnonymous: auth ? auth.providerData.length === 0 : null,
      authDeleted: !auth,
      plan: isSubscribed(data) ? "subscriber" : "free",
      tokens: balanceRow(pursesFrom(d.id, data, refs[i], purses.slice(2 * i, 2 * i + 2)).balance),
      usedDays: Array.isArray(data.usedDays) ? data.usedDays : [],
      person: data.person ?? null,
      createdAt: data.createdAt instanceof Timestamp ? data.createdAt.toDate().toISOString() : null,
      lastSignInAt: auth?.metadata.lastSignInTime ? new Date(auth.metadata.lastSignInTime).toISOString() : null,
    };
  });
  const nextCursor = snap.size === limit ? snap.docs[snap.docs.length - 1].id : null;
  return { users, nextCursor };
}

/** Today's row still changes, so the console re-reads the last couple of days on every sync. */
async function listAlertStats(req: Request) {
  const limit = parseLimit(req.query.limit);
  const cursor = parseDayCursor(req.query.cursor);
  let q = getFirestore().collection(ALERT_STATS_COLLECTION).orderBy(FieldPath.documentId()).limit(limit);
  if (cursor) q = q.startAfter(cursor);
  const snap = await q.get();
  const days = snap.docs.map((d) => toAlertDay(d.id, d.data()));
  return { days, nextCursor: snap.size === limit ? days[days.length - 1].day : null };
}

async function resetTrial(uid: string, req: Request) {
  const actor = req.body?.actor;
  if (!actor || typeof actor.id !== "string" || !actor.id) {
    throw new HttpError(400, "actor_required", "body.actor.id is required so the reset is attributable");
  }
  const previousUsedDays = await getFirestore().runTransaction(async (tx): Promise<string[]> => {
    const user = await tx.get(userRef(uid));
    if (!user.exists) throw new HttpError(404, "user_not_found", "No users doc for that uid");
    // The person's other accounts have the same free days.
    const accounts = [user, ...(await othersOf(tx, uid, user.get("person")))];
    const giveTokens = await startAgain(tx, uid, user.data() as UserDoc);
    for (const { ref } of accounts) tx.update(ref, { usedDays: [] });
    giveTokens();
    return user.get("usedDays") ?? [];
  });
  await recordAudit({
    action: "trial.reset",
    actor: { type: "admin", id: actor.id, email: typeof actor.email === "string" ? actor.email : null },
    targetUid: uid,
    source: "admin_api",
    details: { previousUsedDays, reason: typeof req.body?.reason === "string" ? req.body.reason : null },
  });
  logger.info("trial reset via admin api", { uid, by: actor.id });
  return { ok: true, previousUsedDays };
}

const OPTIONS: HttpsOptions = {
  secrets: [ADMIN_API_KEY, ...APP_SECRETS], // the others are for writing guides
  maxInstances: 2,
  timeoutSeconds: 180, // a guide takes up to a minute, longer when a voice has to try again
  memory: "512MiB",
};

export const adminApi = onRequest(OPTIONS, async (req, res) => {
  try {
    requireAdminKey(req);
    const path = req.path.replace(/\/+$/, "") || "/";

    if (req.method === "GET" && path === "/usage") { res.json(await listEvents(USAGE_COLLECTION, req)); return; }
    if (req.method === "GET" && path === "/audit") { res.json(await listEvents(AUDIT_COLLECTION, req)); return; }
    if (req.method === "GET" && path === "/users") { res.json(await listUsers(req)); return; }
    if (req.method === "GET" && path === "/traces") { res.json(await listEvents(TRACES_COLLECTION, req)); return; }
    if (req.method === "GET" && path === "/timings") { res.json(await listEvents(TIMINGS_COLLECTION, req)); return; }
    if (req.method === "GET" && path === "/journeys") { res.json(await listEvents(JOURNEYS_COLLECTION, req)); return; }
    if (req.method === "GET" && path === "/jobs") { res.json(await listEvents(JOBS_COLLECTION, req)); return; }
    const limit = parseLimit(req.query.limit);
    const answer = (await trendingAdmin(req, path, limit)) ?? (await tokenAdmin(req, path, limit)) ?? (await riskAdmin(req, path));
    if (answer) { res.json(answer); return; }

    if (req.method === "GET" && path === "/alert-stats") { res.json(await listAlertStats(req)); return; }
    if (req.method === "GET" && path === "/budget") { res.json(await budgetStatus()); return; }

    if (req.method === "POST" && path === "/guides/find") { res.json(await findPlace(req)); return; }
    if (req.method === "POST" && path === "/guides/prepare") { res.json(await savePrepared(req)); return; }
    if (req.method === "POST" && path === "/guides/batches") { res.json(await saveBatch(req)); return; }
    if (req.method === "GET" && path === "/guides/batches") { res.json({ batches: (await listBatches()).map(serialize), nextCursor: null }); return; }
    if (req.method === "POST" && path === "/guides") { await writeAhead(req, res); return; }

    const reset = path.match(/^\/users\/([^/]+)\/reset-trial$/);
    if (req.method === "POST" && reset) { res.json(await resetTrial(parseUid(reset[1]), req)); return; }

    res.status(404).json({ error: "not_found" });
  } catch (err) {
    sendError(res, err);
  }
});

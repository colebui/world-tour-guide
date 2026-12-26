// The admin console's view of the hot meter and local events. adminApi (../admin.ts) checks the key
// and hands these paths over:
//
//   GET  /hot?cursor=&limit=            scored places, by id             -> { places, nextCursor }
//   GET  /local-events?cursor=&limit=   events and weekly regulars, by id -> { events, nextCursor }
//   POST /local-events/{id}/hide        body { actor: { id, email? }, hidden, reason? } -> { ok, hidden }
//
// GET /jobs is an ordinary event list, so ../admin.ts serves it like /usage.

import type { Request } from "firebase-functions/v2/https";
import * as logger from "firebase-functions/logger";
import { FieldPath, getFirestore, type Timestamp } from "firebase-admin/firestore";
import { recordAudit } from "../audit";
import { HttpError } from "../auth";
import { hiddenEventsAt, isHidden, toHidden } from "./localEvents";
import { EVENTS_COLLECTION, HIDDEN_COLLECTION, HOT_COLLECTION, rebuildCell, type HotPlace, type LocalEvent } from "./store";

const iso = (t: Timestamp) => t.toDate().toISOString();

/** Rows as the console stores them. Pure; tested. */
export function hotPlaceRow(h: HotPlace) {
  return {
    id: h.id, placeId: h.placeId, name: h.name, city: h.city, category: h.category, score: h.score, level: h.level,
    trend: h.trend, reasons: h.reasons, signals: h.signals, sourceName: h.sourceName, sourceUrl: h.sourceUrl,
    computedAt: iso(h.computedAt), firstSeenAt: iso(h.firstSeenAt), expiresAt: iso(h.expiresAt),
  };
}

export function localEventRow(e: LocalEvent) {
  return {
    id: e.id, placeId: e.placeId, placeName: e.placeName, city: e.city, title: e.title, category: e.category,
    recurrence: e.recurrence, timeZone: e.timeZone, source: e.source, sourceName: e.sourceName, sourceUrl: e.sourceUrl,
    confidence: e.confidence, firstSeenAt: iso(e.firstSeenAt), lastVerifiedAt: iso(e.lastVerifiedAt),
    expiresAt: iso(e.expiresAt), hidden: e.hidden,
  };
}

/** One page of a collection in document id order. The cursor is the last id returned. */
export async function pageById<T>(collection: string, req: Request, limit: number): Promise<{ rows: T[]; nextCursor: string | null }> {
  let q = getFirestore().collection(collection).orderBy(FieldPath.documentId()).limit(limit);
  const cursor = req.query.cursor;
  if (typeof cursor === "string" && cursor) {
    if (cursor.includes("/")) throw new HttpError(400, "bad_cursor", "cursor is not valid");
    q = q.startAfter(cursor);
  }
  const snap = await q.get();
  return { rows: snap.docs.map((d) => d.data() as T), nextCursor: snap.size === limit ? snap.docs[snap.docs.length - 1].id : null };
}

async function setHidden(id: string, req: Request) {
  const { actor, hidden, reason } = req.body ?? {};
  if (!actor || typeof actor.id !== "string" || !actor.id) {
    throw new HttpError(400, "actor_required", "body.actor.id is required so the change is attributable");
  }
  if (typeof hidden !== "boolean") throw new HttpError(400, "bad_request", "body.hidden must be true or false");
  const ref = getFirestore().collection(EVENTS_COLLECTION).doc(id);
  const snap = await ref.get();
  if (!snap.exists) throw new HttpError(404, "event_not_found", "No event with that id");
  const event = snap.data() as LocalEvent;
  const marks = getFirestore().collection(HIDDEN_COLLECTION);
  const mark = async () => {
    if (hidden) return marks.doc(id).set(toHidden(event));
    // Also the one that hid it under another name or kind, or the next search would hide it again.
    const about = (await hiddenEventsAt([event.placeId])).filter((h) => isHidden(h, event));
    return Promise.all(about.map((h) => marks.doc(h.id).delete()));
  };
  await Promise.all([ref.update({ hidden }), mark()]);
  await rebuildCell(event.cell); // the app reads the cell copy, so the change has to reach it now
  await recordAudit({
    action: hidden ? "event.hide" : "event.unhide",
    actor: { type: "admin", id: actor.id, email: typeof actor.email === "string" ? actor.email : null },
    source: "admin_api",
    details: { eventId: id, placeId: event.placeId, title: event.title, reason: typeof reason === "string" ? reason.slice(0, 500) : null },
  });
  logger.info("local event visibility changed via admin api", { eventId: id, hidden, by: actor.id });
  return { ok: true, hidden };
}

/** Answers a hot meter or events path, or returns null when the path isn't one of them. */
export async function trendingAdmin(req: Request, path: string, limit: number): Promise<object | null> {
  if (req.method === "GET" && path === "/hot") {
    const { rows, nextCursor } = await pageById<HotPlace>(HOT_COLLECTION, req, limit);
    return { places: rows.map(hotPlaceRow), nextCursor };
  }
  if (req.method === "GET" && path === "/local-events") {
    const { rows, nextCursor } = await pageById<LocalEvent>(EVENTS_COLLECTION, req, limit);
    return { events: rows.map(localEventRow), nextCursor };
  }
  const hide = path.match(/^\/local-events\/([0-9a-f]{24})\/hide$/);
  if (req.method === "POST" && hide) return setHidden(hide[1], req);
  return null;
}

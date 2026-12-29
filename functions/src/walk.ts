// Walk mode's three routes (see api.ts). The phone does the rest: it notices the places, applies the
// person's settings and makes the notifications itself (WorldGuide/Features/Nearby).
//
//   /walkNearby     POST { lat, lng, interests }
//                   -> { places: [{ place_id, name, lat, lng, types, type_label, rating, rating_count,
//                                   open_now, opens_at, closes_at, blurb, notify_worthy, richness }] }
//     Popular places within 1 km, each with the teaser of its guide if there is one. Sights are the ones we know from
//     Wikipedia (knownPlaces.ts), which costs nothing. They have no rating and no hours. One that's gone for good is
//     left out when Wikipedia says so (gonePlaces.ts), but nothing says when one is only closed for a while. Without a
//     guide their richness goes by how long the article is. Only when food or another such kind is chosen, Google is
//     asked for that, in one search. Without tokens for it, it's just the sights.
//     open_now, opens_at and closes_at say whether it's open and when that changes next. All three are
//     null when nobody knows, and closes_at is null for a place that never closes. Places that Google says are
//     closed for months, or haven't opened yet, are left out.
//     The app asks again only after 500 m, and only when an alert could be sent.
//
//   /walkHighlights POST { place_ids: string[] }
//                   -> { highlights: [{ place_id, blurb, notify_worthy, richness }] }
//     The one-line teaser from guides that are already written, so an alert can say something better
//     than "Museum". Places without a guide are left out; nothing is generated, so it costs nothing.
//
//   /walkReport     POST { sessions, minutes_on, sent, opened, muted, ended, settings } -> { ok }
//     Adds one phone's counts to that day's totals in alert_stats/{day}, for the admin console
//     (adminApi GET /alert-stats). No uid, place or location is stored with them.
//
// Privacy: a location, or a list of places near someone, says where they are. So no uid, location or
// place ID goes in these routes' traces or log lines, unlike the guide endpoints: those have timings
// and counts only. The phone rounds the location to about 100 m before it comes here, searchNearby
// does so again before it goes to Google, and nothing keeps it. Google's answer isn't stored either:
// its terms don't allow that. None of these calls spends a free trial day, because walking around
// isn't opening a guide.

import type { Request } from "firebase-functions/v2/https";
import type { Response } from "express";
import * as logger from "firebase-functions/logger";
import { FieldValue, getFirestore, Timestamp, type DocumentData } from "firebase-admin/firestore";
import { sendError, HttpError } from "./auth";
import { prepareBudget } from "./budget";
import { authenticate, lookUp, withinCap } from "./gate";
import { INTERESTS, PLACE_TYPES, WELL_KNOWN_KINDS, type Interest } from "./interests";
import { knownPlacesNear, toFoundPlace } from "./knownPlaces";
import { countCall } from "./metering";
import { isValidPlaceId } from "./placeDetails";
import { parsePoint, RATED, searchNearby, type FoundPlace, type NearbySearch, type Point } from "./places";
import { inSpan } from "./tracing";

export const ALERT_STATS_COLLECTION = "alert_stats";
const MAX_PLACES = 40;
const MAX_BLURB = 160;

// The app's choices (WalkSettings.swift). Anything else in a report is ignored.
export const KINDS = ["favorite", "popular", "hot", "event"] as const;
const DISTANCES = ["near", "medium", "far"] as const;
const FREQUENCIES = ["few", "balanced", "many"] as const;
const AUTO_OFF = ["h1", "h2", "h4", "h8", "never"] as const;

type Counts<K extends string> = Record<K, number>;

/** One day of anonymous totals, as adminApi returns it. */
export interface AlertDay {
  day: string; // UTC, "YYYY-MM-DD"
  updatedAt: string | null;
  usersOn: number;
  sessions: number;
  minutesOn: number;
  sent: Counts<(typeof KINDS)[number]>;
  opened: Counts<(typeof KINDS)[number]>;
  muted: number;
  ended: Counts<"user" | "timer">;
  settings: {
    distance: Counts<(typeof DISTANCES)[number]>;
    frequency: Counts<(typeof FREQUENCIES)[number]>;
    quietHours: Counts<"on" | "off">;
    autoOff: Counts<(typeof AUTO_OFF)[number]>;
    sources: Counts<(typeof KINDS)[number]>;
  };
}

// ---- walkNearby ------------------------------------------------------------------------------

const SEARCH_RADIUS_M = 1_000; // WalkSearchPolicy.radius in the app

const MOST_SIGHTS = 20;

/** What a request asks for: which kinds of sights, and what to search for at Google. */
export function parseWalkSearch(body: unknown): { at: Point; sights: Interest[]; search: NearbySearch | null } {
  const at = parsePoint(body);
  const asked = (body as { interests?: unknown }).interests;
  const chosen = INTERESTS.filter((i) => Array.isArray(asked) && asked.includes(i));
  if (!chosen.length) throw new HttpError(400, "bad_request", "interests must name at least one interest");
  const others = chosen.filter((i) => !WELL_KNOWN_KINDS.includes(i));
  const all = (kind: "types" | "fallback") => [...new Set(others.flatMap((i) => PLACE_TYPES[i][kind]))];
  return {
    at,
    sights: chosen.filter((i) => WELL_KNOWN_KINDS.includes(i)),
    search: others.length ? {
      ...at, radius: SEARCH_RADIUS_M, types: all("types"), fallback: all("fallback"),
      ratings: true, // costs a little more, but the phone needs them to tell a standout from an average place
      hours: true, // so it doesn't send anyone to a closed door
    } : null,
  };
}

export interface NearbyPlace extends Highlight {
  name: string; lat: number; lng: number; types: string[];
  type_label: string | null; rating: number | null; rating_count: number | null;
  open_now: boolean | null; opens_at: string | null; closes_at: string | null;
}

type WalkPlace = FoundPlace & { richness?: number };

/** One entry per place, with what our own guide says about it added to what else is known. The last one counts. Pure; tested. */
export function toNearby(found: WalkPlace[], highlights: Highlight[]): NearbyPlace[] {
  const guides = new Map(highlights.map((h) => [h.place_id, h]));
  const places = new Map(found.map((p) => [p.id, p]));
  return [...places.values()].map((p) => ({
    place_id: p.id, name: p.name, lat: p.lat, lng: p.lng, types: p.types,
    type_label: p.typeLabel, rating: p.rating, rating_count: p.ratingCount,
    open_now: p.hours?.openNow ?? null, opens_at: p.hours?.opensAt ?? null, closes_at: p.hours?.closesAt ?? null,
    blurb: guides.get(p.id)?.blurb ?? null,
    notify_worthy: guides.get(p.id)?.notify_worthy ?? null,
    richness: guides.get(p.id)?.richness ?? p.richness ?? null,
  }));
}

/** The answers that came. When none did, it throws why. Tested. */
export async function whatCame<T>(asked: Promise<T>[]): Promise<T[]> {
  const answers = await Promise.allSettled(asked);
  const came = answers.flatMap((answer) => (answer.status === "fulfilled" ? [answer.value] : []));
  const failed = answers.find((answer) => answer.status === "rejected");
  if (failed && !came.length) throw failed.reason;
  return came;
}

export async function walkNearby(req: Request, res: Response): Promise<void> {
  if (req.method !== "POST") { res.status(405).json({ error: "Use POST" }); return; }
  prepareBudget();
  try {
    const { at, sights, search } = parseWalkSearch(req.body);
    const uid = await authenticate(req, null);
    const asked: Promise<WalkPlace[]>[] = [];
    if (sights.length) {
      asked.push(withinCap(uid, "known_places", async () => {
        const { places } = await knownPlacesNear(uid, at, SEARCH_RADIUS_M, MOST_SIGHTS, sights);
        return places.map((place) => ({ ...toFoundPlace(place), richness: place.richness }));
      }));
    }
    if (search) asked.push(lookUp(req, uid, "walk_nearby", { model: RATED }, (usage) => searchNearby(search, usage, "walk_nearby")));
    const found = (await whatCame(asked)).flat();
    const highlights = await readHighlights([...new Set(found.map((p) => p.id).filter(isValidPlaceId))]);
    res.json({ places: toNearby(found, highlights) });
  } catch (err) {
    sendError(res, err);
  }
}

// ---- walkHighlights --------------------------------------------------------------------------

export interface Highlight { place_id: string; blurb: string | null; notify_worthy: boolean | null; richness: number | null }

/** The valid, distinct place IDs in a request, at most MAX_PLACES. Throws 400 if there's no list. */
export function parsePlaceIds(body: unknown): string[] {
  const ids = (body as { place_ids?: unknown } | undefined)?.place_ids;
  if (!Array.isArray(ids)) throw new HttpError(400, "bad_request", "place_ids must be a list");
  return [...new Set(ids.filter(isValidPlaceId).map(String))].slice(0, MAX_PLACES);
}

export function toHighlight(placeId: string, guide: DocumentData): Highlight {
  const blurb = typeof guide.notification_blurb === "string" ? guide.notification_blurb.trim() : "";
  const richness = guide.richness_score;
  return {
    place_id: placeId,
    blurb: blurb ? blurb.slice(0, MAX_BLURB) : null,
    notify_worthy: typeof guide.notify_worthy === "boolean" ? guide.notify_worthy : null,
    richness: Number.isFinite(richness) ? Math.min(100, Math.max(0, Math.round(richness))) : null,
  };
}

async function readHighlights(ids: string[]): Promise<Highlight[]> {
  if (!ids.length) return [];
  return inSpan("firestore.getAll places", "cache", async (span) => {
    const db = getFirestore();
    const docs = await db.getAll(...ids.map((id) => db.collection("places").doc(id)), {
      fieldMask: ["notification_blurb", "notify_worthy", "richness_score"],
    });
    const found = docs.filter((d) => d.exists).map((d) => toHighlight(d.id, d.data()!));
    span.setAttribute("wg.walk.asked", ids.length);
    span.setAttribute("wg.walk.found", found.length);
    return found;
  });
}

export async function walkHighlights(req: Request, res: Response): Promise<void> {
  if (req.method !== "POST") { res.status(405).json({ error: "Use POST" }); return; }
  try {
    const uid = await authenticate(req, null);
    const ids = parsePlaceIds(req.body);
    res.json({ highlights: await withinCap(uid, "walk_highlights", () => readHighlights(ids)) });
  } catch (err) {
    sendError(res, err);
  }
}

// ---- walkReport ------------------------------------------------------------------------------

export interface WalkReport {
  sessions: number;
  minutesOn: number;
  sent: Counts<(typeof KINDS)[number]>;
  opened: Counts<(typeof KINDS)[number]>;
  muted: number;
  ended: Counts<"user" | "timer">;
  settings: {
    distance: (typeof DISTANCES)[number] | null;
    frequency: (typeof FREQUENCIES)[number] | null;
    quietHours: boolean | null;
    autoOff: (typeof AUTO_OFF)[number] | null;
    sources: (typeof KINDS)[number][];
  };
}

/** A whole number between 0 and max, for one report. metering.ts limits how many a phone can send. */
const count = (v: unknown, max: number) => {
  const n = Math.round(Number(v));
  return Number.isFinite(n) ? Math.min(max, Math.max(0, n)) : 0;
};
const oneOf = <T extends string>(v: unknown, allowed: readonly T[]): T | null =>
  allowed.includes(v as T) ? (v as T) : null;
const countsOf = <K extends string>(keys: readonly K[], value: (key: K) => number): Counts<K> =>
  Object.fromEntries(keys.map((k) => [k, value(k)])) as Counts<K>;

/** Reads a report, dropping anything unknown and capping every count. */
export function parseReport(body: unknown): WalkReport {
  const b = (body ?? {}) as Record<string, any>;
  const s = (b.settings ?? {}) as Record<string, unknown>;
  return {
    sessions: count(b.sessions, 50),
    minutesOn: count(b.minutes_on, 2 * 1440),
    sent: countsOf(KINDS, (k) => count(b.sent?.[k], 100)),
    opened: countsOf(KINDS, (k) => count(b.opened?.[k], 100)),
    muted: count(b.muted, 100),
    ended: countsOf(["user", "timer"], (k) => count(b.ended?.[k], 50)),
    settings: {
      distance: oneOf(s.distance, DISTANCES),
      frequency: oneOf(s.frequency, FREQUENCIES),
      quietHours: typeof s.quiet_hours === "boolean" ? s.quiet_hours : null,
      autoOff: oneOf(s.auto_off, AUTO_OFF),
      sources: Array.isArray(s.sources) ? KINDS.filter((k) => (s.sources as unknown[]).includes(k)) : [],
    },
  };
}

/** True when the report covers actual use today, not just a late tap on yesterday's alert. */
export const wasOn = (r: WalkReport) => r.sessions > 0 || r.minutesOn > 0;

/**
 * What to add to the day's totals. `firstToday` is whether this is the phone's first report of the
 * day: only then does it count as a user and do its settings count, so each phone counts once.
 */
export function toIncrements(r: WalkReport, firstToday: boolean): Record<string, any> {
  const s = r.settings;
  const once = firstToday && wasOn(r);
  const hit = (on: boolean) => (once && on ? 1 : 0);
  return {
    usersOn: hit(true),
    sessions: r.sessions,
    minutesOn: r.minutesOn,
    sent: r.sent,
    opened: r.opened,
    muted: r.muted,
    ended: r.ended,
    settings: {
      distance: countsOf(DISTANCES, (k) => hit(s.distance === k)),
      frequency: countsOf(FREQUENCIES, (k) => hit(s.frequency === k)),
      quietHours: { on: hit(s.quietHours === true), off: hit(s.quietHours === false) },
      autoOff: countsOf(AUTO_OFF, (k) => hit(s.autoOff === k)),
      sources: countsOf(KINDS, (k) => hit(s.sources.includes(k))),
    },
  };
}

/** Turns every number in a nested object into a Firestore increment. */
function increments(value: Record<string, any>): Record<string, any> {
  return Object.fromEntries(
    Object.entries(value).map(([k, v]) => [k, typeof v === "number" ? FieldValue.increment(v) : increments(v)])
  );
}

export async function walkReport(req: Request, res: Response): Promise<void> {
  if (req.method !== "POST") { res.status(405).json({ error: "Use POST" }); return; }
  try {
    const uid = await authenticate(req, null);
    const report = parseReport(req.body);
    const reportsToday = await countCall(uid, wasOn(report) ? "walk_report" : "walk_late_report");
    const day = new Date().toISOString().slice(0, 10); // UTC like the count, so it's the same day for every phone
    await getFirestore().collection(ALERT_STATS_COLLECTION).doc(day).set(
      { day, updatedAt: FieldValue.serverTimestamp(), ...increments(toIncrements(report, reportsToday === 1)) },
      { merge: true }
    );
    res.json({ ok: true });
  } catch (err) {
    if (!(err instanceof HttpError)) logger.error("walkReport failed", { err: String(err) });
    sendError(res, err);
  }
}

// ---- For adminApi ----------------------------------------------------------------------------

/** A stored day with every field present, so the console never has to guess about a missing one. */
export function toAlertDay(id: string, doc: DocumentData): AlertDay {
  const n = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : 0);
  const s = doc.settings ?? {};
  return {
    day: id,
    updatedAt: doc.updatedAt instanceof Timestamp ? doc.updatedAt.toDate().toISOString() : null,
    usersOn: n(doc.usersOn),
    sessions: n(doc.sessions),
    minutesOn: n(doc.minutesOn),
    sent: countsOf(KINDS, (k) => n(doc.sent?.[k])),
    opened: countsOf(KINDS, (k) => n(doc.opened?.[k])),
    muted: n(doc.muted),
    ended: countsOf(["user", "timer"], (k) => n(doc.ended?.[k])),
    settings: {
      distance: countsOf(DISTANCES, (k) => n(s.distance?.[k])),
      frequency: countsOf(FREQUENCIES, (k) => n(s.frequency?.[k])),
      quietHours: countsOf(["on", "off"], (k) => n(s.quietHours?.[k])),
      autoOff: countsOf(AUTO_OFF, (k) => n(s.autoOff?.[k])),
      sources: countsOf(KINDS, (k) => n(s.sources?.[k])),
    },
  };
}

// nearbyNow: what's hot and what's on around a point. The app's Discover and place pages and Walk
// mode all use this one call. It only reads ready-made cell documents, so it never waits on a source.
//
// POST nearbyNow  (Authorization: Bearer <Firebase ID token>, X-Firebase-AppCheck)
//   body { lat, lng, radius_m?, hours_ahead?, include_untimed?, place_ids? }
//   -> { hot: [...], events: [...], as_of }
//
// Walk mode calls this while someone is out walking, so the uid, the coordinates and the place IDs
// are never put in a trace or a log line, and a call never uses up a free trial day.

import { HttpError } from "../auth";
import { isLatLng, distanceMeters, type LatLng } from "./cells";
import { nextOccurrence, toZonedIso, type Occurrence } from "./recurrence";
import { levelFor } from "./score";
import type { CellDoc, HotPlace, LocalEvent } from "./store";

const MAX_RADIUS_M = 25_000;
const DEFAULT_RADIUS_M = 5_000;
const MAX_HOURS_AHEAD = 24 * 14;
const DEFAULT_HOURS_AHEAD = 24 * 7;
const MAX_PLACE_IDS = 60;
const MAX_ROWS = 20;

export interface NearbyRequest {
  center: LatLng;
  radiusM: number;
  hoursAhead: number;
  /** Also return events whose start time isn't known. */
  includeUntimed: boolean;
  /** When set, only these Google places are returned (a place page, or the pins on screen). */
  placeIds: Set<string> | null;
}

const between = (v: unknown, lo: number, hi: number, otherwise: number) =>
  typeof v === "number" && Number.isFinite(v) ? Math.min(hi, Math.max(lo, v)) : otherwise;

/** Checks the request body. Throws HttpError 400 when there's no usable point. Pure; tested. */
export function parseNearbyRequest(body: unknown): NearbyRequest {
  const b = (body ?? {}) as Record<string, unknown>;
  if (!isLatLng(b.lat, b.lng)) throw new HttpError(400, "bad_request", "lat and lng are required");
  const ids = Array.isArray(b.place_ids)
    ? b.place_ids.filter((x): x is string => typeof x === "string" && x.length > 0 && x.length <= 300).slice(0, MAX_PLACE_IDS)
    : null;
  return {
    center: { lat: b.lat as number, lng: b.lng as number },
    radiusM: between(b.radius_m, 100, MAX_RADIUS_M, DEFAULT_RADIUS_M),
    hoursAhead: between(b.hours_ahead, 1, MAX_HOURS_AHEAD, DEFAULT_HOURS_AHEAD),
    includeUntimed: b.include_untimed === true,
    placeIds: ids && new Set(ids),
  };
}

const EVENT_WORD: Partial<Record<LocalEvent["category"], string>> = {
  karaoke: "Karaoke", trivia: "Trivia", live_music: "Live music", open_mic: "Open mic", comedy: "Comedy",
  dj: "DJ set", dancing: "Dancing", happy_hour: "Happy hour", market: "Market",
};
const WEEKDAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];

/** "8 PM" or "8:30 PM", in the venue's own time. */
export function clock(at: Date, timeZone: string): string {
  return at.toLocaleTimeString("en-US", { timeZone, hour: "numeric", minute: "2-digit" }).replace(":00", "").replace(/\s/g, " ");
}

/** The short text a card or a notification shows, e.g. "Karaoke starts at 8 PM". Pure; tested. */
export function eventReason(e: LocalEvent, when: Occurrence, now: Date): string {
  const what = EVENT_WORD[e.category] ?? e.title;
  if (!when.startsAt) {
    return e.recurrence.kind === "weekly" ? `${what} every ${WEEKDAYS[e.recurrence.weekday]}` : what;
  }
  if (when.startsAt <= now) return when.endsAt ? `${what} on until ${clock(when.endsAt, e.timeZone)}` : `${what} on now`;
  return `${what} starts at ${clock(when.startsAt, e.timeZone)}`;
}

function hotRow(h: HotPlace) {
  return {
    id: h.id, place_id: h.placeId, name: h.name, lat: h.lat, lng: h.lng, category: h.category,
    level: levelFor(h.score), score: h.score, reason: h.reasons[0] ?? "",
    week_pct: h.trend.weekPct, month_pct: h.trend.monthPct,
    source_name: h.sourceName, source_url: h.sourceUrl,
  };
}

function eventRow(e: LocalEvent, when: Occurrence, now: Date) {
  return {
    id: e.id, title: e.title, category: e.category, place_id: e.placeId, place_name: e.placeName, lat: e.lat, lng: e.lng,
    date: when.date,
    starts_at: when.startsAt && toZonedIso(when.startsAt, e.timeZone),
    ends_at: when.endsAt && toZonedIso(when.endsAt, e.timeZone),
    weekly: e.recurrence.kind === "weekly",
    reason: eventReason(e, when, now),
    source_name: e.sourceName, source_url: e.sourceUrl, verified_at: e.lastVerifiedAt.toDate().toISOString(),
  };
}

/** Picks and orders the rows for one request from the cells it touches. Pure; tested. */
export function buildNearby(r: NearbyRequest, cells: readonly CellDoc[], now = new Date()) {
  const wanted = (x: { lat: number; lng: number; placeId: string | null }) =>
    (r.placeIds ? x.placeId !== null && r.placeIds.has(x.placeId) : distanceMeters(r.center, x) <= r.radiusM);
  const fresh = (x: { expiresAt: { toMillis(): number } }) => x.expiresAt.toMillis() > now.getTime();
  const limit = r.placeIds ? MAX_PLACE_IDS : MAX_ROWS;
  const until = new Date(now.getTime() + r.hoursAhead * 3_600_000);

  const hot = cells.flatMap((c) => c.hot).filter((h) => fresh(h) && wanted(h) && levelFor(h.score) !== "none")
    .sort((a, b) => b.score - a.score).slice(0, limit).map(hotRow);
  const events = cells.flatMap((c) => c.events).filter((e) => fresh(e) && !e.hidden && wanted(e))
    .flatMap((e) => {
      const when = nextOccurrence(e.recurrence, e.timeZone, now, until, { untimed: r.includeUntimed });
      return when ? [{ e, when }] : [];
    })
    .sort((a, b) => (a.when.startsAt?.getTime() ?? Date.parse(`${a.when.date}T23:59:59Z`))
      - (b.when.startsAt?.getTime() ?? Date.parse(`${b.when.date}T23:59:59Z`)))
    .slice(0, limit).map(({ e, when }) => eventRow(e, when, now));
  return { hot, events, as_of: now.toISOString() };
}

// /nearbyNow: what's hot and what's on around a point. Discover, the place pages and Walk mode all use
// this one call. It only reads ready-made cell documents, so it never waits on a source.
//
//   POST { lat, lng, radius_m?, hours_ahead?, include_untimed?, place_ids? }
//     -> { hot: [...], events: [...], looking, out_of_tokens, as_of }
//
// When something is out of date in the area, the call asks for a look in the background (areas.ts)
// and says `looking: true`: ask again in a few seconds for more. Asking about certain places
// (place_ids) never starts one, so opening a page about Rome in Chicago doesn't cost a search.
//
// Whoever opens an area where something is due pays for the look with their tokens (../tokens.ts), and
// everyone after them gets it for free. Without enough tokens there is none (`out_of_tokens: true`), and
// people get what is stored.
//
// Privacy: Walk mode calls this while someone is out walking. The uid, the coordinates and the place
// IDs are never put in a trace or a log line, and a call never uses up a free trial day.

import type { Request } from "firebase-functions/v2/https";
import type { Response } from "express";
import * as logger from "firebase-functions/logger";
import { getFirestore, Timestamp } from "firebase-admin/firestore";
import { HttpError, sendError } from "../auth";
import { authenticate, withinCap } from "../gate";
import { countCall } from "../metering";
import { sendCompressed } from "../sendCompressed";
import { areaTokens, OUT_OF_TOKENS, Tab, TOKEN_USD } from "../tokens";
import { inSpan } from "../tracing";
import { track } from "../usage";
import { areaFor, areaRef, COVERED_M, dueParts, isLooking, PARTS, requestLook, type AreaDoc, type Part } from "./areas";
import { cellsWithin, isLatLng, distanceMeters, type LatLng } from "./cells";
import { assemble } from "./hotPlaces";
import { withoutKnownDates } from "./localEvents";
import { isRun, localToDate, nextOccurrence, toZonedIso, type Occurrence } from "./recurrence";
import { CELLS_COLLECTION, type CellDoc, type HotPlace, type LocalEvent } from "./store";

const MAX_RADIUS_M = 25_000;
const DEFAULT_RADIUS_M = 5_000;
const MAX_HOURS_AHEAD = 24 * 14;
const DEFAULT_HOURS_AHEAD = 24 * 7;
const MAX_PLACE_IDS = 60;
const MAX_HOT = 20;
/** Enough for a week in a big city, which had up to 434. With fewer the last days would be missing. */
const MAX_EVENTS = 500;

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
  dj: "DJ set", dancing: "Dancing", happy_hour: "Happy hour",
};
const WEEKDAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];

/** "8 PM" or "8:30 PM", in the venue's own time. */
export function clock(at: Date, timeZone: string): string {
  const [hour, minute] = toZonedIso(at, timeZone).slice(11, 16).split(":").map(Number);
  return `${hour % 12 || 12}${minute ? `:${String(minute).padStart(2, "0")}` : ""} ${hour < 12 ? "AM" : "PM"}`;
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
  // A jump nobody has explained yet may be a tragedy, so its size stays out too.
  const rose = h.signals.some((s) => s.source === "wikipedia");
  return {
    id: h.id, place_id: h.placeId, name: h.name, lat: h.lat, lng: h.lng, category: h.category,
    level: h.level, score: h.score, reason: h.reasons[0] ?? "",
    week_pct: rose ? h.trend.weekPct : null, month_pct: rose ? h.trend.monthPct : null,
    source_name: h.sourceName, source_url: h.sourceUrl,
  };
}

/**
 * All the days of the week it is on, 0 for Sunday. A happy hour from Monday to Friday is stored as five
 * events, and people think of it as one. Empty for a single day, and for an exhibition that opens every
 * day or doesn't say.
 */
function weekdaysOf(e: LocalEvent, all: readonly LocalEvent[]): number[] {
  if (e.recurrence.kind === "once") return e.recurrence.weekdays ?? [];
  const days = all.flatMap((other) => {
    const [a, b] = [e.recurrence, other.recurrence];
    if (a.kind !== "weekly" || b.kind !== "weekly" || a.startTime !== b.startTime || a.endTime !== b.endTime) return [];
    return e.placeId === other.placeId && e.title.toLowerCase() === other.title.toLowerCase() ? [b.weekday] : [];
  });
  return [...new Set(days)].sort();
}

function eventRow(e: LocalEvent, when: Occurrence, weekdays: number[], now: Date) {
  return {
    id: e.id, title: e.title, category: e.category, place_id: e.placeId, place_name: e.placeName, lat: e.lat, lng: e.lng,
    date: when.date,
    starts_at: when.startsAt && toZonedIso(when.startsAt, e.timeZone),
    ends_at: when.endsAt && toZonedIso(when.endsAt, e.timeZone),
    time_zone: e.timeZone,
    weekly: e.recurrence.kind === "weekly", weekdays,
    last_date: e.recurrence.kind === "once" ? e.recurrence.lastDate ?? null : null,
    // Once it has closed for the day, the app works out itself when it's open again.
    not_on: isRun(e.recurrence) ? (e.recurrence.notOn ?? []).filter((day) => day > when.date) : [],
    reason: eventReason(e, when, now),
    source_name: e.sourceName, source_url: e.sourceUrl, verified_at: e.lastVerifiedAt.toDate().toISOString(),
  };
}

/** What fills an evening with music. */
const MUSIC = new Set<LocalEvent["category"]>(["live_music", "open_mic", "dj"]);

const isFresh = (x: { expiresAt: { toMillis(): number } }, now: Date) => x.expiresAt.toMillis() > now.getTime();

/**
 * The events that are on or start between `now` and `until`, soonest first. One without a time comes
 * at the end of its day, at the venue, and after that what runs for weeks: tonight's karaoke goes
 * first. On its place's page (`isItsPage`) a weekly night that pauses for the holidays says when it's back, if
 * that is within the weeks it was found for. Pure; tested.
 */
export function upcoming(events: readonly LocalEvent[], now: Date, until: Date, untimed: boolean, limit: number, isItsPage = false) {
  const shown = withoutKnownDates(events.filter((e) => isFresh(e, now) && !e.hidden));
  const next = shown.flatMap((e) => {
    const end = isItsPage && e.recurrence.kind === "weekly" ? new Date(Math.max(until.getTime(), e.expiresAt.toMillis())) : until;
    const when = nextOccurrence(e.recurrence, e.timeZone, now, end, { untimed });
    return when ? [{ e, when, weekdays: weekdaysOf(e, shown) }] : [];
  });
  type Next = (typeof next)[number];
  const musicOn = new Map<string, Set<number>>();
  for (const { placeId, category, recurrence: r } of shown) {
    if (r.kind === "weekly" && MUSIC.has(category)) musicOn.set(placeId, (musicOn.get(placeId) ?? new Set()).add(r.weekday));
  }
  // "Live jazz" without a time, at a bar with music on most nights: that is what the place is like, not what
  // is on. So it gives way when there is music with a name there, such as a jam or a DJ.
  const isAnyNight = ({ e, when, weekdays }: Next) =>
    e.recurrence.kind === "weekly" && !when.startsAt && MUSIC.has(e.category) && weekdays.length > 1 && (musicOn.get(e.placeId)?.size ?? 0) > 4;
  const evening = ({ e, when }: Next) => `${e.placeId} ${when.date}`;
  const named = new Set(next.filter((n) => MUSIC.has(n.e.category) && !isRun(n.e.recurrence) && !isAnyNight(n)).map(evening));
  return next
    .filter((n) => !isAnyNight(n) || !named.has(evening(n)))
    .map((n) => {
      const endOfDay = () => localToDate(n.when.date, isRun(n.e.recurrence) ? "23:59" : "23:58", n.e.timeZone);
      return { ...n, at: ((!isRun(n.e.recurrence) && n.when.startsAt) || endOfDay()).getTime() };
    })
    .sort((a, b) => a.at - b.at).slice(0, limit).map(({ e, when, weekdays }) => eventRow(e, when, weekdays, now));
}

/**
 * Picks and orders the rows for one request from the cells it touches. Hot places are scored again
 * from their evidence, so an area nobody opened for a week doesn't show last week's heat. Pure; tested.
 */
export function buildNearby(r: NearbyRequest, cells: readonly CellDoc[], now = new Date()) {
  const wanted = (x: LatLng & { placeId: string }) =>
    (r.placeIds ? r.placeIds.has(x.placeId) : distanceMeters(r.center, x) <= r.radiusM);
  const until = new Date(now.getTime() + r.hoursAhead * 3_600_000);
  return {
    hot: cells.flatMap((c) => c.hot).filter(wanted).map((h) => assemble(h, Timestamp.fromDate(now)))
      .filter((h) => h.level !== "none" && isFresh(h, now))
      .sort((a, b) => b.score - a.score).slice(0, r.placeIds ? MAX_PLACE_IDS : MAX_HOT).map(hotRow),
    // A place's page asks for all there is.
    events: upcoming(cells.flatMap((c) => c.events).filter(wanted), now, until, r.includeUntimed, MAX_EVENTS,
      !!r.placeIds && r.hoursAhead === MAX_HOURS_AHEAD),
    as_of: now.toISOString(),
  };
}

/** Everything one request needs, in one round trip. */
async function read(r: NearbyRequest): Promise<{ cells: CellDoc[]; area: AreaDoc }> {
  return inSpan("firestore.getAll now_cells", "cache", async (span) => {
    const db = getFirestore();
    const areas = cellsWithin(r.center, COVERED_M).map(areaRef);
    const cells = cellsWithin(r.center, r.radiusM).map((c) => db.collection(CELLS_COLLECTION).doc(c));
    const docs = await db.getAll(...areas, ...cells);
    const found = <T>(part: typeof docs) => part.filter((d) => d.exists).map((d) => d.data() as T);
    const ready = found<CellDoc>(docs.slice(areas.length));
    span.setAttribute("wg.now.cells", ready.length);
    return { cells: ready, area: areaFor(r.center, found<AreaDoc>(docs.slice(0, areas.length))) };
  });
}

/** Has what's due in an area looked up in the background, if this person has the tokens for it. */
async function askForLook(uid: string, cell: string, due: readonly Part[]) {
  const tab = new Tab(uid, "area_search", { tokens: areaTokens(due) });
  try {
    await tab.open();
    await countCall(uid, "look_around");
    await requestLook(cell, tab.id);
    return { looking: true, out_of_tokens: false };
  } catch (err) {
    // Past their limits people still get what is stored.
    void tab.close();
    if (!(err instanceof HttpError)) logger.error("couldn't ask for a look around", { err: String(err) });
    return { looking: false, out_of_tokens: err instanceof HttpError && err.code === OUT_OF_TOKENS };
  }
}

/**
 * Writes down the parts of an area that were searched earlier. The app asks again and again, so that is done once a
 * day, and not at all on a day with a look of their own: what they pay for isn't there for free as well.
 */
async function countReady(uid: string, parts: readonly Part[]): Promise<void> {
  try {
    await countCall(uid, "area_ready", { exact: false }); // nobody waits for this, so no transaction, see there
    if (parts.length) await Tab.countReady(uid, "area_search", 1, areaTokens(parts) * TOKEN_USD);
  } catch (err) {
    if (!(err instanceof HttpError)) logger.error("an area isn't in the month's tokens", { err: String(err) });
  }
}

export async function nearbyNow(req: Request, res: Response): Promise<void> {
  if (req.method !== "POST") { res.status(405).json({ error: "Use POST" }); return; }
  try {
    const r = parseNearbyRequest(req.body);
    const uid = await authenticate(req, null);
    const { cells, area } = await withinCap(uid, "nearby_now", () => read(r));
    let look = { looking: isLooking(area), out_of_tokens: false };
    if (!look.looking && !r.placeIds) {
      const due = dueParts(area);
      const ready = PARTS.filter((part) => area.searchedAt?.[part] && !due.includes(part));
      if (due.length) look = await askForLook(uid, area.cell, due);
      if (ready.length || look.looking) void track(countReady(uid, ready));
    }
    await sendCompressed(req, res, { ...buildNearby(r, cells), ...look });
  } catch (err) {
    sendError(res, err);
  }
}

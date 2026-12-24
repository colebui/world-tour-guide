// Turns an event that a search found into the row that is stored.

import { getFirestore, Timestamp } from "firebase-admin/firestore";
import type { FoundEvent } from "./findEvents";
import { sameName } from "./matchPlace";
import { COORDINATE_DAYS, DAY_MS, daysFrom, EVENTS_COLLECTION, HIDDEN_COLLECTION, saveRows, stableId, type LocalEvent, type Spot } from "./store";

/** Pure; tested. */
export function toLocalEvent(e: FoundEvent, spot: Spot, at: { city: string | null; timeZone: string }, now: Timestamp): LocalEvent {
  const r = e.recurrence;
  // One row per kind of night and weekday, so a new name for the same karaoke night updates its row.
  const when = r.kind === "weekly" ? [String(r.weekday)] : [r.date, r.startTime ?? ""];
  return {
    ...spot, id: stableId(spot.placeId, e.category, ...when), placeName: e.venue, city: at.city, timeZone: at.timeZone,
    title: e.title, category: e.category, recurrence: r,
    source: "web", sourceName: e.sourceName, sourceUrl: e.sourceUrl, confidence: e.confidence,
    firstSeenAt: now, lastVerifiedAt: now, hidden: false,
    // Everything has to be found again within four weeks. A one-off goes a day after it happened.
    expiresAt: Timestamp.fromMillis(Math.min(
      daysFrom(now, COORDINATE_DAYS).toMillis(), r.kind === "once" ? Date.parse(r.date) + 2 * DAY_MS : Infinity)),
  };
}

/** An event an editor hid. It outlives the row, so a later search can't bring the event back. */
export interface HiddenEvent {
  id: string;
  placeId: string;
  title: string;
  /** Its weekday or its date. */
  day: string;
  hiddenAt: Timestamp;
}

const dayOf = ({ recurrence: r }: Pick<LocalEvent, "recurrence">) => (r.kind === "weekly" ? String(r.weekday) : r.date);

export const toHidden = (e: LocalEvent, now = Timestamp.now()): HiddenEvent =>
  ({ id: e.id, placeId: e.placeId, title: e.title, day: dayOf(e), hiddenAt: now });

/**
 * Is this the event that was hidden? The next search may call it another kind of night, which gives
 * it another id. On another day it is a different event: a bar may have moved its karaoke. Pure; tested.
 */
export const isHidden = (h: HiddenEvent, e: LocalEvent) =>
  h.id === e.id || (h.placeId === e.placeId && h.day === dayOf(e) && sameName(h.title, e.title));

/** What was hidden at some places. Firestore takes up to 30 at a time, twice what one search returns. */
export async function hiddenEventsAt(placeIds: readonly string[]): Promise<HiddenEvent[]> {
  const rows = await getFirestore().collection(HIDDEN_COLLECTION).where("placeId", "in", [...new Set(placeIds)]).get();
  return rows.docs.map((d) => d.data() as HiddenEvent);
}

/** Stores events. Rows already there keep when they were first seen, and hidden ones stay hidden. */
export async function saveEvents(found: readonly LocalEvent[]): Promise<number> {
  // The surest row wins when two pages describe the same night.
  const rows = [...new Map([...found].sort((a, b) => a.confidence - b.confidence).map((e) => [e.id, e])).values()];
  if (!rows.length) return 0;
  const db = getFirestore();
  const [before, hidden] = await Promise.all([
    db.getAll(...rows.map((r) => db.collection(EVENTS_COLLECTION).doc(r.id))), hiddenEventsAt(rows.map((r) => r.placeId)),
  ]);
  await saveRows(EVENTS_COLLECTION, rows.map((r, i) => ({
    ...r, firstSeenAt: before[i].get("firstSeenAt") ?? r.firstSeenAt, hidden: hidden.some((h) => isHidden(h, r)),
  })));
  return rows.length;
}

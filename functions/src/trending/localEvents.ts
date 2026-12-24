// Turns an event that a search found into the row that is stored.

import { getFirestore, Timestamp } from "firebase-admin/firestore";
import type { FoundEvent } from "./findEvents";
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
    // A weekly night has to be found again within a month. A one-off goes a day after it happened.
    expiresAt: r.kind === "weekly" ? daysFrom(now, COORDINATE_DAYS) : Timestamp.fromMillis(Date.parse(r.date) + 2 * DAY_MS),
  };
}

/** Stores events. Rows already there keep when they were first seen, and hidden ones stay hidden. */
export async function saveEvents(found: readonly LocalEvent[]): Promise<number> {
  // The surest row wins when two pages describe the same night.
  const rows = [...new Map([...found].sort((a, b) => a.confidence - b.confidence).map((e) => [e.id, e])).values()];
  if (!rows.length) return 0;
  const db = getFirestore();
  const read = (collection: string) => db.getAll(...rows.map((r) => db.collection(collection).doc(r.id)));
  const [before, hidden] = await Promise.all([read(EVENTS_COLLECTION), read(HIDDEN_COLLECTION)]);
  await saveRows(EVENTS_COLLECTION, rows.map((r, i) => ({
    ...r, firstSeenAt: before[i].get("firstSeenAt") ?? r.firstSeenAt, hidden: hidden[i].exists,
  })));
  return rows.length;
}

// Turns the events a search found into the rows that are stored: one per night, whatever each search
// calls it.

import { getFirestore, Timestamp } from "firebase-admin/firestore";
import type { FoundEvent } from "./findEvents";
import { words } from "./matchPlace";
import { dayOf, isRun, weekdayOf } from "./recurrence";
import { COORDINATE_DAYS, DAY_MS, daysFrom, EVENTS_COLLECTION, HIDDEN_COLLECTION, saveRows, stableId, type LocalEvent, type Spot } from "./store";

/** Pure; tested. */
export function toLocalEvent(e: FoundEvent, spot: Spot, at: { city: string | null; timeZone: string }, now: Timestamp): LocalEvent {
  const r = e.recurrence;
  // One row per kind of night and weekday, so a new name for the same karaoke night updates its row.
  // A museum shows several exhibitions at a time, so those go by their names.
  const when = [dayOf(r), ...(isRun(r) ? words(e.title) : r.kind === "once" ? [r.startTime ?? ""] : [])];
  return {
    ...spot, id: stableId(spot.placeId, e.category, ...when), placeName: e.venue, city: at.city, timeZone: at.timeZone,
    title: e.title, category: e.category, recurrence: r,
    source: "web", sourceName: e.sourceName, sourceUrl: e.sourceUrl, confidence: e.confidence,
    firstSeenAt: now, lastVerifiedAt: now, hidden: false,
    // Everything has to be found again within four weeks. A one-off goes a day after it happened.
    expiresAt: Timestamp.fromMillis(Math.min(
      daysFrom(now, COORDINATE_DAYS).toMillis(), r.kind === "once" ? Date.parse(r.lastDate ?? r.date) + 2 * DAY_MS : Infinity)),
  };
}

// Words that say when a night is, not what it is.
const FILLERS = /^(the|an?|and|of|at|on|in|every|weekly|nights?|(sun|mon|tues|wednes|thurs|fri|satur)days?)$/;

/** "Karaoke Night" is "Thursday Karaoke". sameName() is for venues: to it "club" and "house" say nothing, and here they do. */
function sameTitle(a: string, b: string): boolean {
  const [x, y] = [a, b].map((title) => {
    const all = words(title);
    const telling = all.filter((w) => !FILLERS.test(w));
    return new Set(telling.length ? telling : all);
  });
  return x.size > 0 && x.size === y.size && [...x].every((w) => y.has(w));
}

/** What tells one night from another. */
interface Night {
  id: string;
  placeId: string;
  title: string;
  /** As dayOf() has it. */
  day: string;
}

const nightOf = ({ id, placeId, title, recurrence }: LocalEvent): Night => ({ id, placeId, title, day: dayOf(recurrence) });

/**
 * Is an event this night, or one date of this weekly night? Another search may file it under another
 * kind, which gives it another id. On another day it is a different event: a bar may have moved its
 * karaoke. What runs for weeks is on every day.
 */
function isNight(n: Night, e: LocalEvent): boolean {
  const r = e.recurrence;
  const days = [dayOf(r), "run"];
  if (r.kind === "once" && !isRun(r)) days.push(String(weekdayOf(r.date)));
  return n.id === e.id || (n.placeId === e.placeId && days.includes(n.day) && sameTitle(n.title, e.title));
}

/** An event an editor hid. It outlives the row, so a later search can't bring the event back. */
export interface HiddenEvent extends Night {
  hiddenAt: Timestamp;
}

export const toHidden = (e: LocalEvent, now = Timestamp.now()): HiddenEvent => ({ ...nightOf(e), hiddenAt: now });

/** Pure; tested. */
export const isHidden: (h: HiddenEvent, e: LocalEvent) => boolean = isNight;

/** Is there no need for `b` next to `a`? A weekly night stands for its dates for as long as it is stored. */
const covers = (a: LocalEvent, b: LocalEvent) => isNight(nightOf(a), b)
  && (a.recurrence.kind === "once" || b.recurrence.kind === "weekly" || a.expiresAt.toMillis() >= b.expiresAt.toMillis());

/** What says more: a date, a night of every week, or something that runs for weeks and is then over. */
const breadth = ({ recurrence: r }: LocalEvent) => (isRun(r) ? 2 : r.kind === "weekly" ? 1 : 0);

/**
 * What to store and what to delete when a search found some events and others are stored at the same
 * places, so that each night has one row. A weekly night goes before its dates, then the surest source,
 * and what is new before what is stored. When a night was first seen stays known, and its time too if
 * the search didn't find out. An opening night's time isn't the exhibition's. Pure; tested.
 */
export function mergeNights(found: readonly LocalEvent[], stored: readonly LocalEvent[]): { save: LocalEvent[]; drop: LocalEvent[] } {
  const rank = (e: LocalEvent) => breadth(e) + e.confidence;
  const save: LocalEvent[] = [];
  for (const e of [...found].sort((a, b) => rank(b) - rank(a))) {
    if ([...save, ...stored.filter((old) => breadth(old) > breadth(e))].some((known) => covers(known, e))) continue;
    const same = [...stored, ...found].filter((other) => covers(e, other));
    const timed = [e, ...same].find((x) => x.recurrence.startTime && (!isRun(e.recurrence) || isRun(x.recurrence))) ?? e;
    const { startTime, endTime } = timed.recurrence;
    const firstSeenAt = Timestamp.fromMillis(Math.min(...same.map((other) => other.firstSeenAt.toMillis())));
    save.push({ ...e, recurrence: { ...e.recurrence, startTime, endTime }, firstSeenAt });
  }
  const drop = stored.filter((old) => !save.some((e) => e.id === old.id) && save.some((e) => covers(e, old)));
  return { save, drop };
}

/** Firestore takes up to 30 places at a time, as many as one search returns. */
async function rowsAt<T>(collection: string, placeIds: readonly string[]): Promise<T[]> {
  const rows = await getFirestore().collection(collection).where("placeId", "in", [...new Set(placeIds)]).get();
  return rows.docs.map((d) => d.data() as T);
}
/** What is stored at some places. Expired events may still be among them. */
export const eventsAt = (placeIds: readonly string[]) => rowsAt<LocalEvent>(EVENTS_COLLECTION, placeIds);
export const hiddenEventsAt = (placeIds: readonly string[]) => rowsAt<HiddenEvent>(HIDDEN_COLLECTION, placeIds);

/** Stores events, one row per night. Hidden ones stay hidden. */
export async function saveEvents(found: readonly LocalEvent[]): Promise<number> {
  if (!found.length) return 0;
  const places = found.map((e) => e.placeId);
  const [stored, hidden] = await Promise.all([eventsAt(places), hiddenEventsAt(places)]);
  const now = Timestamp.now();
  const { save, drop } = mergeNights(found, stored.filter((e) => e.expiresAt.toMillis() > now.toMillis()));
  await saveRows(EVENTS_COLLECTION, [
    ...save.map((e) => ({ ...e, hidden: hidden.some((h) => isHidden(h, e)) })),
    ...drop.map((e) => ({ ...e, expiresAt: now })), // which deletes them
  ]);
  return save.length;
}

// Which map cells people look at, and what is due to be looked up there. Only cells someone opened
// lately are kept fresh. Nothing here says who asked: a cell is about 11 km across, and only the
// day is kept.

import { getFirestore, Timestamp } from "firebase-admin/firestore";
import { DAY_MS } from "./store";

export const AREAS_COLLECTION = "now_areas";

/** The three things to look up. Counting Wikipedia readers is free, so it runs most often. */
export type Part = "sights" | "articles" | "events";
export const PARTS: readonly Part[] = ["sights", "articles", "events"];
const EVERY_HOURS: Record<Part, number> = { sights: 24, articles: 72, events: 168 };
/** After a failure, or when the day's budget is used up. */
const RETRY_HOURS = 3;
/** Areas nobody opened for this long are left alone. */
const ACTIVE_DAYS = 14;
/** A run that dies without unlocking blocks its area for no longer than this. */
const LOCK_MINUTES = 10;

export interface AreaDoc {
  cell: string;
  /** The last UTC day someone looked around here. */
  lastAskedOn: string;
  due?: Partial<Record<Part, Timestamp>>;
  lockedUntil?: Timestamp | null;
  /** From Wikipedia: the city, and the best-known neighborhoods and towns within reach. */
  city?: string | null;
  names?: string[];
}

const utcDay = (ms: number) => new Date(ms).toISOString().slice(0, 10);
const hoursFrom = (ms: number, hours: number) => Timestamp.fromMillis(ms + hours * 3_600_000);
const ref = (cell: string) => getFirestore().collection(AREAS_COLLECTION).doc(cell);

/** What has never been looked up or has run out. Pure; tested. */
export function dueParts(area: Pick<AreaDoc, "due"> | undefined, now = Date.now()): Part[] {
  return PARTS.filter((p) => (area?.due?.[p]?.toMillis() ?? 0) <= now);
}

/** Notes that someone looked around here today. Writes at most once a day per cell. */
export async function markAsked(cell: string, area: AreaDoc | undefined, now = Date.now()): Promise<void> {
  const today = utcDay(now);
  if (area?.lastAskedOn !== today) await ref(cell).set({ cell, lastAskedOn: today }, { merge: true });
}

/** Takes an area to work on, or returns null when nothing is due or another run has it. */
export async function claimArea(cell: string, now = Date.now()): Promise<{ area: AreaDoc; parts: Part[] } | null> {
  return getFirestore().runTransaction(async (tx) => {
    const area = (await tx.get(ref(cell))).data() as AreaDoc | undefined;
    const parts = dueParts(area, now);
    if (!parts.length || isLocked(area, now)) return null;
    tx.set(ref(cell), { cell, lastAskedOn: area?.lastAskedOn ?? utcDay(now), lockedUntil: hoursFrom(now, LOCK_MINUTES / 60) }, { merge: true });
    return { area: area ?? { cell, lastAskedOn: utcDay(now) }, parts };
  });
}

export const isLocked = (area: AreaDoc | undefined, now = Date.now()) => (area?.lockedUntil?.toMillis() ?? 0) > now;

export async function readArea(cell: string): Promise<AreaDoc | undefined> {
  return (await ref(cell).get()).data() as AreaDoc | undefined;
}

export async function finishPart(cell: string, part: Part, ok: boolean): Promise<void> {
  await ref(cell).set({ due: { [part]: hoursFrom(Date.now(), ok ? EVERY_HOURS[part] : RETRY_HOURS) } }, { merge: true });
}

export async function nameArea(cell: string, city: string | null, names: string[]): Promise<void> {
  await ref(cell).set({ city, names }, { merge: true });
}

export async function releaseArea(cell: string): Promise<void> {
  await ref(cell).set({ lockedUntil: null }, { merge: true });
}

/** The areas to keep fresh that have something due, the most recently opened first. */
export async function areasToRefresh(now = Date.now()): Promise<string[]> {
  const snap = await getFirestore().collection(AREAS_COLLECTION)
    .where("lastAskedOn", ">=", utcDay(now - ACTIVE_DAYS * DAY_MS)).orderBy("lastAskedOn", "desc").limit(300).get();
  return snap.docs.map((d) => d.data() as AreaDoc).filter((a) => dueParts(a, now).length && !isLocked(a, now)).map((a) => a.cell);
}

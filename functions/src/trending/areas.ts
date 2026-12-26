// When each map cell was last looked around, and what is due there now.
//
// Someone opens an area, nearbyNow answers from what is stored, and anything out of date is asked
// for with one row in `look_requests`. That row starts the lookAround function (lookAround.ts), so
// nobody waits and closing the app stops nothing. Areas nobody opens cost nothing.
//
// Neither collection says who asked: a cell is about 11 km across, and all that is kept with it is the
// time and what the next look needs to know, such as the names of bars to look into. A row in
// `look_requests` also has the number of a tab, so that the look takes someone's tokens (../tokens.ts).
// The person's side of that number is gone when the look is over.

import { getFirestore, Timestamp } from "firebase-admin/firestore";
import { cellCenter, cellOf, distanceMeters, type LatLng } from "./cells";
import type { Leads } from "./leads";
import { DAY_MS } from "./store";

export const AREAS_COLLECTION = "now_areas";
export const REQUESTS_COLLECTION = "look_requests";

/** What there is to look up. An area known from before a part was added gets it at its next look. */
export const PARTS = ["sights", "articles", "publishers", "karaoke", "trivia", "nights", "events"] as const;
export type Part = (typeof PARTS)[number];
/** Counting Wikipedia's readers is free, so that is done every day. Looking for anything new costs money, so that is once a week. */
const everyHours = (part: Part) => (part === "sights" ? 24 : 7 * 24);
/** When there must be more to find than one look can bring. The next one is told what is known. */
const MORE_HOURS = 24;
/** After a failure. When the day's budget was used up, it can be sooner (nextMoney). */
const RETRY_HOURS = 3;
/** How long the app may say that it's still looking, in case a run dies. The longest searches take seven and a half. */
const LOOKING_MINUTES = 8;

export interface AreaDoc {
  cell: string;
  due?: Partial<Record<Part, Timestamp>>;
  /** When it last cost something and went well. In the middle of nowhere nothing does. */
  searchedAt?: Partial<Record<Part, Timestamp>>;
  lookingUntil?: Timestamp | null;
  /** Wikipedia pages that gave no new place on Google Maps, by page ID, and until when they aren't looked up there again. */
  skipUntil?: Record<string, Timestamp>;
  /** For each kind of weekly night, the bars that seem to have one. */
  leads?: Partial<Record<Part, Leads>>;
}

/** A place that is closed or not on the map yet can be there a few weeks later. */
const SKIP_DAYS = 14;

/** How far from an area's middle its look-ups still answer for. In warm countries a cell's own corners are further away. */
export const COVERED_M = 7_000;

/**
 * The area that answers for a point: the nearest one already known that covers it, or else the
 * point's own cell. So walking over a cell's edge doesn't pay for the same streets again. Pure; tested.
 */
export function areaFor(at: LatLng, known: readonly AreaDoc[]): AreaDoc {
  const own = cellOf(at);
  const meters = (a: AreaDoc) => distanceMeters(at, cellCenter(a.cell));
  const covering = known.filter((a) => a.cell === own || meters(a) <= COVERED_M).sort((a, b) => meters(a) - meters(b));
  return covering[0] ?? { cell: own };
}

const hoursFrom = (ms: number, hours: number) => Timestamp.fromMillis(ms + hours * 3_600_000);
export const areaRef = (cell: string) => getFirestore().collection(AREAS_COLLECTION).doc(cell);

/** What has never been looked up or has run out. Newly found places have to be counted too. Pure; tested. */
export function dueParts(area: Pick<AreaDoc, "due">, now = Date.now()): Part[] {
  const isDue = (p: Part) => (area.due?.[p]?.toMillis() ?? 0) <= now;
  return PARTS.filter((p) => isDue(p) || (p === "publishers" && isDue("articles")));
}

export const isLooking = (area: AreaDoc, now = Date.now()) => (area.lookingUntil?.toMillis() ?? 0) > now;

/**
 * Starts lookAround for a cell, for the tokens held under `tab`. The area counts as being looked at right
 * away, so the app asking again a few seconds later doesn't start a second run.
 */
export async function requestLook(cell: string, tab: string, now = Date.now()): Promise<void> {
  const db = getFirestore();
  const batch = db.batch();
  batch.set(areaRef(cell), { cell, lookingUntil: hoursFrom(now, LOOKING_MINUTES / 60) }, { merge: true });
  batch.create(db.collection(REQUESTS_COLLECTION).doc(), {
    cell, tab, askedAt: Timestamp.fromMillis(now), expiresAt: Timestamp.fromMillis(now + DAY_MS),
  });
  await batch.commit();
}

/**
 * Takes everything that is due in a cell. It counts as not due again right away, until the retry
 * time, so two runs never pay for the same work and a run that dies is simply tried again.
 */
export async function claimParts(cell: string, now = Date.now()): Promise<{ parts: Part[]; skip: number[]; leads: NonNullable<AreaDoc["leads"]> }> {
  return getFirestore().runTransaction(async (tx) => {
    const area = ((await tx.get(areaRef(cell))).data() ?? { cell }) as AreaDoc;
    const parts = dueParts(area, now);
    if (parts.length) {
      const due = Object.fromEntries(parts.map((p) => [p, hoursFrom(now, RETRY_HOURS)]));
      tx.set(areaRef(cell), { cell, due, lookingUntil: hoursFrom(now, LOOKING_MINUTES / 60) }, { merge: true });
    }
    const skip = Object.entries(area.skipUntil ?? {}).filter(([, until]) => until.toMillis() > now).map(([id]) => Number(id));
    return { parts, skip, leads: area.leads ?? {} };
  });
}

export async function finishPart(cell: string, part: Part, { hasMore = false, isPaid = false } = {}, now = Date.now()): Promise<void> {
  const due = { [part]: hoursFrom(now, hasMore ? MORE_HOURS : everyHours(part)) };
  await areaRef(cell).set({ due, ...(isPaid && { searchedAt: { [part]: Timestamp.fromMillis(now) } }) }, { merge: true });
}

/** When to try again what the day had no money left for: there is more at midnight UTC. Pure; tested. */
export const nextMoney = (now: number) => Math.min((Math.floor(now / DAY_MS) + 1) * DAY_MS, now + RETRY_HOURS * 3_600_000);

export async function waitForMoney(cell: string, part: Part, now = Date.now()): Promise<void> {
  await areaRef(cell).set({ due: { [part]: Timestamp.fromMillis(nextMoney(now)) } }, { merge: true });
}

export async function stopLooking(cell: string): Promise<void> {
  await areaRef(cell).set({ lookingUntil: null }, { merge: true });
}

export async function skipPages(cell: string, pageIds: readonly number[], now = Date.now()): Promise<void> {
  const until = hoursFrom(now, SKIP_DAYS * 24);
  if (pageIds.length) await areaRef(cell).set({ skipUntil: Object.fromEntries(pageIds.map((id) => [id, until])) }, { merge: true });
}

export async function keepLeads(cell: string, part: Part, leads: Leads): Promise<void> {
  await areaRef(cell).set({ leads: { [part]: leads } }, { merge: true });
}

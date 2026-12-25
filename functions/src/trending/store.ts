// What is stored for the hot meter and local events, and where.
//
//   hot_places/{id}    one row per place on the rise (adminApi GET /hot)
//   local_events/{id}  one row per event or weekly regular (adminApi GET /local-events)
//   now_cells/{cell}   a ready-to-send copy of both for one map cell; all the app ever reads
//   now_areas/{cell}   what is due there, and look_requests/{id} to start it (areas.ts)
//   venue_checks/{id}  when a venue was last looked up for events (placeEvents.ts)
//   hidden_events/{id} events an editor pulled; a later search never brings them back (admin.ts)
//   job_runs/{id}      one row per search or count (adminApi GET /jobs)
//   now_budget/{day}   what the searches used that day (budget.ts)
//
// Rows leave Firestore by themselves at `expiresAt` (TTL policies in firestore.indexes.json), and
// are never shown after it. Google's terms allow keeping a place ID for good, its coordinates for
// 30 days and nothing else. So names come from the source that reported the place, and `locatedAt`
// says when coordinates were read from Google. It is null when they came from Wikipedia, or are only the
// middle of the cell.

import { createHash, randomUUID } from "crypto";
import * as logger from "firebase-functions/logger";
import { getFirestore, Timestamp } from "firebase-admin/firestore";
import { untraced } from "../tracing";
import type { HotLevel, Trend } from "./score";
import type { Recurrence } from "./recurrence";

export const HOT_COLLECTION = "hot_places";
export const EVENTS_COLLECTION = "local_events";
export const CELLS_COLLECTION = "now_cells";
export const HIDDEN_COLLECTION = "hidden_events";
export const JOBS_COLLECTION = "job_runs";

export const DAY_MS = 86_400_000;
export const daysFrom = (t: Timestamp, days: number) => Timestamp.fromMillis(t.toMillis() + days * DAY_MS);
/** Has it been more than `days` since `t`? */
export const isOver = (t: Timestamp, days: number, now = Timestamp.now()) => daysFrom(t, days).toMillis() < now.toMillis();

/** The app's Interest raw values, so a hot place gets the matching icon and Walk mode filter. */
export const HOT_CATEGORIES = [
  "sightseeing", "food", "drinks", "coffee", "outdoors", "museums", "activities", "nightlife", "shopping",
] as const;
export type HotCategory = (typeof HOT_CATEGORIES)[number];

export const EVENT_CATEGORIES = [
  "karaoke", "trivia", "live_music", "open_mic", "comedy", "dj", "dancing", "happy_hour", "sports",
  "theater", "art", "market", "festival", "family", "tour", "food", "other",
] as const;
export type EventCategory = (typeof EVENT_CATEGORIES)[number];

export interface Signal {
  source: string;
  label: string;
  /** Ready-to-show text. */
  value: string;
}

/** Google's coordinates have to be gone after 30 days, and Firestore can take a day to delete a row. */
export const COORDINATE_DAYS = 28;

/** Where something is. */
export interface Spot {
  placeId: string;
  lat: number;
  lng: number;
  cell: string;
  locatedAt: Timestamp | null;
}

export interface HotPlace extends Spot {
  id: string;
  name: string;
  city: string | null;
  category: HotCategory;
  /** The evidence. Everything below it is worked out from it by assemble() in hotPlaces.ts. */
  wikipedia: WikipediaRise | null;
  /** The last search's first, and each search's newest first. */
  articles: Mention[];
  /** Attention for a bad reason, such as a crime: never shown until then. */
  blockedUntil: Timestamp | null;
  /** The day that bad news was found. Articles up to then no longer count. */
  badDay: string | null;
  score: number;
  level: HotLevel;
  /** How much its Wikipedia readership rose, for the console. The app only gets it while it counts (nearby.ts). */
  trend: Trend;
  /** Short texts, strongest first. */
  reasons: string[];
  signals: Signal[];
  sourceName: string;
  sourceUrl: string | null;
  computedAt: Timestamp;
  firstSeenAt: Timestamp;
  expiresAt: Timestamp;
}

export interface WikipediaRise extends Trend {
  pageId: number;
  title: string;
  score: number;
  countedAt: Timestamp;
  /** The search for why readers rose: when it was, how big the rise was then, and why if it found out. Without one the rise isn't shown. */
  checked: { at: Timestamp; pct: number; why: string | null } | null;
}

/** An article about a place. */
export interface Mention {
  url: string;
  host: string;
  date: string;
  /** What's new there, in a few words. A search gives one reason for all the articles it found about a place. Empty when it only looked for who else wrote about it. */
  reason: string;
}

export interface LocalEvent extends Spot {
  id: string;
  placeName: string;
  city: string | null;
  timeZone: string;
  title: string;
  category: EventCategory;
  recurrence: Recurrence;
  source: string;
  sourceName: string;
  sourceUrl: string | null;
  /** 0 to 1. */
  confidence: number;
  firstSeenAt: Timestamp;
  lastVerifiedAt: Timestamp;
  expiresAt: Timestamp;
  /** Pulled by an editor in the admin console. */
  hidden: boolean;
}

/** One map cell, as the app reads it. */
export interface CellDoc {
  cell: string;
  hot: HotPlace[];
  events: LocalEvent[];
  builtAt: Timestamp;
  /** When its last row runs out, or its oldest Google coordinates have to go. */
  expiresAt: Timestamp;
}

/** The same source item always gets the same id, so a later run updates its row. */
export function stableId(...parts: string[]): string {
  const key = parts.map((p) => p.normalize("NFKC").toLowerCase().replace(/\s+/g, " ").trim()).join("|");
  return createHash("sha256").update(key).digest("hex").slice(0, 24);
}

const MAX_HOT_PER_CELL = 60;
/** Several weekly searches of a big city find more than 300. */
const MAX_EVENTS_PER_CELL = 500;
/** How long a copy is good for at least. The next look, which makes a new one, can be a day away. */
const COPY_DAYS = 2;
/** For how long the app gets a row after its place was looked up on Google. */
export const LISTED_DAYS = COORDINATE_DAYS - COPY_DAYS;
/** Nights seen on a page this recently aren't searched for again. Leaves two weekly tries before they expire. */
export const KNOWN_DAYS = 13;

/** When Google's coordinates in a row have to be gone. */
const coordinatesEnd = (x: Spot) => (x.locatedAt ? daysFrom(x.locatedAt, COORDINATE_DAYS).toMillis() : Infinity);

/** A cell's ready-to-send copy. Null when there is nothing to show. */
function copyOf(cell: string, allHot: HotPlace[], allEvents: LocalEvent[], now: Timestamp): CellDoc | null {
  // The whole copy goes with its oldest coordinates, so a row whose own are about to go is left out.
  const lasts = (x: HotPlace | LocalEvent) => x.expiresAt.toMillis() > now.toMillis() && coordinatesEnd(x) > daysFrom(now, COPY_DAYS).toMillis();
  const hot = allHot.filter((h) => lasts(h) && h.level !== "none").sort((a, b) => b.score - a.score).slice(0, MAX_HOT_PER_CELL);
  const events = allEvents.filter((e) => lasts(e) && !e.hidden).sort((a, b) => b.confidence - a.confidence).slice(0, MAX_EVENTS_PER_CELL);
  const all = [...hot, ...events];
  if (!all.length) return null;
  const expiresAt = Timestamp.fromMillis(Math.min(Math.max(...all.map((x) => x.expiresAt.toMillis())), ...all.map(coordinatesEnd)));
  return { cell, hot, events, builtAt: now, expiresAt };
}

/** Makes a cell's copy again from the stored rows. In a transaction, because several searches save at the same time. */
export async function rebuildCell(cell: string, now = Timestamp.now()): Promise<void> {
  const db = getFirestore();
  await db.runTransaction(async (tx) => {
    const rowsOf = async <T>(collection: string) => (await tx.get(db.collection(collection).where("cell", "==", cell))).docs.map((d) => d.data() as T);
    const [hot, events] = await Promise.all([rowsOf<HotPlace>(HOT_COLLECTION), rowsOf<LocalEvent>(EVENTS_COLLECTION)]);
    const copy = copyOf(cell, hot, events, now);
    const ref = db.collection(CELLS_COLLECTION).doc(cell);
    if (copy) tx.set(ref, copy); else tx.delete(ref);
  });
}

/** Writes the rows that still have something to say, deletes the others, and refreshes their cells. */
export async function saveRows(collection: string, rows: readonly { id: string; cell: string; expiresAt: Timestamp }[]): Promise<void> {
  const db = getFirestore();
  const now = Date.now();
  for (let i = 0; i < rows.length; i += 400) {
    const batch = db.batch();
    for (const r of rows.slice(i, i + 400)) {
      const ref = db.collection(collection).doc(r.id);
      if (r.expiresAt.toMillis() > now) batch.set(ref, r);
      else batch.delete(ref);
    }
    await batch.commit();
  }
  await Promise.all([...new Set(rows.map((r) => r.cell))].map((c) => rebuildCell(c)));
}

/** Every stored row in some cells. Expired ones may still be among them. */
export async function rowsIn<T>(collection: string, cells: readonly string[]): Promise<T[]> {
  const snap = await getFirestore().collection(collection).where("cell", "in", cells.slice(0, 30)).get();
  return snap.docs.map((d) => d.data() as T);
}

export interface JobRun {
  id: string;
  job: string;
  occurredAt: Timestamp;
  durationMs: number;
  ok: boolean;
  itemsRead: number;
  itemsWritten: number;
  costUsd: number;
  error: string | null;
  expiresAt: Timestamp;
}

export interface JobCounts {
  itemsRead: number;
  itemsWritten: number;
  costUsd: number;
}

const JOB_ROW_DAYS = 90;

/**
 * Runs one search or count and records how it went, so a source that stops working shows in the
 * admin console. A failure is recorded and swallowed: one broken source must not stop the others.
 */
export async function recordJob(job: string, work: (counts: JobCounts) => Promise<void>): Promise<JobRun> {
  const id = randomUUID();
  const occurredAt = Timestamp.now();
  const counts: JobCounts = { itemsRead: 0, itemsWritten: 0, costUsd: 0 };
  let error: string | null = null;
  try {
    await untraced(() => work(counts));
  } catch (err) {
    error = (err instanceof Error ? err.message : String(err)).slice(0, 300);
    counts.costUsd ||= (err as { costUsd?: number })?.costUsd ?? 0;
    logger.error("look-up failed", { job, runId: id, error });
  }
  const run: JobRun = {
    id, job, occurredAt, durationMs: Date.now() - occurredAt.toMillis(), ok: !error, ...counts, error,
    expiresAt: daysFrom(occurredAt, JOB_ROW_DAYS),
  };
  await getFirestore().collection(JOBS_COLLECTION).doc(id).set(run)
    .catch((err) => logger.error("could not record a job run", { job, error: String(err) }));
  return run;
}

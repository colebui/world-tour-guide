// What is stored for the hot meter and local events, and where.
//
//   hot_places/{id}    one row per scored place (adminApi GET /hot)
//   local_events/{id}  one row per event or weekly regular (adminApi GET /local-events)
//   now_cells/{cell}   a ready-to-send copy of both for one map cell; all the app ever reads
//   job_runs/{id}      one row per collector run (adminApi GET /jobs)
//
// Google's terms don't allow keeping Google Maps data beyond the place ID, so nothing here comes
// from Google except `placeId`. Names and coordinates come from the source that reported the place.

import { createHash, randomUUID } from "crypto";
import * as logger from "firebase-functions/logger";
import { getFirestore, Timestamp } from "firebase-admin/firestore";
import { untraced } from "../tracing";
import type { HotLevel, Trend } from "./score";
import type { Recurrence } from "./recurrence";

export const HOT_COLLECTION = "hot_places";
export const EVENTS_COLLECTION = "local_events";
export const CELLS_COLLECTION = "now_cells";
export const JOBS_COLLECTION = "job_runs";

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

export interface HotPlace {
  id: string;
  placeId: string | null;
  name: string;
  city: string | null;
  lat: number;
  lng: number;
  cell: string;
  category: HotCategory;
  score: number;
  level: HotLevel;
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

export interface LocalEvent {
  id: string;
  placeId: string | null;
  placeName: string;
  city: string | null;
  lat: number;
  lng: number;
  cell: string;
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
  /** Pulled by an editor in the admin console. A later collector run never brings it back. */
  hidden: boolean;
}

/** One map cell, as the app reads it. */
export interface CellDoc {
  cell: string;
  hot: HotPlace[];
  events: LocalEvent[];
  builtAt: Timestamp;
}

/** The same source item always gets the same id, so a later run updates its row. */
export function stableId(...parts: string[]): string {
  const key = parts.map((p) => p.normalize("NFKC").toLowerCase().replace(/\s+/g, " ").trim()).join("|");
  return createHash("sha256").update(key).digest("hex").slice(0, 24);
}

const MAX_HOT_PER_CELL = 60;
const MAX_EVENTS_PER_CELL = 200;

/** Rewrites a cell's ready-to-send copy from the source rows. */
export async function rebuildCell(cell: string, now = Timestamp.now()): Promise<void> {
  const db = getFirestore();
  const [hot, events] = await Promise.all([
    db.collection(HOT_COLLECTION).where("cell", "==", cell).get(),
    db.collection(EVENTS_COLLECTION).where("cell", "==", cell).get(),
  ]);
  const current = <T extends { expiresAt: Timestamp }>(d: FirebaseFirestore.QuerySnapshot) =>
    d.docs.map((x) => x.data() as T).filter((x) => x.expiresAt.toMillis() > now.toMillis());
  const doc: CellDoc = {
    cell,
    hot: current<HotPlace>(hot).filter((h) => h.level !== "none").sort((a, b) => b.score - a.score).slice(0, MAX_HOT_PER_CELL),
    events: current<LocalEvent>(events).filter((e) => !e.hidden).sort((a, b) => b.confidence - a.confidence).slice(0, MAX_EVENTS_PER_CELL),
    builtAt: now,
  };
  await db.collection(CELLS_COLLECTION).doc(cell).set(doc);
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
}

export interface JobCounts {
  itemsRead: number;
  itemsWritten: number;
  costUsd: number;
}

/**
 * Runs one collector and records how it went, so a source that stops working shows in the admin
 * console. A failure is recorded and swallowed: one broken source must not stop the others.
 */
export async function recordJob(job: string, work: (counts: JobCounts, runId: string) => Promise<void>): Promise<JobRun> {
  const id = randomUUID();
  const occurredAt = Timestamp.now();
  const counts: JobCounts = { itemsRead: 0, itemsWritten: 0, costUsd: 0 };
  let error: string | null = null;
  try {
    await untraced(() => work(counts, id));
  } catch (err) {
    error = (err instanceof Error ? err.message : String(err)).slice(0, 300);
    logger.error("collector failed", { job, runId: id, error });
  }
  const run: JobRun = { id, job, occurredAt, durationMs: Date.now() - occurredAt.toMillis(), ok: !error, ...counts, error };
  await getFirestore().collection(JOBS_COLLECTION).doc(id).set(run)
    .catch((err) => logger.error("could not record a job run", { job, error: String(err) }));
  return run;
}

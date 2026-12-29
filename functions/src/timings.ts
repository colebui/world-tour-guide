// /timings: how long things took on people's phones, which the server can't see by itself: a tap that
// opens a guide the phone already has never gets here. (Traces show the server's part: tracing.ts.)
//
//   POST { app_version, timings: [{ action, ms, cache?, network? }] }  -> { ok: true }
//
// One document per measurement in app_timings, which the admin console reads through adminApi
// GET /timings. Fields: docs/tracing.md.
//
// Privacy: a measurement is stored without the uid, a place or a position. The uid only counts toward a daily
// cap, and how many guides someone opened that were on their phone already (tokens.ts), without saying which
// or when. So the call isn't traced either.

import type { Request } from "firebase-functions/v2/https";
import type { Response } from "express";
import { getFirestore, Timestamp } from "firebase-admin/firestore";
import { HttpError, sendError } from "./auth";
import { authenticate } from "./gate";
import { countCall } from "./metering";
import { Tab } from "./tokens";

export const TIMINGS_COLLECTION = "app_timings";
const KEEP_DAYS = 90;
const MAX_TIMINGS = 50;
const MAX_MS = 10 * 60_000;

// What the app measures (Core/Telemetry/Perf.swift). Anything else in a report is dropped.
export const ACTIONS = [
  "launch_to_pins", // the app opens, and there are places on the map
  "tap_to_first_words", // a place is tapped, and its guide can be read
  "tap_to_photos", // ... and there's a photo of it
  "tap_to_guide", // ... and all of the text is there
  "listen_to_sound", // Listen is tapped, and a voice is heard
] as const;
const CACHES = ["hit", "miss"] as const; // was the guide on the phone already? For launch_to_pins: had iOS already started the app?
const NETWORKS = ["wifi", "cellular"] as const;

export interface Timing {
  action: (typeof ACTIONS)[number];
  durationMs: number;
  cache: (typeof CACHES)[number] | null;
  network: (typeof NETWORKS)[number] | null;
}

const oneOf = <T extends string>(value: unknown, allowed: readonly T[]): T | null =>
  allowed.includes(value as T) ? (value as T) : null;

/** The version of the app that a report is from, like "2.3". Throws 400 when it's missing. */
export function readRelease(appVersion: unknown): string {
  if (typeof appVersion !== "string" || !/^\d[\w.() -]{0,29}$/.test(appVersion)) {
    throw new HttpError(400, "bad_request", "app_version is required");
  }
  return appVersion;
}

/** Reads a report. Throws 400 when it isn't one; single measurements that make no sense are left out. */
export function parseTimings(body: unknown): { release: string; timings: Timing[] } {
  const { app_version, timings } = (body ?? {}) as Record<string, unknown>;
  const release = readRelease(app_version);
  if (!Array.isArray(timings)) throw new HttpError(400, "bad_request", "timings must be a list");
  return {
    release,
    timings: timings.slice(0, MAX_TIMINGS).flatMap((t: any) => {
      const action = oneOf(t?.action, ACTIONS);
      const ms = t?.ms;
      if (!action || typeof ms !== "number" || !(ms >= 0 && ms <= MAX_MS)) return [];
      return [{ action, durationMs: Math.round(ms), cache: oneOf(t.cache, CACHES), network: oneOf(t.network, NETWORKS) }];
    }),
  };
}

export async function timings(req: Request, res: Response): Promise<void> {
  if (req.method !== "POST") { res.status(405).json({ error: "Use POST" }); return; }
  try {
    const uid = await authenticate(req, null);
    const report = parseTimings(req.body);
    await countCall(uid, "timings");
    const db = getFirestore();
    const batch = db.batch();
    // When it arrived, not when it was measured: the console reads by time, and would miss late ones.
    const occurredAt = Timestamp.now();
    const expiresAt = Timestamp.fromMillis(occurredAt.toMillis() + KEEP_DAYS * 86_400_000);
    for (const timing of report.timings) {
      const ref = db.collection(TIMINGS_COLLECTION).doc();
      batch.set(ref, { id: ref.id, occurredAt, expiresAt, release: report.release, ...timing });
    }
    // Guides that were on the phone already. The server doesn't hear of them in any other way.
    const opened = report.timings.filter((t) => t.action === "tap_to_guide" && t.cache === "hit").length;
    await Promise.all([report.timings.length && batch.commit(), Tab.countReady(uid, "guide", opened)]);
    res.json({ ok: true });
  } catch (err) {
    sendError(res, err);
  }
}

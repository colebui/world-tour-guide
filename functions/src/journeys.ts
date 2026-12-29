// /journey: what someone does in the app, step by step, so the admin console can show where people stop during their
// free days. Every step, and what the console makes of them: docs/funnels.md.
//
//   POST { app_version, journey, began, age, steps: [{ n, at, visit, day, used?, screen?, step, detail? }] }  -> { ok: true }
//   POST { journey, forget: true }  -> { ok: true }   for someone who turned this off in the app
//
// One document per report in journeys, which the console reads through adminApi GET /journeys.
//
// The app knows its buttons, and this file doesn't: it only checks what a step looks like. So a new button needs no
// deploy here.
//
// Privacy: a journey goes by a random number that the app made up. It's stored without the uid, which only counts
// toward a daily cap, and the call isn't traced. A step says what was tapped, never which place, list or words. Times
// count from the journey's first step, and the only date is a day: other records have a uid and a time of day, and
// with one here too, anyone could tell whose journey it is. Comparing the seconds between two opened guides with those
// records can still tell, so this isn't anonymous, and no text should say that it is (docs/funnels.md, "Privacy").

import type { Request } from "firebase-functions/v2/https";
import type { Response } from "express";
import { getFirestore, Timestamp } from "firebase-admin/firestore";
import { HttpError, sendError } from "./auth";
import { authenticate } from "./gate";
import { countCall } from "./metering";
import { readRelease } from "./timings";

export const JOURNEYS_COLLECTION = "journeys";
const KEEP_DAYS = 90;
const DAY_MS = 86_400_000;
const MAX_STEPS = 100;
const MAX_SECONDS = 20 * 365 * 86_400;

/** How a journey began. Only `new` ones are someone's first look at the app. */
const BEGAN = [
  "new", // the app was installed, and nobody had used it on this phone
  "back", // installed again: iOS had kept the sign-in of the last time
  "update", // someone already used a version that didn't take note of steps
  "signed_out", // after signing out or deleting the account, on the same phone
] as const;

export interface Step {
  /** 1 for the journey's first step, and one more for each after that. */
  n: number;
  /** Seconds since the first step. */
  at: number;
  /** Goes up when the app is opened again after a while. */
  visit: number;
  /** 0 on the day of the first step, by the phone's calendar. */
  day: number;
  /** Free days used by then, or null when the app didn't know yet. */
  used: number | null;
  /** Where in the app it happened, like "map". */
  screen: string | null;
  /** Like "search.submitted". */
  step: string;
  /** One of a few words the app has for it, like "walk" for the way to get there. */
  detail: string | null;
}

export interface Report {
  release: string;
  journey: string;
  began: (typeof BEGAN)[number];
  /** The day of the first step, in UTC. */
  startedOn: string;
  steps: Step[];
}

const matches = (value: unknown, form: RegExp): value is string => typeof value === "string" && form.test(value);
const isWhole = (value: unknown, min: number, max: number): value is number =>
  Number.isInteger(value) && Number(value) >= min && Number(value) <= max;
const word = (value: unknown): string | null => (matches(value, /^[a-z0-9_]{1,40}$/) ? value : null);
const isJourney = (value: unknown): value is string => matches(value, /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/);

function readJourney(value: unknown): string {
  if (!isJourney(value)) throw new HttpError(400, "bad_request", "journey must be a UUID in lowercase");
  return value;
}

/** Reads a report. Throws 400 when it isn't one; single steps that make no sense are left out. */
export function parseJourney(body: unknown, now = Date.now()): Report {
  const { app_version, journey: id, began, age, steps } = (body ?? {}) as Record<string, unknown>;
  const release = readRelease(app_version), journey = readJourney(id);
  if (!BEGAN.includes(began as any)) throw new HttpError(400, "bad_request", "began is not known");
  if (!isWhole(age, 0, MAX_SECONDS)) throw new HttpError(400, "bad_request", "age must be in seconds");
  if (!Array.isArray(steps)) throw new HttpError(400, "bad_request", "steps must be a list");
  return {
    release, journey, began: began as Report["began"],
    startedOn: new Date(now - age * 1000).toISOString().slice(0, 10),
    steps: steps.slice(0, MAX_STEPS).flatMap((s: any) => {
      const isStep = isWhole(s?.n, 1, 1e6) && isWhole(s.at, 0, MAX_SECONDS) && isWhole(s.visit, 1, 1e5) && isWhole(s.day, 0, 1e4)
        && matches(s.step, /^[a-z]{2,20}\.[a-z_]{2,40}$/);
      if (!isStep) return [];
      const used = isWhole(s.used, 0, 100) ? s.used : null;
      return [{ n: s.n, at: s.at, visit: s.visit, day: s.day, used, screen: word(s.screen), step: s.step, detail: word(s.detail) }];
    }),
  };
}

/** For a new document: when it came, as far as we want to know, and when it's deleted. The console reads by the first. */
function stamps() {
  const endOfDay = new Date().setUTCHours(24, 0, 0, 0);
  return { occurredAt: Timestamp.fromMillis(endOfDay), expiresAt: Timestamp.fromMillis(endOfDay + KEEP_DAYS * DAY_MS) };
}

const journeys = () => getFirestore().collection(JOURNEYS_COLLECTION);
/** Says that a journey was deleted, to the console, which has a copy, and to a report that comes late. */
const deletedRef = (journey: string) => journeys().doc(`deleted_${journey}`);

export async function journey(req: Request, res: Response): Promise<void> {
  if (req.method !== "POST") { res.status(405).json({ error: "Use POST" }); return; }
  try {
    const uid = await authenticate(req, null);
    if (req.body?.forget === true) {
      const id = readJourney(req.body.journey);
      await countCall(uid, "journey");
      await deleteJourney(id);
      res.json({ ok: true });
      return;
    }
    const report = parseJourney(req.body);
    await countCall(uid, "journey");
    if (report.steps.length) {
      await getFirestore().runTransaction(async (tx) => {
        if ((await tx.get(deletedRef(report.journey))).exists) return;
        const ref = journeys().doc();
        tx.set(ref, { id: ref.id, ...stamps(), ...report });
      });
    }
    res.json({ ok: true });
  } catch (err) {
    sendError(res, err);
  }
}

/** Deletes all steps of a journey. Only the phone knows which one is its own. */
export async function deleteJourney(id: unknown): Promise<void> {
  if (!isJourney(id)) return; // an older app, or one that takes no note of steps
  const gone = deletedRef(id);
  await gone.set({ id: gone.id, ...stamps(), journey: id, deleted: true });
  for (;;) {
    const reports = (await journeys().where("journey", "==", id).limit(400).get()).docs.filter((doc) => doc.id !== gone.id);
    if (!reports.length) return;
    const batch = getFirestore().batch();
    for (const report of reports) batch.delete(report.ref);
    await batch.commit();
  }
}

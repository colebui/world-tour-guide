// /placeEvents: what's on at one place, such as a bar's karaoke every Thursday.
//
//   POST { place_id, tz_offset_minutes? } -> { events: [...], checked_at }
//
// When nobody asked about the place in the last two weeks, Claude looks it up right away, starting
// from the venue's own website. That takes about half a minute; after that everyone gets the stored
// answer. Someone who asks while it runs, such as a phone that lost its connection, waits for the
// same look-up, so it's paid for once. When none is possible, people still get what an area's search
// found there earlier, with `checked_at: null`.
//
// Like nearbyNow it keeps the uid and the place out of traces and logs.

import { setTimeout as wait } from "node:timers/promises";
import type { Request } from "firebase-functions/v2/https";
import type { Response } from "express";
import { getFirestore, Timestamp, type DocumentReference } from "firebase-admin/firestore";
import { HttpError, sendError } from "../auth";
import { authenticate, maySpend } from "../gate";
import { consumeQuietly } from "../metering";
import { fetchPlaceFacts, isValidPlaceId } from "../placeDetails";
import { GOOGLE_API_KEY } from "../secrets";
import { newUsageContext } from "../usage";
import { withinBudget } from "./budget";
import { cellOf } from "./cells";
import { checkEvents, searchVenueEvents } from "./findEvents";
import { saveEvents, toLocalEvent } from "./localEvents";
import { sameName } from "./matchPlace";
import { upcoming } from "./nearby";
import { localDateOf } from "./recurrence";
import { DAY_MS, daysFrom, EVENTS_COLLECTION, isOver, recordJob, saveRows, type JobCounts, type LocalEvent } from "./store";
import { timeZoneAt } from "./where";

export const CHECKS_COLLECTION = "venue_checks";
/** How long an answer is good for, also when nothing was found. */
const CHECK_DAYS = 14;
/** What one search is expected to use. Google already said where the place is. */
const COST = { usd: 0.12, matches: 0 };
const DAYS_AHEAD = 14;
const MAX_ROWS = 30;
/** A look-up that started longer ago than this has died: its search ends after 95 seconds. */
const RUN_MS = 110_000;
const POLL_MS = 1_500;

/** One row in `venue_checks`: a finished look-up, or one that is running. */
type Check = { checkedAt?: Timestamp; startedAt?: Timestamp; expiresAt: Timestamp } | undefined;

const isGood = (c: Check) => !!c?.checkedAt && !isOver(c.checkedAt, CHECK_DAYS);
const isRunning = (c: Check) => !!c?.startedAt && c.startedAt.toMillis() + RUN_MS > Date.now();

async function eventsAt(placeId: string): Promise<LocalEvent[]> {
  const rows = await getFirestore().collection(EVENTS_COLLECTION).where("placeId", "==", placeId).get();
  return rows.docs.map((d) => d.data() as LocalEvent);
}

async function searchVenue(placeId: string, counts: JobCounts): Promise<void> {
  const usage = newUsageContext("system", placeId);
  const place = await fetchPlaceFacts(placeId, GOOGLE_API_KEY.value(), usage);
  if (!place || place.lat === null || place.lng === null) throw new Error("Google doesn't know this place");
  const now = Timestamp.now();
  if (place.closed) {
    // Nothing is on there, whatever its old website says.
    await saveRows(EVENTS_COLLECTION, (await eventsAt(placeId)).map((e) => ({ ...e, expiresAt: now })));
    return;
  }
  const at = { lat: place.lat, lng: place.lng };
  const timeZone = timeZoneAt(at);
  const today = localDateOf(now.toDate(), timeZone);
  const answer = await withinBudget(COST, () => searchVenueEvents(
    { name: place.name, address: place.address ?? place.locality ?? "", website: place.website }, today, timeZone, usage));
  counts.costUsd = answer.costUsd;
  const found = checkEvents(answer, today).filter((e) => sameName(e.venue, place.name));
  counts.itemsRead = found.length;
  const spot = { placeId, ...at, cell: cellOf(at), locatedAt: now };
  counts.itemsWritten = await saveEvents(found.map((e) => toLocalEvent(e, spot, { city: place.locality, timeZone }, now)));
}

/** Marks a look-up as running. False when another request was just ahead. */
const start = (check: DocumentReference): Promise<boolean> => getFirestore().runTransaction(async (tx) => {
  const row = (await tx.get(check)).data() as Check;
  if (isGood(row) || isRunning(row)) return false;
  const now = Timestamp.now();
  tx.set(check, { startedAt: now, expiresAt: daysFrom(now, 1) });
  return true;
});

/** When the place was last looked up. Looks it up first when that is too long ago. */
async function checkVenue(req: Request, uid: string, placeId: string): Promise<Timestamp> {
  const check = getFirestore().collection(CHECKS_COLLECTION).doc(placeId);
  const read = async () => (await check.get()).data() as Check;
  let row = await read();
  if (!isGood(row) && !isRunning(row)) {
    await maySpend(req, "ai");
    await consumeQuietly(uid, Number(req.body?.tz_offset_minutes) || 0, "place_events");
    if (await start(check)) {
      const job = await recordJob("venue_events", (counts) => searchVenue(placeId, counts));
      await (job.ok ? check.set({ checkedAt: job.occurredAt, expiresAt: daysFrom(job.occurredAt, CHECK_DAYS) }) : check.delete());
    }
    row = await read();
  }
  while (isRunning(row)) {
    await wait(POLL_MS);
    row = await read();
  }
  if (!row?.checkedAt || !isGood(row)) throw new HttpError(503, "look_up_failed", "Couldn't look this up right now. Try again later.");
  return row.checkedAt;
}

export async function placeEvents(req: Request, res: Response): Promise<void> {
  if (req.method !== "POST") { res.status(405).json({ error: "Use POST" }); return; }
  try {
    const uid = await authenticate(req, null);
    const placeId = req.body?.place_id;
    if (!isValidPlaceId(placeId)) throw new HttpError(400, "bad_request", "place_id is not valid");
    let problem: unknown;
    const checkedAt = await checkVenue(req, uid, placeId).catch((err) => { problem = err; return null; });
    const now = new Date();
    const events = upcoming(await eventsAt(placeId), now, new Date(now.getTime() + DAYS_AHEAD * DAY_MS), true, MAX_ROWS);
    if (!checkedAt && !events.length) throw problem;
    res.json({ events, checked_at: checkedAt?.toDate().toISOString() ?? null });
  } catch (err) {
    sendError(res, err);
  }
}

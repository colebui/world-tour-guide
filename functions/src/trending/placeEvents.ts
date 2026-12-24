// /placeEvents: what's on at one place, such as a bar's karaoke every Thursday.
//
//   POST { place_id } -> { events: [...], checked_at }
//
// When nobody asked about the place in the last two weeks, Claude looks it up right away, starting
// from the venue's own website. That takes about half a minute; after that everyone gets the stored
// answer. Like nearbyNow it keeps the uid and the place out of traces and logs.

import type { Request } from "firebase-functions/v2/https";
import type { Response } from "express";
import { getFirestore, Timestamp } from "firebase-admin/firestore";
import { HttpError, sendError } from "../auth";
import { authenticate, maySpend } from "../gate";
import { countCall } from "../metering";
import { fetchPlaceFacts, isValidPlaceId } from "../placeDetails";
import { GOOGLE_API_KEY } from "../secrets";
import { newUsageContext, usageSaved, type UsageContext } from "../usage";
import { withinBudget } from "./budget";
import { cellOf } from "./cells";
import { checkEvents, searchVenueEvents } from "./findEvents";
import { saveEvents, toLocalEvent } from "./localEvents";
import { sameName } from "./matchPlace";
import { upcoming } from "./nearby";
import { localDateOf } from "./recurrence";
import { DAY_MS, daysFrom, EVENTS_COLLECTION, isOver, recordJob, type JobCounts, type LocalEvent } from "./store";
import { timeZoneAt } from "./where";

export const CHECKS_COLLECTION = "venue_checks";
/** How long an answer is good for, also when nothing was found. */
const CHECK_DAYS = 14;
/** What one search is expected to cost, in USD. */
const COST = 0.12;
const DAYS_AHEAD = 14;
const MAX_ROWS = 30;

async function lookUpVenue(placeId: string, usage: UsageContext, counts: JobCounts): Promise<void> {
  const place = await fetchPlaceFacts(placeId, GOOGLE_API_KEY.value(), usage);
  if (!place || place.lat === null || place.lng === null) throw new Error("Google doesn't know this place");
  const at = { lat: place.lat, lng: place.lng };
  const timeZone = timeZoneAt(at);
  const now = Timestamp.now();
  const today = localDateOf(now.toDate(), timeZone);
  const answer = await withinBudget(COST, () => searchVenueEvents(
    { name: place.name, address: place.address ?? place.locality ?? "", website: place.website }, today, timeZone, usage));
  counts.costUsd = answer.costUsd;
  const found = checkEvents(answer, today).filter((e) => sameName(e.venue, place.name));
  counts.itemsRead = found.length;
  const spot = { placeId, ...at, cell: cellOf(at), locatedAt: now };
  counts.itemsWritten = await saveEvents(found.map((e) => toLocalEvent(e, spot, { city: place.locality, timeZone }, now)));
}

export async function placeEvents(req: Request, res: Response): Promise<void> {
  if (req.method !== "POST") { res.status(405).json({ error: "Use POST" }); return; }
  try {
    const uid = await authenticate(req, null);
    const placeId = req.body?.place_id;
    if (!isValidPlaceId(placeId)) throw new HttpError(400, "bad_request", "place_id is not valid");
    const db = getFirestore();
    const check = db.collection(CHECKS_COLLECTION).doc(placeId);
    let checkedAt = (await check.get()).get("checkedAt") as Timestamp | undefined;
    if (!checkedAt || isOver(checkedAt, CHECK_DAYS)) {
      await countCall(uid, "place_events");
      const usage = newUsageContext("system", placeId);
      usage.setAside = await maySpend(req, COST);
      const job = await recordJob("venue_events", (counts) => lookUpVenue(placeId, usage, counts));
      await usageSaved(usage);
      if (!job.ok) throw new HttpError(503, "look_up_failed", "Couldn't look this up right now. Try again later.");
      checkedAt = job.occurredAt;
      await check.set({ checkedAt, expiresAt: daysFrom(checkedAt, CHECK_DAYS) });
    }
    const rows = await db.collection(EVENTS_COLLECTION).where("placeId", "==", placeId).get();
    const now = new Date();
    const until = new Date(now.getTime() + DAYS_AHEAD * DAY_MS);
    res.json({
      events: upcoming(rows.docs.map((d) => d.data() as LocalEvent), now, until, true, MAX_ROWS),
      checked_at: checkedAt.toDate().toISOString(),
    });
  } catch (err) {
    sendError(res, err);
  }
}

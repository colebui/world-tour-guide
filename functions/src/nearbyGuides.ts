// /nearbyGuides: the guides that are already written for the places on the map or in a list, so the
// phone has them before anyone taps. A guide on the phone opens at once; fetching one takes a second.
//
//   POST { place_ids: string[], tz_offset_minutes? }    at most 40, the likeliest taps first
//     -> { guides: [guide], previews: [{ place_id, summary, photo }], included_until }
//
// A place in neither list has no guide yet. Nothing gets written here, so a call costs next to nothing.
//
// Free days: opening a guide uses one up, and fetching ahead must not. So whole guides only go to
// people who can open any guide right now without spending a day (includedUntil in metering.ts). The
// phone may open them until `included_until`. Everyone else gets previews: the summary and the first
// photo, which a pin's card shows anyway.
//
// Privacy: a list of places near someone says where they are. As in walk.ts, the uid and the place IDs
// are never put in a trace or a log line.

import { promisify } from "node:util";
import { gzip } from "node:zlib";
import type { Request } from "firebase-functions/v2/https";
import type { Response } from "express";
import { getFirestore, type DocumentData, type QueryDocumentSnapshot } from "firebase-admin/firestore";
import { sendError } from "./auth";
import { authenticate } from "./gate";
import { forApp, needsPhotoCheck } from "./guide";
import { consumeQuietly, includedUntil } from "./metering";
import { inSpan } from "./tracing";
import { parsePlaceIds } from "./walk";

/** Whole guides in one reply, about 45 KB compressed. The rest of the list comes as previews. */
const MAX_GUIDES = 20;
const COMPRESS_FROM_BYTES = 2_000;

export type SavedGuide = DocumentData & { place_id: string };

/** Splits what's saved into whole guides and previews. Pure; tested. */
export function packGuides(saved: SavedGuide[], until: Date | null) {
  const guides: object[] = [];
  const previews: object[] = [];
  for (const guide of saved) {
    // Opening a guide that still needs photos makes the server look for them, so don't skip that.
    if (until && guides.length < MAX_GUIDES && !needsPhotoCheck(guide)) guides.push(forApp(guide));
    else previews.push({ place_id: guide.place_id, summary: guide.summary ?? "", photo: guide.photos?.[0] ?? null });
  }
  return { guides, previews, included_until: until?.toISOString() ?? null };
}

/** The saved guides for these places, in the order asked. */
function readGuides(ids: string[]): Promise<SavedGuide[]> {
  return inSpan("firestore.getAll places", "cache", async (span) => {
    const places = getFirestore().collection("places");
    const docs = ids.length ? await getFirestore().getAll(...ids.map((id) => places.doc(id))) : [];
    const found = docs.filter((d): d is QueryDocumentSnapshot => d.exists);
    span.setAttribute("wg.asked", ids.length);
    span.setAttribute("wg.found", found.length);
    return found.map((d) => ({ ...d.data(), place_id: d.id }));
  });
}

/** Sends JSON, compressed when the phone reads that. Prose shrinks to less than half. */
async function sendCompressed(req: Request, res: Response, body: object): Promise<void> {
  const json = Buffer.from(JSON.stringify(body));
  res.type("json").vary("Accept-Encoding");
  if (json.length < COMPRESS_FROM_BYTES || !/\bgzip\b/.test(req.get("Accept-Encoding") ?? "")) { res.send(json); return; }
  res.set("Content-Encoding", "gzip").send(await promisify(gzip)(json));
}

export async function nearbyGuides(req: Request, res: Response): Promise<void> {
  if (req.method !== "POST") { res.status(405).json({ error: "Use POST" }); return; }
  try {
    const uid = await authenticate(req, null);
    const ids = parsePlaceIds(req.body);
    const tzOffsetMinutes = Number(req.body?.tz_offset_minutes) || 0;
    const [saved, { user }] = await Promise.all([
      readGuides(ids),
      inSpan("metering", "metering", () => consumeQuietly(uid, tzOffsetMinutes, "nearby_guides")),
    ]);
    await sendCompressed(req, res, packGuides(saved, includedUntil(user, tzOffsetMinutes)));
  } catch (err) {
    sendError(res, err);
  }
}

// Writing guides before anyone asks for them, so a famous place opens at once for its first visitor
// too. adminApi (admin.ts) checks the key and hands these two paths over:
//
//   POST /guides/find   body { query }                      -> { place_id, name, address, famous, saved }
//   POST /guides        body { actor: { id, email? }, place_id, name }
//                                                           -> { name, tier, narrated, characters, credits, guide }
//
// Look the place up first and read the answer: Google can know one sight under several IDs, and only
// the main one has the reviews that make a place famous. POST /guides never replaces a guide.
// The spending ceilings hold here too. `credits` is what ElevenLabs says it charged.

import type { Request } from "firebase-functions/v2/https";
import { getFirestore } from "firebase-admin/firestore";
import { recordAudit } from "./audit";
import { HttpError, sendError } from "./auth";
import { maySpend } from "./gate";
import { forApp, GUIDE_USD } from "./guide";
import { fetchPlaceFacts, isValidPlaceId } from "./placeDetails";
import { parseQuery, searchText } from "./places";
import { GOOGLE_API_KEY } from "./secrets";
import { A, markError, traced } from "./tracing";
import { newUsageContext, SYSTEM_UID, usageSaved } from "./usage";
import { isFamous, writeGuide } from "./writeGuide";

const guideRef = (placeId: string) => getFirestore().collection("places").doc(placeId);

export async function findPlace(req: Request) {
  const usage = newUsageContext(SYSTEM_UID);
  const [found] = await searchText(parseQuery(req.body?.query), null, usage);
  if (!found) throw new HttpError(404, "place_not_found", "Google doesn't know a place by that name");
  const [facts, saved] = await Promise.all([fetchPlaceFacts(found.id, GOOGLE_API_KEY.value(), usage), guideRef(found.id).get()]);
  if (!facts) throw new HttpError(503, "google_unavailable", "Google didn't answer. Try again.");
  await usageSaved(usage);
  return { place_id: found.id, name: facts.name, address: found.address, famous: isFamous(facts), saved: saved.exists };
}

export const writeAhead = traced("writeAhead", async (req, res, root) => {
  try {
    const { actor, place_id, name } = req.body ?? {};
    if (!actor || typeof actor.id !== "string" || !actor.id) {
      throw new HttpError(400, "actor_required", "body.actor.id is required so the cost is attributable");
    }
    if (!isValidPlaceId(place_id) || typeof name !== "string" || !name) {
      throw new HttpError(400, "bad_request", "body.place_id and body.name are required, as POST /guides/find returned them");
    }
    root.setAttribute(A.PLACE_ID, place_id);
    const ref = guideRef(place_id);
    if ((await ref.get()).exists) throw new HttpError(409, "already_saved", "This place already has a guide");

    const usage = newUsageContext(SYSTEM_UID, place_id);
    usage.setAside = await maySpend(req, GUIDE_USD);
    const guide = await writeGuide(ref, { place_id, name: name.slice(0, 200) }, usage, root, Promise.resolve());
    const { characters = 0, credits = 0 } = usage.narrated ?? {};
    await recordAudit({
      action: "guide.write",
      actor: { type: "admin", id: actor.id, email: typeof actor.email === "string" ? actor.email : null },
      source: "admin_api",
      details: { placeId: place_id, tier: guide.tier, narrated: Boolean(guide.audio_url), characters, credits },
    });
    // writeGuide doesn't fail when saving does, because a reader would have the guide by then.
    if (!(await ref.get()).exists) throw new HttpError(502, "not_saved", `The guide wasn't saved. It cost ${credits} ElevenLabs credits.`);
    res.json({ name: guide.name, tier: guide.tier, narrated: Boolean(guide.audio_url), characters, credits, guide: forApp(guide) });
  } catch (err) {
    if (!(err instanceof HttpError)) markError(root, err);
    sendError(res, err);
  }
});

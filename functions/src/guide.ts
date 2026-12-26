// Place guides: open the saved one, or have a new one written (writeGuide.ts).
//
//   getPlaceContent     JSON   { source, content }
//   streamPlaceContent  SSE    what the app uses. The reply begins once we know that there will be a guide, before
//                              the first words, because the app asks again on a new connection when nothing
//                              comes for a while. Its events, each `data: {json}`:
//
//     {type:"photos", photos}                              photos, before the first words
//     {type:"partial", content}                            the text so far, about ten times a second
//     {type:"audio", audio_intro_url, audio_intro_ms}      the first sentences can be played, and later more of them
//     {type:"complete", source, content}                   all of the text. Comes again when photos
//                                                          or the full narration were added
//     {type:"error"}
//
// Both are plain handlers. api.ts serves them as routes, and index.ts also exports them under their own
// names, which is how the apps that are out there call them.

import * as logger from "firebase-functions/logger";
import { getFirestore, FieldValue, type DocumentData, type DocumentReference } from "firebase-admin/firestore";
import { SpanKind, type Span } from "@opentelemetry/api";
import { sendError, HttpError } from "./auth";
import { prepareBudget } from "./budget";
import { eventStream } from "./eventStream";
import { authenticate, admit, maySpend } from "./gate";
import { findPhotos, PHOTOS_VERSION } from "./photos";
import { isValidPlaceId } from "./placeDetails";
import { Tab, tokensFor } from "./tokens";
import { A, inSpan, markError, reached, type Handler } from "./tracing";
import { newUsageContext, usageSaved } from "./usage";
import { isLocalArticle, likeness } from "./wikipedia";
import { writeGuide, type Guide, type GuideEvents, type PlaceFromApp } from "./writeGuide";

/** About the most a new guide costs: a famous place, with a long article to read and the better, dearer narration. */
export const GUIDE_USD = 0.55;
/** Google's place types, such as "art_gallery". Anything else would only make the prompt longer. */
const PLACE_TYPE = /^[a-z][a-z0-9_]{0,49}$/;

/** Reads the body both endpoints take. Throws HttpError 400. */
export function parseGuideRequest(body: any): { place: PlaceFromApp; tzOffsetMinutes: number } {
  const { place_id, name, types, lat, lng, locality, tz_offset_minutes } = body ?? {};
  if (!place_id || !name) throw new HttpError(400, "place_id and name are required");
  if (!isValidPlaceId(place_id)) throw new HttpError(400, "place_id is not a Google place ID");
  const number = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : undefined);
  return {
    place: {
      place_id,
      name: String(name).slice(0, 200),
      types: Array.isArray(types) ? types.filter((t) => typeof t === "string" && PLACE_TYPE.test(t)).slice(0, 20) : undefined,
      lat: number(lat),
      lng: number(lng),
      locality: typeof locality === "string" && locality ? locality.slice(0, 200) : undefined,
    },
    tzOffsetMinutes: Number(tz_offset_minutes) || 0,
  };
}

/**
 * Checks the caller and their limits and reads the saved guide, all at once: the token checks, the
 * user's document and the guide are fetched in parallel. Reading a guide is free, and nothing is
 * sent until the limits allow it. Before a NEW guide costs money, `admission.recorded` must resolve.
 */
async function openGuide(req: Parameters<Handler>[0], root: Span) {
  const { place, tzOffsetMinutes } = parseGuideRequest(req.body);
  root.setAttribute(A.PLACE_ID, place.place_id);
  const ref = getFirestore().collection("places").doc(place.place_id);
  const lookup = readSaved(ref, root);
  lookup.catch(() => undefined); // if the caller is refused first, nobody awaits this
  prepareBudget(); // needed if the guide turns out to be new
  const uid = await authenticate(req, root);
  const usage = newUsageContext(uid, place.place_id);
  // Nobody knows yet whether the place is a famous one, which takes more tokens.
  const tab = (usage.tab = new Tab(uid, "guide", { most: tokensFor("famous_guide") }));
  const admission = admit(req, uid, {
    tzOffsetMinutes,
    tab,
    isCacheMiss: lookup.then(async (snap) => {
      if (!snap.exists) usage.setAside = await maySpend(req, GUIDE_USD); // a refusal here comes before any charge
      return !snap.exists;
    }),
  });
  admission.recorded.catch(() => usageSaved(usage)); // past their own limits, so nothing gets spent
  await admission.allowed;
  const saved = (await lookup).data() ?? null;
  if (saved?.tier === "premium") tab.action = "famous_guide";
  if (saved) tab.ready();
  return { place, ref, usage, admission, saved };
}

/** Has a new guide written. When that fails, opening it doesn't cost a free day either. */
async function writeNew(
  { place, ref, usage, admission }: Awaited<ReturnType<typeof openGuide>>, root: Span, events?: GuideEvents
): Promise<Guide> {
  try {
    return await writeGuide(ref, place, usage, root, admission.recorded, events);
  } catch (err) {
    await admission.giveBackDay();
    throw err;
  }
}

function readSaved(ref: DocumentReference, root: Span) {
  return inSpan("firestore.get places", "cache", async (span) => {
    const snap = await ref.get();
    span.setAttribute(A.CACHE, snap.exists ? "hit" : "miss");
    root.setAttribute(A.CACHE, snap.exists ? "hit" : "miss");
    return snap;
  }, { kind: SpanKind.CLIENT, attributes: { "db.system.name": "firestore", "db.collection.name": "places" } });
}

export const getPlaceContent: Handler = async (req, res, root) => {
  if (req.method !== "POST") { res.status(405).json({ error: "Use POST" }); return; }
  try {
    const opened = await openGuide(req, root);
    const { ref, usage, admission, saved } = opened;
    if (saved) {
      const [withPhotos] = await Promise.all([addMissingPhotos(ref, saved), admission.recorded, usageSaved(usage)]);
      root.addEvent("wg.first_byte");
      markSaved(root, saved);
      res.json({ source: "cache", content: forApp(withPhotos ?? saved) });
      return;
    }
    const guide = await writeNew(opened, root);
    res.json({ source: "generated", content: forApp(guide) });
  } catch (err) {
    if (!(err instanceof HttpError)) markError(root, err);
    sendError(res, err);
  }
};

export const streamPlaceContent: Handler = async (req, res, root) => {
  if (req.method !== "POST") { res.status(405).json({ error: "Use POST" }); return; }
  const { begin, send } = eventStream(res);
  try {
    const opened = await openGuide(req, root);
    const { ref, usage, admission, saved } = opened;
    if (saved) {
      send({ type: "complete", source: "cache", content: forApp(saved) });
      root.addEvent("wg.first_byte");
      markSaved(root, saved);
      // The reader already has the guide. Finish the bookkeeping before the server may be frozen.
      const [withPhotos] = await Promise.all([
        addMissingPhotos(ref, saved),
        admission.recorded.catch((err) => logger.warn("charge not saved for a saved guide", { uid: usage.uid, err: String(err) })),
        usageSaved(usage),
      ]);
      if (withPhotos) send({ type: "complete", source: "cache", content: forApp(withPhotos) });
    } else {
      const guide = await writeNew(opened, root, {
        started: begin,
        photos: (photos) => send({ type: "photos", photos }),
        partial: (content) => send({ type: "partial", content }),
        text: (written) => send({ type: "complete", source: "generated", content: forApp(written) }),
        opening: (opening) => send({ type: "audio", ...opening }),
      });
      send({ type: "complete", source: "generated", content: forApp(guide) });
    }
  } catch (err) {
    if (!(err instanceof HttpError)) markError(root, err);
    // Until the reply begins it can still be a real status, such as 401, 402, 404 or 429.
    if (!res.headersSent) { sendError(res, err); return; }
    logger.error("streamPlaceContent failed", err as Error);
    send({ type: "error" });
  }
  res.end();
};

/** A guide without its `meta`, which is for us: sources, versions and timestamps. */
export const forApp = ({ meta: _meta, ...guide }: Guide | DocumentData) => guide;

/** With a saved guide everything it has arrives in one go. */
function markSaved(root: Span, saved: DocumentData): void {
  reached(root, "firstWordsMs", "guideMs");
  if (saved.photos?.length) reached(root, "photosMs");
  if (saved.audio_url) reached(root, "firstAudioMs");
}

/** True when opening this guide would look for photos once more (see below). */
export const needsPhotoCheck = (saved: DocumentData): boolean =>
  !saved.photos?.length && Boolean(saved.name) && Number(saved.meta?.photos_check_version ?? 0) < PHOTOS_VERSION;

/**
 * Guides written while Wikimedia refused our photo searches were saved without photos. When one is
 * opened, look once more and save what we find. `meta.photos_check_version` marks a completed look
 * with the current photo code, so a place that really has no photos is looked up once per version.
 * When Wikimedia doesn't answer the mark stays off, and the next visit tries again.
 * Returns the guide with its new photos, or null when nothing changed. Never throws.
 */
async function addMissingPhotos(ref: DocumentReference, saved: DocumentData): Promise<DocumentData | null> {
  if (!needsPhotoCheck(saved)) return null;
  try {
    const article = articleOf(saved);
    const isLocal = article !== null && (await isLocalArticle(article));
    const { photos, failed } = await findPhotos({ name: String(saved.name) }, isLocal ? article : null);
    if (failed) return null;
    await ref.update({
      photos,
      "meta.photos_checked_at": FieldValue.serverTimestamp(),
      "meta.photos_check_version": PHOTOS_VERSION,
    });
    logger.info("photos added to a saved guide", { place_id: ref.id, count: photos.length });
    return photos.length ? { ...saved, photos } : null;
  } catch (err) {
    logger.warn("photos not saved", { place_id: ref.id, err: String(err) }); // the guide is fine without
    return null;
  }
}

/**
 * The Wikipedia article a saved guide was written from, going by its link. Before December 24, 2026
 * one shared word was enough to pick an article, so the names are compared again.
 */
function articleOf(saved: DocumentData): string | null {
  const link = /^https:\/\/en\.wikipedia\.org\/wiki\/([^?#]+)/.exec(String(saved.meta?.sources?.[0] ?? ""));
  if (!link) return null;
  try {
    const title = decodeURIComponent(link[1]).replace(/_/g, " ");
    return likeness(title, String(saved.name)) >= 1.2 ? title : null;
  } catch {
    return null; // not a link we can read
  }
}

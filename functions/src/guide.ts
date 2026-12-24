// Place guides: open the saved one, or have a new one written (writeGuide.ts).
//
//   getPlaceContent     JSON   { source, content }
//   streamPlaceContent  SSE    what the app uses. Its events, each `data: {json}`:
//
//     {type:"photos", photos}                              photos, before the first words
//     {type:"partial", content}                            the text so far, about ten times a second
//     {type:"audio", audio_intro_url, audio_intro_ms}      the first sentences can be played
//     {type:"complete", source, content}                   all of the text. Comes again when photos
//                                                          or the full narration were added
//     {type:"error"}
//
// Both are plain handlers. api.ts serves them to the app; index.ts also exports them under their
// old function names for builds of the app from before December 2026.

import * as logger from "firebase-functions/logger";
import { getFirestore, FieldValue, type DocumentData, type DocumentReference } from "firebase-admin/firestore";
import { SpanKind, type Span } from "@opentelemetry/api";
import type { Response } from "express";
import { sendError, HttpError } from "./auth";
import { prepareBudget } from "./budget";
import { authenticate, admit, maySpend } from "./gate";
import { findPhotos, PHOTOS_VERSION } from "./photos";
import { isValidPlaceId } from "./placeDetails";
import { A, inSpan, markError, reached, type Handler } from "./tracing";
import { likeness } from "./wikipedia";
import { writeGuide, type Guide, type PlaceFromApp } from "./writeGuide";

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
      types: Array.isArray(types) ? types.map(String).slice(0, 20) : undefined,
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
  const admission = admit(uid, {
    tzOffsetMinutes,
    isCacheMiss: lookup.then(async (snap) => {
      if (!snap.exists) await maySpend(req, "ai"); // a refusal here comes before any charge
      return !snap.exists;
    }),
  });
  await admission.allowed;
  return { place, ref, uid, admission, saved: (await lookup).data() ?? null };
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
    const { place, ref, uid, admission, saved } = await openGuide(req, root);
    if (saved) {
      const [withPhotos] = await Promise.all([addMissingPhotos(ref, saved), admission.recorded]);
      root.addEvent("wg.first_byte");
      markSaved(root, saved);
      res.json({ source: "cache", content: forApp(withPhotos ?? saved) });
      return;
    }
    const guide = await writeGuide(ref, place, uid, root, admission.recorded);
    res.json({ source: "generated", content: forApp(guide) });
  } catch (err) {
    if (!(err instanceof HttpError)) markError(root, err);
    sendError(res, err);
  }
};

export const streamPlaceContent: Handler = async (req, res, root) => {
  if (req.method !== "POST") { res.status(405).json({ error: "Use POST" }); return; }
  const send = eventStream(res);
  try {
    const { place, ref, uid, admission, saved } = await openGuide(req, root);
    if (saved) {
      send({ type: "complete", source: "cache", content: forApp(saved) });
      root.addEvent("wg.first_byte");
      markSaved(root, saved);
      // The reader already has the guide. Finish the bookkeeping before the server may be frozen.
      const [withPhotos] = await Promise.all([
        addMissingPhotos(ref, saved),
        admission.recorded.catch((err) => logger.warn("charge not saved for a saved guide", { uid, err: String(err) })),
      ]);
      if (withPhotos) send({ type: "complete", source: "cache", content: forApp(withPhotos) });
    } else {
      const guide = await writeGuide(ref, place, uid, root, admission.recorded, {
        photos: (photos) => send({ type: "photos", photos }),
        partial: (content) => send({ type: "partial", content }),
        text: (written) => send({ type: "complete", source: "generated", content: forApp(written) }),
        opening: (opening) => send({ type: "audio", ...opening }),
      });
      send({ type: "complete", source: "generated", content: forApp(guide) });
    }
  } catch (err) {
    if (!(err instanceof HttpError)) markError(root, err);
    // Until the first event is sent the reply can still be a real status: 401, 402, 429 or 500.
    if (!res.headersSent) { sendError(res, err); return; }
    logger.error("streamPlaceContent failed", err as Error);
    send({ type: "error" });
  }
  res.end();
};

/** Sends server-sent events. The reply becomes a stream with the first one. */
function eventStream(res: Response) {
  return (event: object) => {
    if (!res.headersSent) {
      res.setHeader("Content-Type", "text/event-stream");
      res.setHeader("Cache-Control", "no-cache");
      res.setHeader("X-Accel-Buffering", "no");
    }
    res.write(`data: ${JSON.stringify(event)}\n\n`);
  };
}

/**
 * A guide without its `meta`, which is for us: sources, versions and timestamps. `needs_photos` means
 * that opening it once more may bring photos, so the phone shouldn't keep it for long.
 */
export function forApp(saved: Guide | DocumentData) {
  const { meta: _meta, ...guide } = saved;
  return needsPhotoCheck(saved) ? { ...guide, needs_photos: true } : guide;
}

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
    const { photos, failed } = await findPhotos({ name: String(saved.name) }, articleOf(saved));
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

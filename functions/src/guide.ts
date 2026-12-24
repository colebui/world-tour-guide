// Place guides: look the place up in the Firestore cache, and write a new guide on a miss.
//
//   getPlaceContent     JSON      { source, content }
//   streamPlaceContent  SSE       partial ... complete (what the app uses)
//
// Both are plain handlers. api.ts serves them to the app; index.ts also exports them under their
// old function names for builds of the app from before December 2026.

import * as logger from "firebase-functions/logger";
import { getFirestore, FieldValue } from "firebase-admin/firestore";
import { parse as partialParse } from "partial-json";
import { SpanKind, type Span } from "@opentelemetry/api";
import { GUIDE_SCHEMA, SYSTEM_PROMPT, buildUserPrompt, PROMPT_VERSION } from "./prompt";
import { CLAUDE_MODEL, runClaude, type OnText } from "./claude";
import { ELEVENLABS_API_KEY, GOOGLE_API_KEY, OPENAI_API_KEY } from "./secrets";
import { fetchWikipediaGrounding } from "./wikipedia";
import { fetchPhotos } from "./photos";
import { fetchPlaceFacts, isValidPlaceId, type PlaceFacts } from "./placeDetails";
import { generateAndStoreAudio, buildNarrationScript } from "./tts";
import { sendError, HttpError } from "./auth";
import { authenticate, admit, maySpend } from "./gate";
import { newUsageContext, UsageContext } from "./usage";
import { A, inSpan, markError, type Handler } from "./tracing";

const MODEL: string = CLAUDE_MODEL;          // standard text model
const PREMIUM_MODEL: string = CLAUDE_MODEL;  // bigger model for famous places; falls back to MODEL on error
const PREMIUM_REVIEW_THRESHOLD = 10000;
const GUIDE_MAX_TOKENS = 20000; // about 16,000 for thinking, the rest for the JSON

const places = () => getFirestore().collection("places");

type Tier = "standard" | "premium";

interface GuideRequest {
  place_id: string;
  name: string;
  types: unknown;
  lat: unknown;
  lng: unknown;
  locality: unknown;
  tzOffsetMinutes: number;
}

/** Validates the body both endpoints take. Throws HttpError 400. */
function parseGuideRequest(body: any): GuideRequest {
  const { place_id, name, types, lat, lng, locality, tz_offset_minutes } = body ?? {};
  if (!place_id || !name) throw new HttpError(400, "place_id and name are required");
  if (!isValidPlaceId(place_id)) throw new HttpError(400, "place_id is not a Google place ID");
  return { place_id, name, types, lat, lng, locality, tzOffsetMinutes: Number(tz_offset_minutes) || 0 };
}

export const getPlaceContent: Handler = async (req, res, root) => {
  if (req.method !== "POST") {
    res.status(405).json({ error: "Use POST" });
    return;
  }
  try {
    const place = parseGuideRequest(req.body);
    const ref = places().doc(place.place_id);
    root.setAttribute(A.PLACE_ID, place.place_id);

    const { uid, snap, admission } = await openGuide(ref, place, req, root);
    await admission.recorded;
    if (snap.exists) {
      logger.info("cache hit", { place_id: place.place_id, uid });
      res.json({ source: "cache", content: (await backfillPhotos(ref, snap.data()!)) ?? snap.data()! });
      return;
    }
    res.json({ source: "generated", content: await createGuide(place, uid, root) });
  } catch (err) {
    if (err instanceof HttpError) { sendError(res, err); return; }
    logger.error("getPlaceContent failed", err as Error);
    markError(root, err);
    res.status(500).json({ error: "generation failed" });
  }
};

// ---- Traced pipeline steps (see tracing.ts and docs/tracing.md) --------------------------------

/**
 * Checks the caller and their limits and reads the saved guide, all at once: the token checks, the
 * user's document and the guide are fetched in parallel. Reading a guide is free, and nothing is
 * sent until the limits allow it. Before writing a NEW guide, callers must await
 * `admission.recorded`, because that costs money.
 */
async function openGuide(
  ref: FirebaseFirestore.DocumentReference,
  place: GuideRequest,
  req: Parameters<Handler>[0],
  root: Span
) {
  const lookup = cacheGet(ref, root);
  lookup.catch(() => undefined); // if the caller is refused first, nobody awaits this
  const uid = await authenticate(req, root);
  const admission = admit(uid, {
    tzOffsetMinutes: place.tzOffsetMinutes,
    isCacheMiss: lookup.then(async (snap) => {
      if (!snap.exists) await maySpend(req, "ai"); // a refusal here comes before any charge
      return !snap.exists;
    }),
  });
  await admission.allowed;
  return { uid, admission, snap: await lookup };
}

async function cacheGet(ref: FirebaseFirestore.DocumentReference, root: Span) {
  return inSpan("firestore.get places", "cache", async (span) => {
    const snap = await ref.get();
    span.setAttribute(A.CACHE, snap.exists ? "hit" : "miss");
    root.setAttribute(A.CACHE, snap.exists ? "hit" : "miss");
    return snap;
  }, { kind: SpanKind.CLIENT, attributes: { "db.system.name": "firestore", "db.collection.name": "places" } });
}

async function cacheSet(ref: FirebaseFirestore.DocumentReference, record: FirebaseFirestore.DocumentData) {
  await inSpan("firestore.set places", "cache", () => ref.set(record).then(() => undefined), {
    kind: SpanKind.CLIENT, attributes: { "db.system.name": "firestore", "db.collection.name": "places" },
  });
}

interface Subject {
  name: string;
  types?: string[];
  lat?: number;
  lng?: number;
  locality?: string;
}

/**
 * Looks the place up on Google and returns what the guide is written about. A guide is cached
 * under the place ID and served to everyone, so it must describe Google's place, not whatever name
 * the caller sent. If the lookup fails, the app's values are used for this one response and
 * `facts` is null, which tells the caller not to cache the result.
 */
async function lookupPlace(
  place_id: string,
  fromApp: { name: unknown; types: unknown; lat: unknown; lng: unknown; locality: unknown },
  usage: UsageContext
): Promise<{ facts: PlaceFacts | null; subject: Subject }> {
  const facts = await fetchPlaceFacts(place_id, GOOGLE_API_KEY.value(), usage);
  if (facts) {
    return {
      facts,
      subject: {
        name: facts.name,
        types: facts.types,
        lat: facts.lat ?? undefined,
        lng: facts.lng ?? undefined,
        locality: facts.locality ?? undefined,
      },
    };
  }
  logger.warn("place lookup failed; using the app's details and not caching this guide", { place_id });
  const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : undefined);
  return {
    facts: null,
    subject: {
      name: String(fromApp.name).slice(0, 200),
      types: Array.isArray(fromApp.types) ? fromApp.types.map(String).slice(0, 20) : undefined,
      lat: num(fromApp.lat),
      lng: num(fromApp.lng),
      locality: typeof fromApp.locality === "string" && fromApp.locality ? fromApp.locality.slice(0, 200) : undefined,
    },
  };
}

// Decides the quality tier from the place's Google review count. The count itself is used only
// transiently here — it is NOT persisted, to respect Google Places' caching terms.
function decideTier(facts: PlaceFacts | null): Tier {
  return (facts?.reviewCount ?? 0) > PREMIUM_REVIEW_THRESHOLD ? "premium" : "standard";
}

/**
 * Guides cached while photo lookups were broken were saved with no photos (Commons throttling
 * us, then Commons adding tracking parameters that our file-type filter rejected). On a cache
 * hit, try once more for those and save what we find. `meta.photos_check_version` marks a
 * completed attempt with the current photo code, so a place that really has no Commons photos is
 * looked up once per version, and bumping PHOTO_CHECK_VERSION re-checks every empty guide.
 * A failed attempt (Commons refusing) leaves the mark off, so the next visit retries.
 * Returns the guide with its new photos, or null when nothing changed.
 */
const PHOTO_CHECK_VERSION = 2;

async function backfillPhotos(
  ref: FirebaseFirestore.DocumentReference,
  doc: FirebaseFirestore.DocumentData
): Promise<FirebaseFirestore.DocumentData | null> {
  const hasPhotos = Array.isArray(doc.photos) && doc.photos.length > 0;
  if (hasPhotos || Number(doc.meta?.photos_check_version ?? 0) >= PHOTO_CHECK_VERSION) return null;
  const queries: string[] = Array.isArray(doc.photo_queries) && doc.photo_queries.length
    ? doc.photo_queries
    : doc.name ? [String(doc.name)] : [];
  if (!queries.length) return null;

  try {
    return await inSpan("photos.backfill", "photos", async (span) => {
      const { photos, failed } = await fetchPhotos(queries, 4);
      span.setAttribute("wg.photos.count", photos.length);
      if (failed) return null;
      await ref.update({
        photos,
        "meta.photos_checked_at": FieldValue.serverTimestamp(),
        "meta.photos_check_version": PHOTO_CHECK_VERSION,
      });
      logger.info("photos backfilled", { place_id: ref.id, count: photos.length });
      return photos.length ? { ...doc, photos } : null;
    });
  } catch (e) {
    // Never let a photo retry break a cache hit: serve the guide as it was.
    logger.warn("photo backfill failed", e as Error);
    return null;
  }
}

// Builds the final cache record: photos + narration audio (in parallel) + provenance.
async function buildRecord(
  place_id: string,
  name: string,
  content: any,
  wikiUrl: string | null,
  tier: Tier,
  modelUsed: string,
  usage: UsageContext
) {
  const queries: string[] = Array.isArray(content.photo_queries) && content.photo_queries.length
    ? content.photo_queries
    : [name];

  const [photos, audioUrl] = await Promise.all([
    inSpan("photos.commons", "photos", async (span) => {
      const { photos: found } = await fetchPhotos(queries, 4);
      span.setAttribute("wg.photos.count", found.length);
      return found;
    }),
    generateAndStoreAudio(String(place_id), buildNarrationScript(content), tier, {
      openai: OPENAI_API_KEY.value(),
      elevenlabs: ELEVENLABS_API_KEY.value(),
    }, usage),
  ]);

  return {
    ...content,
    place_id: String(place_id),
    photos,
    audio_url: audioUrl,
    tier,
    meta: {
      prompt_version: PROMPT_VERSION,
      model: modelUsed,
      generated_at: FieldValue.serverTimestamp(),
      sources: wikiUrl ? [wikiUrl] : [],
    },
  };
}

// Writes the guide, trying the premium model first for famous places and falling back to the
// standard model if the premium one fails.
async function generateGuide(tier: Tier, userPrompt: string, usage: UsageContext, onText?: OnText) {
  const attempt = async (model: string) => {
    const reply = await runClaude({
      model,
      system: SYSTEM_PROMPT,
      messages: [{ role: "user", content: userPrompt }],
      maxTokens: GUIDE_MAX_TOKENS,
      schema: GUIDE_SCHEMA,
      operation: "place_content",
      usage,
      spanAttributes: { "wg.prompt_version": PROMPT_VERSION },
    }, onText);
    return { content: JSON.parse(reply.text), model: reply.model };
  };
  const model = tier === "premium" ? PREMIUM_MODEL : MODEL;
  try {
    return await attempt(model);
  } catch (err) {
    if (model === MODEL) throw err;
    logger.warn(`premium model ${model} failed, falling back to ${MODEL}`, err as Error);
    return attempt(MODEL);
  }
}

/** Writes a new guide and saves it. `onText` receives the model's JSON as it arrives. */
async function createGuide(place: GuideRequest, uid: string, root: Span, onText?: OnText) {
  const { place_id } = place;
  logger.info("cache miss -> generating", { place_id, uid });
  const usage = newUsageContext(uid, place_id);
  root.setAttribute(A.REQUEST_ID, usage.requestId);

  // Google's facts about the place + tier (by review count) + Wikipedia grounding (best-effort)
  const { facts, subject } = await lookupPlace(place_id, place, usage);
  const tier = decideTier(facts);
  usage.tier = tier;
  root.setAttribute(A.TIER, tier);
  const wiki = await fetchWikipediaGrounding(subject.name, subject.locality, subject.lat, subject.lng);
  if (wiki) logger.info("grounded in wikipedia", { title: wiki.title });

  // The text (premium model for famous places, with fallback), then photos + audio + provenance
  const userPrompt = buildUserPrompt({ place_id, ...subject, wikipediaExtract: wiki?.extract });
  const { content, model: modelUsed } = await generateGuide(tier, userPrompt, usage, onText);
  const record = await buildRecord(place_id, subject.name, content, wiki?.url ?? null, tier, modelUsed, usage);
  if (facts) await cacheSet(places().doc(place_id), record);
  return record;
}

// Streaming variant of getPlaceContent. Emits SSE events:
//   {type:"partial", content}   - growing snapshot of the guide as it generates
//   {type:"complete", source, content} - final doc (also written to the cache)
//   {type:"error"}
// A saved guide is sent as soon as the limits are checked. If it is missing photos and we find some
// now, a second "complete" with the photos follows.
export const streamPlaceContent: Handler = async (req, res, root) => {
  if (req.method !== "POST") {
    res.status(405).json({ error: "Use POST" });
    return;
  }

  // Auth, limits and the cache lookup run BEFORE we commit to an SSE 200, so a limit violation
  // still returns a real HTTP status (401/402/429).
  let place: GuideRequest;
  let opened: Awaited<ReturnType<typeof openGuide>>;
  try {
    place = parseGuideRequest(req.body);
    root.setAttribute(A.PLACE_ID, place.place_id);
    opened = await openGuide(places().doc(place.place_id), place, req, root);
    if (!opened.snap.exists) await opened.admission.recorded;
  } catch (err) {
    sendError(res, err);
    return;
  }
  const { uid, snap, admission } = opened;

  res.setHeader("Content-Type", "text/event-stream");
  res.setHeader("Cache-Control", "no-cache");
  res.setHeader("X-Accel-Buffering", "no");
  res.flushHeaders();
  const send = (event: object) => res.write(`data: ${JSON.stringify(event)}\n\n`);

  if (snap.exists) {
    logger.info("stream cache hit", { place_id: place.place_id });
    const saved = snap.data()!;
    send({ type: "complete", source: "cache", content: saved });
    root.addEvent("wg.first_byte");
    // The reader already has the guide. Finish the bookkeeping before the instance may be frozen.
    const [withPhotos] = await Promise.all([
      backfillPhotos(snap.ref, saved),
      admission.recorded.catch((err) => logger.warn("charge not saved for a cache hit", { uid, err: String(err) })),
    ]);
    if (withPhotos) send({ type: "complete", source: "cache", content: withPhotos });
    res.end();
    return;
  }

  try {
    let lastEmit = 0;
    const record = await createGuide(place, uid, root, (_delta, soFar) => {
      const now = Date.now();
      if (now - lastEmit < 150) return;
      lastEmit = now;
      try {
        send({ type: "partial", content: partialParse(soFar) });
      } catch { /* not yet parseable; keep accumulating */ }
    });
    send({ type: "complete", source: "generated", content: record });
  } catch (err) {
    logger.error("streamPlaceContent failed", err as Error);
    // The SSE response is already a 200, so mark the trace failed explicitly.
    markError(root, err);
    send({ type: "error" });
  }
  res.end();
};

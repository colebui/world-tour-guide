// World Guide backend — Phase 1 walking skeleton.
//
// Single HTTPS endpoint `getPlaceContent`:
//   1. Look up places/{place_id} in Firestore (the cache).
//   2. Cache hit  -> return stored content.
//   3. Cache miss -> call Claude, store the result, return it.
//
// The Anthropic key (guide text, see claude.ts) and the OpenAI key (standard narration, see tts.ts)
// are Cloud Functions SECRETS and never leave the backend. Set each once with, for example:
//   firebase functions:secrets:set ANTHROPIC_API_KEY

import { onRequest } from "firebase-functions/v2/https";
import { defineSecret } from "firebase-functions/params";
import * as logger from "firebase-functions/logger";
import { initializeApp } from "firebase-admin/app";
import { getFirestore, FieldValue } from "firebase-admin/firestore";
import { parse as partialParse } from "partial-json";
import { GUIDE_SCHEMA, SYSTEM_PROMPT, buildUserPrompt, PROMPT_VERSION } from "./prompt";
import { ANTHROPIC_API_KEY, CLAUDE_MODEL, runClaude, type OnText } from "./claude";
import { fetchWikipediaGrounding } from "./wikipedia";
import { fetchPhotos } from "./photos";
import { fetchPlaceFacts, isValidPlaceId, type PlaceFacts } from "./placeDetails";
import { generateAndStoreAudio, buildNarrationScript } from "./tts";
import { requireUser, requireAppCheck, sendError, HttpError } from "./auth";
import { checkAndConsume, isSubscribed } from "./metering";
import { anonymizeUsage, newUsageContext, recordAudit, UsageContext } from "./usage";
import { SpanKind, type Span } from "@opentelemetry/api";
import { A, anonymizeTraces, inSpan, markError, traced } from "./tracing";

export { revenuecatWebhook } from "./revenuecat";
export { adminApi } from "./admin";
export { itineraryChat } from "./chat";
export { walkHighlights, walkReport } from "./walk";

initializeApp();
const db = getFirestore();

const OPENAI_API_KEY = defineSecret("OPENAI_API_KEY"); // standard-tier narration only
const ELEVENLABS_API_KEY = defineSecret("ELEVENLABS_API_KEY");
const GOOGLE_API_KEY = defineSecret("GOOGLE_API_KEY"); // server key for review-count lookup

const MODEL: string = CLAUDE_MODEL;          // standard text model
const PREMIUM_MODEL: string = CLAUDE_MODEL;  // bigger model for famous places; falls back to MODEL on error
const PREMIUM_REVIEW_THRESHOLD = 10000;
const GUIDE_MAX_TOKENS = 20000; // about 16,000 for thinking, the rest for the JSON
const SECRETS = [ANTHROPIC_API_KEY, OPENAI_API_KEY, ELEVENLABS_API_KEY, GOOGLE_API_KEY];

type Tier = "standard" | "premium";

export const getPlaceContent = onRequest(
  { secrets: SECRETS, cors: true, timeoutSeconds: 120 },
  traced("getPlaceContent", async (req, res, root) => {
    if (req.method !== "POST") {
      res.status(405).json({ error: "Use POST" });
      return;
    }

    const { place_id, name, types, lat, lng, locality, tz_offset_minutes } = req.body ?? {};
    if (!place_id || !name) {
      res.status(400).json({ error: "place_id and name are required" });
      return;
    }
    if (!isValidPlaceId(place_id)) {
      res.status(400).json({ error: "place_id is not a Google place ID" });
      return;
    }

    const ref = db.collection("places").doc(String(place_id));
    root.setAttribute(A.PLACE_ID, String(place_id));

    try {
      // Auth + metering gate (before any paid work).
      const uid = await authenticate(req, root);
      const subscribed = await meter(uid, Number(tz_offset_minutes) || 0, "request");

      // 1 + 2: cache check
      const snap = await cacheGet(ref, root);
      if (snap.exists) {
        logger.info("cache hit", { place_id, uid });
        res.json({ source: "cache", content: await backfillPhotos(ref, snap.data()!) });
        return;
      }

      // 3: generate — charge the per-day generation cap first.
      await meter(uid, Number(tz_offset_minutes) || 0, "generation", subscribed);
      logger.info("cache miss -> generating", { place_id, name, uid });
      const usage = newUsageContext(uid, String(place_id));
      root.setAttribute(A.REQUEST_ID, usage.requestId);

      // 3a: Google's facts about the place + tier (by review count) + Wikipedia grounding (best-effort)
      const { facts, subject } = await lookupPlace(place_id, { name, types, lat, lng, locality }, usage);
      const tier = decideTier(facts);
      usage.tier = tier;
      root.setAttribute(A.TIER, tier);
      const wiki = await fetchWikipediaGrounding(subject.name, subject.locality, subject.lat, subject.lng);
      if (wiki) logger.info("grounded in wikipedia", { title: wiki.title });

      // 3b: generate content (premium model for famous places, with fallback)
      const userPrompt = buildUserPrompt({ place_id, ...subject, wikipediaExtract: wiki?.extract });
      const { content, model: modelUsed } = await generateGuide(tier, userPrompt, usage);

      // 3c: photos + audio + provenance
      const record = await buildRecord(place_id, subject.name, content, wiki?.url ?? null, tier, modelUsed, usage);
      if (facts) await cacheSet(ref, record);

      res.json({ source: "generated", content: record });
    } catch (err) {
      if (err instanceof HttpError) { sendError(res, err); return; }
      logger.error("getPlaceContent failed", err as Error);
      markError(root, err);
      res.status(500).json({ error: "generation failed" });
    }
  })
);

// ---- Traced pipeline steps (see tracing.ts and docs/tracing.md) --------------------------------

/** App Check (monitor mode) + Firebase ID token. Sets user.id on the root span. */
async function authenticate(req: Parameters<typeof requireUser>[0], root: Span): Promise<string> {
  return inSpan("auth.verify", "auth", async () => {
    await requireAppCheck(req);
    const uid = await requireUser(req);
    root.setAttribute(A.USER_ID, uid);
    return uid;
  });
}

/** Free-tier + rate-limit check. "request" runs on every call, "generation" only on a cache miss. */
async function meter(uid: string, tz: number, phase: "request" | "generation", subscribed?: boolean): Promise<boolean> {
  return inSpan(`metering.${phase}`, "metering", async (span) => {
    const sub = subscribed ?? (await isSubscribed(uid));
    span.setAttribute("wg.subscribed", sub);
    await checkAndConsume(uid, { tzOffsetMinutes: tz, isCacheMiss: phase === "generation", subscribed: sub });
    return sub;
  });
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

// Deletes all of a user's data (their saved lists + the users/{uid} doc holding metering +
// subscription state), unlinks their usage_events rows (uid -> "deleted"), and writes an
// account.delete audit entry. Required for in-app account deletion (Apple Guideline 5.1.1(v)). The client
// calls this with its Firebase token, then deletes its own Auth account.
export const deleteUserData = onRequest({ cors: true }, async (req, res) => {
  try {
    if (req.method !== "POST") { res.status(405).json({ error: "Use POST" }); return; }
    const uid = await requireUser(req);
    const userRef = db.collection("users").doc(uid);
    const lists = await userRef.collection("lists").get();
    const batch = db.batch();
    lists.forEach((d) => batch.delete(d.ref));
    batch.delete(userRef);
    await batch.commit();
    // Best-effort: a failure here must not block account deletion; it is flagged in the audit row.
    const usageRowsAnonymized = await anonymizeUsage(uid).catch((e) => {
      logger.error("anonymizeUsage failed", { uid, err: String(e) });
      return -1;
    });
    const tracesAnonymized = await anonymizeTraces(uid).catch((e) => {
      logger.error("anonymizeTraces failed", { uid, err: String(e) });
      return -1;
    });
    await recordAudit({
      action: "account.delete",
      actor: { type: "user", id: uid },
      targetUid: uid,
      source: "app",
      details: { listsDeleted: lists.size, usageRowsAnonymized, tracesAnonymized },
    });
    logger.info("deleted user data", { uid, lists: lists.size });
    res.json({ ok: true });
  } catch (err) {
    sendError(res, err);
  }
});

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
 */
const PHOTO_CHECK_VERSION = 2;

async function backfillPhotos(
  ref: FirebaseFirestore.DocumentReference,
  doc: FirebaseFirestore.DocumentData
): Promise<FirebaseFirestore.DocumentData> {
  const hasPhotos = Array.isArray(doc.photos) && doc.photos.length > 0;
  if (hasPhotos || Number(doc.meta?.photos_check_version ?? 0) >= PHOTO_CHECK_VERSION) return doc;
  const queries: string[] = Array.isArray(doc.photo_queries) && doc.photo_queries.length
    ? doc.photo_queries
    : doc.name ? [String(doc.name)] : [];
  if (!queries.length) return doc;

  try {
    return await inSpan("photos.backfill", "photos", async (span) => {
      const { photos, failed } = await fetchPhotos(queries, 4);
      span.setAttribute("wg.photos.count", photos.length);
      if (failed) return doc;
      await ref.update({
        photos,
        "meta.photos_checked_at": FieldValue.serverTimestamp(),
        "meta.photos_check_version": PHOTO_CHECK_VERSION,
      });
      logger.info("photos backfilled", { place_id: ref.id, count: photos.length });
      return { ...doc, photos };
    });
  } catch (e) {
    // Never let a photo retry break a cache hit: serve the guide as it was.
    logger.warn("photo backfill failed", e as Error);
    return doc;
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

// Streaming variant of getPlaceContent. Emits SSE events:
//   {type:"partial", content}   - growing snapshot of the guide as it generates
//   {type:"complete", source, content} - final doc (also written to the cache)
//   {type:"error"}
export const streamPlaceContent = onRequest(
  { secrets: SECRETS, cors: true, timeoutSeconds: 120 },
  traced("streamPlaceContent", async (req, res, root) => {
    if (req.method !== "POST") {
      res.status(405).json({ error: "Use POST" });
      return;
    }
    const { place_id, name, types, lat, lng, locality, tz_offset_minutes } = req.body ?? {};
    if (!place_id || !name) {
      res.status(400).json({ error: "place_id and name are required" });
      return;
    }
    if (!isValidPlaceId(place_id)) {
      res.status(400).json({ error: "place_id is not a Google place ID" });
      return;
    }

    const ref = db.collection("places").doc(String(place_id));
    const tz = Number(tz_offset_minutes) || 0;
    root.setAttribute(A.PLACE_ID, String(place_id));

    // Auth + metering + cache lookup run BEFORE we commit to an SSE 200, so a
    // limit violation can still return a real HTTP status (401/402/429).
    let cached: FirebaseFirestore.DocumentData | undefined;
    let subscribed = false;
    let uid = "";
    try {
      uid = await authenticate(req, root);
      subscribed = await meter(uid, tz, "request");
      const snap = await cacheGet(ref, root);
      if (snap.exists) {
        cached = await backfillPhotos(ref, snap.data()!);
      } else {
        await meter(uid, tz, "generation", subscribed);
      }
    } catch (err) {
      sendError(res, err);
      return;
    }

    res.setHeader("Content-Type", "text/event-stream");
    res.setHeader("Cache-Control", "no-cache");
    res.setHeader("X-Accel-Buffering", "no");
    res.flushHeaders();
    const send = (event: object) => res.write(`data: ${JSON.stringify(event)}\n\n`);

    if (cached) {
      logger.info("stream cache hit", { place_id });
      send({ type: "complete", source: "cache", content: cached });
      res.end();
      return;
    }

    try {
      logger.info("stream cache miss -> generating", { place_id, name, uid });
      const usage = newUsageContext(uid, String(place_id));
      root.setAttribute(A.REQUEST_ID, usage.requestId);
      const { facts, subject } = await lookupPlace(place_id, { name, types, lat, lng, locality }, usage);
      const tier = decideTier(facts);
      usage.tier = tier;
      root.setAttribute(A.TIER, tier);
      const wiki = await fetchWikipediaGrounding(subject.name, subject.locality, subject.lat, subject.lng);

      const userPrompt = buildUserPrompt({ place_id, ...subject, wikipediaExtract: wiki?.extract });
      let lastEmit = 0;
      const { content, model: modelUsed } = await generateGuide(tier, userPrompt, usage, (_delta, soFar) => {
        const now = Date.now();
        if (now - lastEmit < 150) return;
        lastEmit = now;
        try {
          send({ type: "partial", content: partialParse(soFar) });
        } catch { /* not yet parseable; keep accumulating */ }
      });
      const record = await buildRecord(place_id, subject.name, content, wiki?.url ?? null, tier, modelUsed, usage);
      if (facts) await cacheSet(ref, record);
      send({ type: "complete", source: "generated", content: record });
      res.end();
    } catch (err) {
      logger.error("streamPlaceContent failed", err as Error);
      // The SSE response is already a 200, so mark the trace failed explicitly.
      markError(root, err);
      send({ type: "error" });
      res.end();
    }
  })
);

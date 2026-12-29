// Writes a new guide. This takes a while, so everything that can happen at the same time does, and
// each part is handed over the moment it's ready:
//
//   charge saved ─ Google's facts ─┬─ the beginning ─ the rest ───────── guide saved ─┬─ all saved
//   Wikipedia article ─────────────┤         └ each chapter ─ spoken ─────────────────┘
//     └ photos                     └─ web search
//
// When a batch has already written the text about a place's article (prepared.ts), that one is used, and
// neither the model nor the web search is asked.
//
// The model writes the text in two requests, the beginning and the rest (prompt.ts says why). Meanwhile
// the web is searched for the rest's "Pop culture" part (popCulture.ts).
//
// Bookkeeping (usage rows, saving the guide) never holds up a part the person is waiting for, but
// it is all done by the time writeGuide returns, because the server may be frozen after that.

import * as logger from "firebase-functions/logger";
import { FieldValue, type DocumentReference } from "firebase-admin/firestore";
import { SpanKind, type Span } from "@opentelemetry/api";
import { unlinkIfDeleted } from "./account";
import { HttpError } from "./auth";
import { claude, CLAUDE_MODEL, NoUsableReply, runClaude, type Effort } from "./claude";
import { beginningOf, finishGuide, popSources, readGuide, toAnnouncements, toGuide, type GuideText, type Section } from "./guideText";
import { findPhotos, PHOTOS_VERSION, type Photo } from "./photos";
import { isMixUp } from "./knownPlaces";
import { fetchPlaceFacts, type PlaceFacts } from "./placeDetails";
import { searchPopCulture } from "./popCulture";
import { findPrepared } from "./prepared";
import { guideRequest, PROMPT_VERSION, SYSTEM_PROMPT, type Find, type PlaceInput } from "./prompt";
import { GOOGLE_API_KEY } from "./secrets";
import { tokensFor, VOICE_TOKENS } from "./tokens";
import { Narrator, type Narration, type Opening } from "./tts";
import { usageSaved, type UsageContext } from "./usage";
import { A, inSpan, reached, within } from "./tracing";
import { findArticle, metersBetween, type Spot } from "./wikipedia";

/**
 * For each request, thinking included. Most guides take 3,000 to 6,000. Claude writes about 150 a second, and after
 * two minutes without a word the app gives up.
 */
const GUIDE_MAX_TOKENS = 12_000;
const FAMOUS_REVIEW_COUNT = 10_000;
/** Famous places get the better voice. */
export const isFamous = (facts: PlaceFacts | null) => (facts?.reviewCount ?? 0) > FAMOUS_REVIEW_COUNT;
/** What each kind of new guide takes from someone's tokens. "ready" has a text that a batch wrote. */
const ACTIONS = {
  standard: { new: "guide", ready: "ready_guide" },
  premium: { new: "famous_guide", ready: "famous_ready_guide" },
} as const;
/** How often the growing text is sent while the model writes. */
const PARTIAL_EVERY_MS = 100;

/** What the app says about a place. Only trusted as far as the comments below say. */
export interface PlaceFromApp {
  place_id: string;
  name: string;
  types?: string[];
  lat?: number;
  lng?: number;
  locality?: string;
}

/** A guide as it is saved in places/{place_id} and sent to the app. */
export type Guide = GuideText & Partial<Omit<Narration, "audio_url">> & {
  place_id: string;
  name: string;
  photos: Photo[];
  audio_url: string | null;
  tier: "standard" | "premium";
  meta: Record<string, unknown>;
};

/** Called as each part is ready. The finished guide is the return value of writeGuide. */
export interface GuideEvents {
  /**
   * The place is real and paid for. Now it gets written, and the first words can take a while. `isForAll` is false when
   * Google didn't answer, because then it's written from what this app said, which can be made up.
   */
  started?(isForAll: boolean): void;
  photos?(photos: Photo[]): void;
  /** The text so far, again and again. */
  partial?(text: Partial<GuideText>): void;
  /** All of the text and the photos. The narration may still be missing. */
  text?(guide: Guide): void;
  /** The first sentences can be heard. */
  opening?(opening: Opening): void;
  /** It can't be finished. writeGuide throws later, when its recordings and the bookkeeping are over. */
  failed?(): void;
}

/**
 * Writes the guide for a place and saves it at `ref`. Nothing that costs money starts before
 * `charged` resolves, and nothing at all is saved if it rejects. Throws HttpError 404 when Google
 * has no such place.
 */
export async function writeGuide(
  ref: DocumentReference,
  fromApp: PlaceFromApp,
  usage: UsageContext,
  root: Span,
  charged: Promise<unknown>,
  events: GuideEvents = {}
): Promise<Guide> {
  const { place_id } = fromApp;
  root.setAttribute(A.REQUEST_ID, usage.requestId);
  logger.info("writing a new guide", { requestId: usage.requestId }); // no uid or place: logs never tie a person to a place

  // Free, so it can start right away: loading the model's SDK, and looking up what there is about the place
  // under the name the app has. Google almost always has the same name, and then these answers are kept.
  claude().catch(() => undefined); // runClaude reports it if this fails
  const early = lookUp(fromApp);
  await charged;

  const facts = await fetchPlaceFacts(place_id, GOOGLE_API_KEY.value(), usage).then(async (found) => {
    if (found && (await isMixUp(place_id, fromApp, found))) throw new HttpError(404, "unknown_place", "Google Maps has another place there");
    return found;
  }).catch(async (err) => {
    await usageSaved(usage); // nothing gets written, so this gives back the money set aside for it
    throw err;
  });
  events.started?.(facts !== null);
  const place = facts ? fromGoogle(facts) : fromApp;
  if (!facts) logger.warn("no facts from Google; using the app's details and not saving this guide", { place_id });
  const tier = isFamous(facts) ? "premium" : "standard";
  usage.tier = tier;
  root.setAttribute(A.TIER, tier);

  const found = !facts || isSamePlace(fromApp, place) ? early : lookUp(place);
  const photos = found.photos.then((result) => {
    if (result.photos.length) {
      events.photos?.(result.photos);
      reached(root, "photosMs");
    }
    return result;
  });
  const narrator = new Narrator(place_id, tier, usage, (opening) => {
    events.opening?.(opening);
    reached(root, "firstAudioMs");
  });
  let sentAt = 0;
  const show: OnSections = (sections, isPause) => {
    // The narration is a step of its own in the trace, and not a part of the writing.
    within(root, () => {
      narrator.follow(sections);
      if (isPause) narrator.announce(toAnnouncements(sections, place.name)); // the voice has little else to do now
    });
    const now = Date.now();
    if (!events.partial || (!isPause && now - sentAt < PARTIAL_EVERY_MS)) return;
    const text = toGuide(sections);
    if (!text.summary) return;
    if (!sentAt) reached(root, "firstWordsMs");
    sentAt = now;
    events.partial(text);
  };
  try {
    const [article, prepared] = await Promise.all([found.article, found.prepared]);
    if (usage.tab) usage.tab.action = ACTIONS[tier][prepared ? "ready" : "new"];
    if (prepared) show(prepared.sections, true);
    const { sections, model, pages } = prepared ?? await writeText({ ...place, wikipediaExtract: await article?.text }, usage, show);
    const text = finishGuide(sections);
    const sources = popSources(sections, pages);
    narrator.follow(sections);

    const { photos: shown, failed } = await photos;
    const guide: Guide = {
      ...text,
      ...(sources ? { pop_culture_sources: sources } : {}),
      place_id,
      name: place.name,
      photos: shown,
      audio_url: null,
      tier,
      meta: {
        prompt_version: prepared?.promptVersion ?? PROMPT_VERSION,
        ...(prepared ? { prepared: true } : {}),
        model,
        generated_at: FieldValue.serverTimestamp(),
        sources: article ? [article.url] : [],
        ...(failed ? {} : { photos_check_version: PHOTOS_VERSION }),
      },
    };
    events.text?.(guide);
    reached(root, "guideMs");
    usage.tab?.done(tokensFor(usage.tab.action) - VOICE_TOKENS[tier]);

    // Saved for everyone, so only when it was written from Google's facts and not from what this
    // app said. Saved now, so the text isn't lost if the narration takes long or fails.
    const save = (write: () => Promise<unknown>) => (facts ? saved(write) : Promise.resolve());
    const [, narration] = await Promise.all([save(() => ref.set(guide)), narrator.finish(Boolean(prepared))]);
    if (narration) {
      usage.tab?.done(VOICE_TOKENS[tier]);
      // All of it once more. If another server wrote this guide too, its text may be there by now, and that has other recordings.
      await save(() => ref.set({ ...guide, ...narration }));
    }
    return { ...guide, ...narration };
  } catch (err) {
    events.failed?.();
    throw err;
  } finally {
    await narrator.abandon();
    await usageSaved(usage);
    await unlinkIfDeleted(usage.uid, root);
  }
}

/** What is free to find out about a place: its article, a text that a batch wrote about that one, and photos. */
function lookUp(spot: Spot) {
  const article = findArticle(spot);
  return {
    article,
    prepared: article.then(findPrepared), // many places have one, and then only the narration is new
    photos: article.then((about) => findPhotos(spot, about?.isLocal ? about.title : null)),
  };
}

/** Gets everything written so far, again and again. `isPause` says that the next words will take a few seconds. */
type OnSections = (sections: Section[], isPause: boolean) => void;

/**
 * Has the model write the text: first the beginning, which someone is waiting for, and then the rest.
 * `pages` are the ones that a web search found meanwhile, in the order in which the rest refers to them.
 */
export function writeText(
  place: PlaceInput, usage: UsageContext, onSections: OnSections
): Promise<{ sections: Section[]; model: string; pages: string[] }> {
  return inSpan("write text", "llm", async (span) => {
    const began = Date.now();
    let hasBegun = false;
    const ask = (onText: (soFar: string) => void, ...more: [beginning?: string, finds?: Find[], effort?: Effort]) => runClaude({
      model: CLAUDE_MODEL,
      system: SYSTEM_PROMPT,
      ...guideRequest(place, ...more),
      maxTokens: GUIDE_MAX_TOKENS,
      mustFinish: true,
      operation: "place_content",
      usage,
      spanAttributes: { "wg.prompt_version": PROMPT_VERSION },
    }, (_piece, soFar) => onText(soFar));

    const search = new AbortController();
    const searched = searchPopCulture(place, usage, search.signal);
    try {
      const first = await ask((soFar) => {
        if (!hasBegun) span.setAttribute(A.GEN_AI_TIME_TO_FIRST_CHUNK, (Date.now() - began) / 1000);
        hasBegun = true;
        const sections = readGuide(soFar, null, false);
        if (toGuide(sections).tone === "respectful") search.abort(); // such a guide has no pop culture
        onSections(sections, false);
      });
      const beginning = beginningOf(first.text);
      if (!beginning) throw new Error("the model's first reply has no summary or intro");
      onSections(readGuide(beginning, "", false), true);
      const finds = search.signal.aborted ? [] : (await searched).finds;
      let restHasBegun = false;
      const onRest = (soFar: string) => {
        restHasBegun = true;
        onSections(readGuide(beginning, soFar, false), false);
      };
      const rest = await ask(onRest, beginning, finds).catch((err) => {
        // Now and then it thinks until nothing is left for the text. With less effort, that takes a few seconds.
        if (restHasBegun || !(err instanceof NoUsableReply) || err.reason !== "max_tokens") throw err;
        logger.warn("Claude thought about a guide for too long, so it's asked again with less effort");
        return ask(onRest, beginning, finds, "low");
      });
      span.setAttribute(A.GEN_AI_RESPONSE_MODEL, rest.model);
      return { sections: readGuide(beginning, rest.text, true), model: rest.model, pages: finds.map((find) => find.url) };
    } finally {
      search.abort();
      await searched; // and what it cost is written down
    }
  }, { attributes: { [A.GEN_AI_REQUEST_MODEL]: CLAUDE_MODEL } });
}

/** The reader already has the guide, so failing to save it is our problem and not an error for them. */
const saved = (write: () => Promise<unknown>) =>
  inSpan("firestore.set places", "cache", async () => void (await write()), {
    kind: SpanKind.CLIENT, attributes: { "db.system.name": "firestore", "db.collection.name": "places" },
  }).catch((err) => logger.error("guide not saved", { err: String(err) }));

const fromGoogle = (facts: PlaceFacts) => ({
  name: facts.name,
  types: facts.types,
  lat: facts.lat ?? undefined,
  lng: facts.lng ?? undefined,
  locality: facts.locality ?? undefined,
});

/**
 * Whether two descriptions are of one place, so what was found for the first holds for the second.
 * The app's details could be made up, and what they find ends up in a guide saved for everyone.
 */
export function isSamePlace(a: Spot, b: Spot): boolean {
  const plain = (name: string) => name.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
  if (plain(a.name) !== plain(b.name)) return false;
  if (a.lat === undefined || a.lng === undefined || b.lat === undefined || b.lng === undefined) return false;
  return metersBetween(a.lat, a.lng, b.lat, b.lng) < 200;
}

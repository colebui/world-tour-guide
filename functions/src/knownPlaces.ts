// The places around a point that are known well enough to have an article on Wikipedia, best known first. The map,
// Discover and Walk mode show these by themselves, because they cost nothing. Google is only asked for more once
// someone taps for it.
//
//   /knownPlaces POST { lat, lng, radius, interest?, max? } -> { places, isPart? }
//     The places are as /mapPins sends them, without ratings. isPart is true when Wikipedia or Google didn't answer in
//     time for some of them, so asking again can bring more or better-known ones. When that leaves nothing at all to show,
//     it's an error, but not for kinds of places that hardly ever have an article: for those, nothing is the usual answer.
//     When Wikipedia only didn't say which are gone, it's neither.
//
// The world is cut into squares of 0.1 degrees (trending/cells.ts), and each has a document in known_places. The
// first time somebody looks at a square, Wikipedia is asked about it. That takes a second and is good for 90 days.
//
// A guide needs Google's ID for its place. Searches that ask Google for nothing but IDs are free, and IDs may be kept
// for good, so a place is looked up when it's about to be shown for the first time. Google doesn't say then what an ID
// stands for. That's why two searches have to find the same place (findPlaceId in places.ts), and why isMixUp looks
// again before the first guide is written. Nor does it say when a place is gone for good. Wikipedia does (gonePlaces.ts).
//
// Nothing here is paid for, so it takes nobody's tokens and has no part in the spending ceilings.
//
// Privacy: as in walk.ts, no uid, location or place goes in a trace or a log line. Wikipedia gets the middle of a square.
// The first time someone looks at a spot, and again after 90 days, it also gets a list of the articles about the sights
// around it, and Google gets their names and where they are. When Google calls one of them something else, Wikipedia is
// asked about that one before its first guide is written. Neither is told who asked.

import { setTimeout as sleep } from "node:timers/promises";
import type { Request } from "firebase-functions/v2/https";
import type { Response } from "express";
import * as logger from "firebase-functions/logger";
import { FieldValue, getFirestore, Timestamp } from "firebase-admin/firestore";
import { HttpError, sendError } from "./auth";
import { authenticate, withinCap } from "./gate";
import { askIfGone, FAMOUS } from "./gonePlaces";
import { INTERESTS, PLACE_TYPES, SIGHT_TYPES, WELL_KNOWN_KINDS, type Interest } from "./interests";
import { RateWindow } from "./limits";
import type { PlaceFacts } from "./placeDetails";
import { findPlaceId, parsePinSearch, type FoundPlace, type Point } from "./places";
import { sendCompressed } from "./sendCompressed";
import { inSpan } from "./tracing";
import { cellCenter, cellOf, cellsWithin, distanceMeters, distanceToCell } from "./trending/cells";
import { GENERIC, sameName, telling } from "./trending/matchPlace";
import { words } from "./trending/text";
import { articleName, labelFrom, parseSurroundings } from "./trending/wikipediaViews";
import { track } from "./usage";
import { inTurn, wikimediaJson } from "./wikimedia";

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
const COLLECTION = "known_places";
const GOOD_FOR_MS = 90 * DAY;
/** Reaches the corners of a square from its middle. */
const SQUARE_REACH_KM = 8;
/** Wikipedia sends 500 articles at a time. Not even half of them are places to go, and big cities have thousands. */
const MOST_REQUESTS = 3;
const ENOUGH_PLACES = 300;

const MAX_RADIUS_M = 5_000;
/** Far up north squares are narrow, and a circle touches many. The nearest ones have to do. */
const MOST_SQUARES = 6;
const MOST_PLACES = 40;
const DEFAULT_PLACES = 30;
/** For one request, and at the same time. Each is two searches at Google. */
const MOST_LOOKUPS = 60;
const LOOKUPS_AT_ONCE = 20;
/** After that long, only the first ones still begin. The app waits 15 seconds, and one can take 8 (places.ts). */
const LOOKUPS_BEGIN_MS = 6_000;
/** So long at most, somebody's map waits to hear which places are gone. It mostly takes less than half a second. */
const PATIENCE_MS = 2_000;

export interface KnownPlace extends Point {
  /** The number of its article. */
  page: number;
  /** The title of its article, such as "Paramount Theatre (Austin, Texas)". */
  title: string;
  interest: Interest;
  /** In Google's words. The app picks an icon by them. */
  types: string[];
  /** What it is in a word or two, such as "Art museum". */
  label: string | null;
  /** How well known it is. That can be compared between squares, and means nothing else. */
  fame: number;
  /** How much there is to tell, from 0 to 100, going by how long its article is. */
  richness: number;
  /** In how many languages there is an article about it, besides English. */
  languages: number;
}

/** What Wikipedia has in a square. */
interface Found {
  /** The city there, which helps Google to find the right place. */
  city: string | null;
  places: KnownPlace[];
  /** Wikipedia stopped answering halfway. The best-known ones are here, and the next day it's asked again. */
  isPart?: true;
}

interface Square extends Found {
  /**
   * Only the day. The first one to look at a square is often someone new, and a time could lead to their account.
   * Firestore itself still has the time when it was made, for whoever asks its API.
   */
  readAt: Timestamp;
  /** Google's ID for each place, by its page. "" when Google doesn't know it, and missing when nobody has asked yet. */
  ids: Record<string, string>;
  /** Whether each place is gone, by its page. Missing when nobody has asked yet. Null isn't saved: it's when Wikipedia didn't say. */
  gone: Record<string, boolean | null>;
  /** The ones among them that turned out to stand for another place. Kept for good, because Google can send them again. */
  wrong?: Record<string, string>;
}

// ---- From Wikipedia ----------------------------------------------------------------------------

const TYPES: Record<Interest, string> = {
  sightseeing: "tourist_attraction", food: "restaurant", drinks: "bar", coffee: "cafe", outdoors: "park", museums: "museum",
  activities: "tourist_attraction", nightlife: "night_club", shopping: "shopping_mall",
};
/** More exact ones for sights, by what the article calls them. The first that fits counts. */
const TYPES_BY_WORD: readonly (readonly [string, RegExp])[] = [
  ["historical_landmark", /\b(ancient|former|ruins?|archa?eological|historic(al)?)\b/i],
  ["church", /\b(church|cathedral|basilica|chapel|abbey|minster|monastery|convent|priory)\b/i],
  ["mosque", /\bmosque\b/i],
  ["synagogue", /\bsynagogue\b/i],
  ["place_of_worship", /\b(temple|shrine|pagoda)\b/i],
  ["zoo", /\bzoo\b/i],
  ["aquarium", /\baquarium\b/i],
  ["amusement_park", /\b(amusement|theme|water) ?park\b/i],
  ["historical_landmark", /\b(castle|palace|fort(ress|ification)?|citadel|tower|monument|memorial|statue|arch|gate|bridge|aqueduct|mausoleum|tomb|landmark)\b/i],
];

const typeOf = (interest: Interest, label: string | null) =>
  ((TYPES[interest] === "tourist_attraction" && TYPES_BY_WORD.find(([, words]) => words.test(label ?? ""))?.[0]) || TYPES[interest]);

/** The places among Wikipedia's articles that are in this square, best known first. Pure; tested. */
export function parseSquare(square: string, pages: readonly any[]): Found {
  const { places, city } = parseSurroundings(pages);
  const about = new Map(pages.map((page) => [page?.pageid, page]));
  const known = places.filter((place) => cellOf(place) === square).map(({ pageId, title, lat, lng, category }): KnownPlace => {
    const { index, length = 0, langlinkscount: languages = 0, description = "" } = about.get(pageId);
    const label = labelFrom(description);
    const size = Math.log2(Math.max(1, length / 1_000));
    // Wikipedia's own order goes by readers and links, and mostly it's a good one. But now and then something small gets
    // to the top, such as a carousel in Central Park. Such an article is short, or only there in English.
    const fame = 0.6 * Math.log2(1 + languages) + 0.5 * size - 0.7 * Math.log2(index);
    return {
      page: pageId, title, lat, lng, interest: category, types: [typeOf(category, label)], label,
      fame: Math.round(fame * 100) / 100, richness: Math.round(Math.min(100, 12 + 12 * size)), languages,
    };
  });
  return { city, places: known.sort((a, b) => b.fame - a.fame).slice(0, ENOUGH_PLACES) };
}

export async function askWikipedia(square: string): Promise<Found> {
  const { lat, lng } = cellCenter(square);
  const pages = new Map<number, unknown>();
  let found: Found = { city: null, places: [] };
  let more: Record<string, string> | undefined = {};
  for (let i = 0; more && i < MOST_REQUESTS && found.places.length < ENOUGH_PLACES; i++) {
    const query: string = new URLSearchParams({
      action: "query", format: "json", formatversion: "2",
      generator: "search", gsrsearch: `nearcoord:${SQUARE_REACH_KM}km,${lat.toFixed(2)},${lng.toFixed(2)}`, gsrlimit: "500",
      gsrsort: "relevance", gsrqiprofile: "popular_inclinks_pv", // by how many people read an article, and how many others link to it
      prop: "coordinates|description|info|langlinkscount", colimit: "max", ...more,
    }).toString();
    const json: any = await inTurn(() => wikimediaJson(`https://en.wikipedia.org/w/api.php?${query}`, "wikipedia")).catch((err) => {
      if (!i) throw err;
      return null; // the best-known ones are here already
    });
    if (!json) return { ...found, isPart: true };
    for (const page of json.query?.pages ?? []) pages.set(page.pageid, page);
    more = json.continue;
    found = parseSquare(square, [...pages.values()]);
  }
  return found;
}

// ---- Squares -----------------------------------------------------------------------------------

const refOf = (square: string) => getFirestore().collection(COLLECTION).doc(square);

/**
 * New squares a minute for each instance, so a script can't have us ask Wikipedia about the whole world. A person gets
 * fewer, so that a script doesn't use up everyone else's either. Someone who moves a map across new country takes about
 * three every time it rests.
 */
const newSquares = new RateWindow(60, MINUTE);
const newSquaresOf = new RateWindow(40, MINUTE);

async function readSquare(square: string, uid: string): Promise<Square> {
  const ref = refOf(square);
  const doc = await inSpan("firestore.get known_places", "cache", () => ref.get());
  const saved = doc.exists ? ({ ids: {}, gone: {}, ...doc.data() } as Square) : undefined; // without these until the first look
  if (saved && saved.readAt.toMillis() + (saved.isPart ? DAY : GOOD_FOR_MS) > Date.now()) return saved;
  try {
    if (!newSquaresOf.allow(uid)) throw new HttpError(429, "rate_limited", "That was a lot at once. Try again in a minute.");
    if (!newSquares.allow("all")) throw new HttpError(503, "places_unavailable", "Too much at once. Try again in a minute.");
    const { city, places, isPart } = await askWikipedia(square);
    if (isPart && saved && !saved.isPart) return saved; // a whole old list is better than half a new one
    const readAt = Timestamp.fromMillis(new Date().setUTCHours(0, 0, 0, 0));
    const isRenewed = saved !== undefined && !saved.isPart; // then the IDs are looked up again too, because Google changes some
    // Merged, because another server can be at the same square, and what it found or marked as wrong should stay.
    await ref.set({ city, places, readAt, isPart: isPart ?? FieldValue.delete(), ...(isRenewed && { ids: {}, gone: {} }) }, { merge: true });
    const { ids = {}, gone = {} } = isRenewed ? {} : saved ?? {};
    return { city, places, readAt, isPart, ids, gone, wrong: saved?.wrong };
  } catch (err) {
    logger.warn("no known places from Wikipedia", { hasOldOnes: Boolean(saved), err: String(err) });
    if (saved) return saved;
    throw err instanceof HttpError ? err : new HttpError(502, "places_unavailable", "Couldn't reach Wikipedia. Try again.");
  }
}

/** Squares from the last few minutes. The map and every row of Discover ask at the same time, and wait for the same answer. */
const lately = new Map<string, { square: Promise<Square>; at: number }>();
const LATELY_MS = 10 * MINUTE;
const MOST_REMEMBERED = 100;

function squareAt(name: string, uid: string): Promise<Square> {
  const remembered = lately.get(name);
  if (remembered && Date.now() - remembered.at < LATELY_MS) return remembered.square;
  const square = readSquare(name, uid);
  const entry = { square, at: Date.now() };
  lately.delete(name); // so that it goes to the end
  lately.set(name, entry);
  square.catch(() => { if (lately.get(name) === entry) lately.delete(name); });
  if (lately.size > MOST_REMEMBERED) lately.delete(lately.keys().next().value as string);
  return square;
}

/** For tests, where every one starts with an empty database. */
export const forgetSquares = () => lately.clear();

// ---- Places ------------------------------------------------------------------------------------

export type KnownPlaceWithId = KnownPlace & { id: string };

/** Old towns have a church on every other corner, and when Google doesn't know one, it offers the next. */
const CLOSE_TOGETHER = TYPES_BY_WORD.filter(([type]) => ["church", "mosque", "synagogue"].includes(type));
/** Some only say so in their title: to Wikipedia, the "Church of Santa Engrácia" is a "National mausoleum". */
const isCloseToOthers = ({ types, title }: KnownPlace) => CLOSE_TOGETHER.some(([type, words]) => types.includes(type) || words.test(title));

/** How far from our spot Google looks, in each direction. It puts a park's pin somewhere in it, and Wikipedia somewhere else. */
const reachOf = (place: KnownPlace) => (place.interest === "outdoors" ? 2_000 : isCloseToOthers(place) ? 250 : 500);

/** "Paramount Theatre (Austin, Texas)" becomes "Paramount Theatre, Austin, Texas". */
function nameForGoogle(title: string, city: string | null): string {
  const name = title.replace(/\s*\(([^)]*)\)$/, ", $1");
  return !city || name.includes(city) ? name : `${name}, ${city}`;
}

/** Google's ID for one of them, or null when Google doesn't know it. */
export const idAtGoogle = (place: KnownPlace, city: string | null) =>
  findPlaceId(articleName(place.title), nameForGoogle(place.title, city), place, reachOf(place));

/** A place that someone may get to see, and the square that it's in. */
interface Near { place: KnownPlace; name: string; square: Square }
const bestFirst = (a: Near, b: Near) => b.place.fame - a.place.fame;

/**
 * The best-known places around a point that Google knows too. The ones that nobody has looked at before are looked up
 * first. `isPart` says that asking again can bring more, because an answer didn't come or takes too long. When that leaves
 * nothing at all, it throws why.
 */
export async function knownPlacesNear(
  uid: string, center: Point, radiusM: number, max: number, kinds: readonly Interest[]
): Promise<{ places: KnownPlaceWithId[]; isPart: boolean }> {
  const beganAt = Date.now();
  let lacks: unknown; // why something is missing
  const names = cellsWithin(center, radiusM).filter((name) => distanceToCell(center, name) <= radiusM).slice(0, MOST_SQUARES);
  const squares = await Promise.all(names.map(async (name) => {
    try {
      return [{ name, square: await squareAt(name, uid) }];
    } catch (err) {
      lacks ??= err;
      return [];
    }
  }));
  const near: Near[] = squares.flat()
    .flatMap(({ name, square }) => square.places.map((place) => ({ place, name, square })))
    .filter(({ place }) => kinds.includes(place.interest) && distanceMeters(center, place) <= radiusM)
    .sort(bestFirst);

  // What is found out about them, for whoever looks next.
  const news = new Map<string, Record<string, string | boolean>>();
  const save = () => {
    for (const [name, fields] of news) {
      void track(refOf(name).update(fields).then(() => undefined, (err) => logger.warn("place IDs not saved", { err: String(err) })));
    }
    news.clear();
  };

  /** Asks Wikipedia about a place that nobody has asked about before. An answer that comes too late for this map still counts. */
  const asked = new Set<number>(), open = new Set<Promise<void>>();
  const patience = sleep(PATIENCE_MS, true, { ref: false });
  let isOver = false;
  const hearAbout = ({ place, name, square }: Near): void => {
    const { page } = place;
    if (asked.has(page) || square.gone[page] !== undefined || square.ids[page] === "" || place.languages >= FAMOUS) return;
    asked.add(page);
    const heard: Promise<void> = askIfGone(place).then((gone) => {
      open.delete(heard);
      square.gone[page] = gone;
      if (gone !== null) news.set(name, { ...news.get(name), [`gone.${page}`]: gone });
      if (isOver && !open.size) save();
    });
    open.add(heard);
  };

  let found: (Near & { id: string })[] = [];
  let next = 0, lookups = 0, failures = 0;
  let missed = -Infinity; // how well known the best one is that has no ID for now
  let before = 0; // how many there were until what's gone was left out. None in the first round
  const lookUp = async ({ place, name, square }: Near): Promise<string> => {
    // The first ones always begin. Wikipedia can take that long for a big city, and then there would be nothing to show.
    const isLate = (before > 0 || lookups >= LOOKUPS_AT_ONCE) && Date.now() - beganAt > LOOKUPS_BEGIN_MS;
    try {
      if (isLate || failures > 2 || lookups >= MOST_LOOKUPS) throw new HttpError(502, "places_unavailable", "That takes too long. Try again.");
      lookups++;
      const id = (await idAtGoogle(place, square.city)) ?? "";
      square.ids[place.page] = id;
      news.set(name, { ...news.get(name), [`ids.${place.page}`]: id });
      return id;
    } catch (err) {
      failures++; // places.ts has logged why. This one is asked about again next time.
      lacks ??= err;
      missed = Math.max(missed, place.fame);
      return "";
    }
  };
  await inSpan("find on google", "places", async (span) => {
    near.slice(0, Math.ceil(max * 4 / 3)).forEach(hearAbout); // meanwhile, and more than needed, because Google doesn't know them all
    do { // what's gone makes room for the next ones
      await Promise.all(Array.from({ length: LOOKUPS_AT_ONCE }, async () => {
        while (found.length < max && next < near.length) {
          const candidate = near[next++];
          const { place: { page }, square } = candidate;
          const id = square.ids[page] ?? (await lookUp(candidate));
          if (id && id !== square.wrong?.[page]) found.push({ ...candidate, id });
        }
      }));
      found.sort(bestFirst);
      found.slice(0, max).forEach(hearAbout);
      if (open.size && await inSpan("wait for wikipedia", "wikipedia", () => Promise.race([Promise.all(open).then(() => false), patience]))) {
        logger.warn("Wikipedia didn't say which places are gone", { err: "no answer in time" });
      }
      before = found.length;
      found = found.filter(({ place, square }) => !square.gone[place.page]); // when it didn't say, they're shown for now
    } while (found.length < before);
    span.setAttribute("wg.known.looked_up", lookups);
    span.setAttribute("wg.known.found", found.length);
  });
  save();
  isOver = true;
  if (lacks && !found.length && kinds.some((kind) => WELL_KNOWN_KINDS.includes(kind))) throw lacks;
  // Two articles can be about one place, such as the Louvre and the palace it is in.
  const seen = new Set<string>();
  const places = found.filter(({ id }) => !seen.has(id) && seen.add(id)).slice(0, max).map(({ place, id }) => ({ ...place, id }));
  // Once there are enough, a missing ID only matters for a place that's better known than the last one here. A missing
  // square always does: there would be a hole in the map.
  const hasHole = squares.some((found) => !found.length);
  return { places, isPart: hasHole || missed > (places[max - 1]?.fame ?? -Infinity) };
}

/** In the shape of what Google finds, which the app knows already. */
export const toFoundPlace = ({ id, title, lat, lng, types, label }: KnownPlaceWithId): FoundPlace =>
  ({ id, name: articleName(title), lat, lng, types, typeLabel: label, address: null, rating: null, ratingCount: null });

// ---- Mix-ups -----------------------------------------------------------------------------------

/** What Google may call a place that people go to see. An old house can also be a law firm to it, and that's another place. */
const SIGHTS = new Set([
  ...SIGHT_TYPES, ...Object.values(PLACE_TYPES).flatMap(({ types }) => types), "place_of_worship", "buddhist_temple", "shinto_shrine",
  "performing_arts_theater", "opera_house", "concert_hall", "auditorium", "stadium", "arena", "library", "castle", "bridge", "fountain",
  "plaza", "cemetery", "university", "event_venue", "marina", "movie_theater",
  // Google may call a palace by who works there, such as "Assemblée nationale" for the Palais Bourbon in Paris.
  "city_hall", "government_office", "local_government_office", "courthouse", "embassy",
]);
const FAR_M = 3_000;
/** A sight that Google calls something else altogether has to be as close as this. The next church can be 200 m away. */
const SAME_SPOT_M = 150;
/** What many sights are called, so it doesn't say which one. */
const KINDS_OF_SIGHT: ReadonlySet<string> = new Set([...GENERIC, ...(
  "church cathedral basilica chapel abbey monastery convent temple shrine mosque synagogue pantheon palace castle fort tower gate arch bridge " +
  "monument memorial statue fountain garden gardens cemetery library hall gallery market station street saint st sao san santa santo national royal to " +
  "igreja iglesia esglesia chiesa eglise kirche kerk convento maria nossa senhora notre dame museo museu musee teatro palacio palazzo palais chateau " +
  "panteao panteon forum plaza piazza place praca platz plads torre casa nacional da do dos das del della delle dei degli di du des").split(" ")]);
/** A town mostly has one at most, so the name doesn't matter. */
const ONE_OF_A_KIND = new Set(["zoo", "aquarium", "amusement_park"]);

/** Has a letter that isn't a Latin one, such as "N서울타워" for the N Seoul Tower. */
const OTHER_ALPHABET = /[^\p{Script=Latin}\p{Script=Common}\p{Script=Inherited}]/u;

/** Can Google's place be the one we know by this name, at this spot? `alsoCalled` are more names for it. Pure; tested. */
export function couldBe(
  known: Point & { name: string } & Partial<Pick<KnownPlace, "interest" | "types">>,
  facts: Pick<PlaceFacts, "name" | "lat" | "lng" | "types"> & Partial<Pick<PlaceFacts, "locality">>,
  alsoCalled: readonly string[] = [],
): boolean {
  const away = facts.lat === null || facts.lng === null ? 0 : distanceMeters(known, { lat: facts.lat, lng: facts.lng });
  if (away > FAR_M) return false;
  const generic = new Set([...KINDS_OF_SIGHT, ...words(facts.locality ?? "")]); // a third of the sights in Madrid have "Madrid" in their name
  // "The House" has no telling word.
  if ([known.name, ...alsoCalled].some((name) => name === facts.name || sameName(name, facts.name, generic))) return true;
  const theirs = new Set(telling(facts.name, generic));
  if (telling(known.name, generic).some((word) => theirs.has(word))) return true;
  if (!facts.types.some((type) => SIGHTS.has(type))) return false;
  // Parks are big, and a name in another alphabet can't be compared.
  return away <= SAME_SPOT_M || known.interest === "outdoors" || OTHER_ALPHABET.test(facts.name)
    || facts.types.some((type) => ONE_OF_A_KIND.has(type) && known.types?.includes(type));
}

/** What else Wikipedia calls a place, in any language. The Old Town Hall in Prague is also "Staroměstská radnice". */
async function otherNames(page: number): Promise<string[]> {
  const query = new URLSearchParams({
    action: "query", format: "json", formatversion: "2", pageids: String(page), prop: "langlinks|redirects", lllimit: "max", rdlimit: "max",
  }).toString();
  const json: any = await inTurn(() => wikimediaJson(`https://en.wikipedia.org/w/api.php?${query}`, "wikipedia"));
  const { langlinks = [], redirects = [] } = json?.query?.pages?.[0] ?? {};
  return [...langlinks, ...redirects].map(({ title }: { title: string }) => articleName(title));
}

/** Is it this one at Google? Null when only its other names could tell, and Wikipedia doesn't answer. */
export async function isThisPlace(place: KnownPlace, facts: PlaceFacts): Promise<boolean | null> {
  const known = { ...place, name: articleName(place.title) };
  if (couldBe(known, facts)) return true;
  try {
    return couldBe(known, facts, await otherNames(place.page));
  } catch (err) {
    logger.warn("Wikipedia didn't say what else a place is called", { err: String(err) });
    return null;
  }
}

/**
 * True when an ID from here belongs to another place than the one the app shows, which then isn't shown to anyone again.
 * Asked before the first guide to a place is written, because that's when Google first says what's behind its ID.
 * Throws when Wikipedia has to settle it, and doesn't answer.
 */
export async function isMixUp(placeId: string, fromApp: { name: string } & Partial<Point>, facts: PlaceFacts): Promise<boolean> {
  const { name, lat, lng } = fromApp;
  if (lat === undefined || lng === undefined) return false;
  const shown = { name, lat, lng };
  if (!couldBe(shown, facts)) return hasWrongId(placeId, shown, facts);
  // The app shows the right one. Another one of ours can still have its ID by mistake, and once there's a guide, nobody looks.
  await hasWrongId(placeId, shown, facts).catch((err) => logger.warn("couldn't look for a known place with a wrong ID", { err: String(err) }));
  return false;
}

/** Marks our places with this ID that aren't what Google has there. Is the one that the app shows among them? */
async function hasWrongId(placeId: string, { name, ...at }: { name: string } & Point, facts: PlaceFacts): Promise<boolean> {
  // The app's details can be made up, so what counts is what we know ourselves.
  const square = cellOf(at);
  const { places = [], ids = {}, wrong = {} } = ((await refOf(square).get()).data() ?? {}) as Partial<Square>;
  // Two places can have the same ID. And a phone can have one in a list, with an ID that isn't saved here any more.
  const shown = places.find((place) => articleName(place.title) === name && distanceMeters(place, at) <= reachOf(place));
  const some = places.filter((place) => place === shown || ids[place.page] === placeId);
  const fits = new Map(await Promise.all(some.map(async (place): Promise<[KnownPlace, boolean | null]> =>
    [place, wrong[place.page] === placeId ? false : await isThisPlace(place, facts)])));
  const mixedUp = some.filter((place) => fits.get(place) === false && ids[place.page] === placeId && wrong[place.page] !== placeId);
  if (mixedUp.length) {
    logger.warn("a known place had the ID of another one");
    await refOf(square).update(Object.fromEntries(mixedUp.map(({ page }) => [`wrong.${page}`, placeId])));
    lately.delete(square);
  }
  const answers = shown ? [fits.get(shown)] : [...fits.values()];
  if (answers.includes(false) || (!shown && Object.values(wrong).includes(placeId))) return true; // also what only a phone still has
  if (answers.includes(null)) throw new HttpError(502, "places_unavailable", "Couldn't reach Wikipedia. Try again.");
  return false;
}

// ---- The route ---------------------------------------------------------------------------------

export async function knownPlaces(req: Request, res: Response): Promise<void> {
  if (req.method !== "POST") { res.status(405).json({ error: "Use POST" }); return; }
  try {
    const { interest, max } = (req.body ?? {}) as { interest?: Interest; max?: unknown };
    const { lat, lng, radius } = parsePinSearch(req.body ?? {});
    const most = typeof max === "number" && max >= 1 ? Math.min(MOST_PLACES, Math.floor(max)) : DEFAULT_PLACES;
    const uid = await authenticate(req, null);
    const { places, isPart } = await withinCap(uid, "known_places", () =>
      knownPlacesNear(uid, { lat, lng }, Math.min(MAX_RADIUS_M, Math.max(200, radius)), most, interest ? [interest] : INTERESTS));
    await sendCompressed(req, res, { places: places.map(toFoundPlace), ...(isPart && { isPart }) });
  } catch (err) {
    sendError(res, err);
  }
}

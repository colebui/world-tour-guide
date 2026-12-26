// Turns "The Blue Door, 12 Main St" from a web page or an article into the Google place the app can
// open. It is also the last check on what was found: a venue Google Maps doesn't know near here, or
// lists as closed, is dropped.
//
// Google's terms allow keeping a place ID for good and coordinates for 30 days, and nothing else.
// So Google's names and addresses are only compared here, never stored or logged, and coordinates carry
// when they were read.

import * as logger from "firebase-functions/logger";
import { GOOGLE_API_KEY } from "../secrets";
import { tracedFetch } from "../tracing";
import { recordUsage, type UsageContext } from "../usage";
import { Timestamp } from "firebase-admin/firestore";
import { takeMatches } from "./budget";
import { cellOf, distanceMeters, type LatLng } from "./cells";
import type { Spot } from "./store";
import { KINDS_OF_PLACE, words } from "./text";

export const TEXT_SEARCH = "places-text-search-pro";

export interface Wanted {
  name: string;
  /** Street address and city. May be empty when `near` is exact. */
  address: string;
  near: LatLng;
  maxMeters: number;
  /** Also when it has closed. That is often what the bad news about a place is. */
  closedToo?: boolean;
}

/** Words that say what a place is, not which one. */
export const GENERIC: ReadonlySet<string> = new Set([
  "the", "a", "an", "and", "of", "at", "in", "on", "de", "la", "le", "el", "bar", "pub", "cafe", "restaurant", "grill", "kitchen",
  "lounge", "club", "tavern", "house", "museum", "park", "theatre", "theater", "building", "square",
]);

/** The words that say which place it is. */
export const telling = (name: string, generic: ReadonlySet<string> = GENERIC) => words(name).filter((w) => !generic.has(w));

/** "Lowdown Lounge" begins like "Low Down" does. */
export const beginsLike = (name: string[], start: string[]) => name.some((_, i) => name.slice(0, i + 1).join("") === start.join(""));

/** Do two names mean the same place? "Blue Door Bar & Grill" is "The Blue Door"; "Red Door" is not. Pure; tested. */
export function sameName(a: string, b: string, generic: ReadonlySet<string> = GENERIC): boolean {
  const [tx, ty] = [telling(a, generic), telling(b, generic)];
  // "The Pub" has no telling word, so then every word counts.
  const [p, q] = tx.length && ty.length ? [tx, ty] : [words(a), words(b)];
  if (!p.length || !q.length) return false;
  const [short, long] = p.length <= q.length ? [p, new Set(q)] : [q, new Set(p)];
  if (short.every((t) => long.has(t)) || beginsLike(p, q) || beginsLike(q, p)) return true;
  // "Lowbar" is the "Low Bar", but "The Pub" isn't the "Pub on Penn".
  const [x, y] = [a, b].map((name) => words(name).filter((w) => w !== "the"));
  return p === tx && (beginsLike(x, y) || beginsLike(y, x));
}

/** What streets are called everywhere, and what comes after the number, so it doesn't say which one. */
const STREETS = new Set(words(
  "street road ave avenue blvd boulevard drive lane highway hwy pkwy square place rua praca calle avenida plaza rue via piazza str strasse straße platz " +
  "del dos das dei des los las der den suite unit level floor"));

/** The numbers in "12 Main St, Austin", "Rua Direita 12B" and "Via Friuli, 46, Milano", and what else tells the street from others. A ZIP code comes later. */
function streetOf(address: string): { numbers: string[]; names: string[] } {
  const all = words(address.replace(/^([^,\d]+),(?=\s*\d+\p{L}?\s*([,-]|$))/u, "$1 ").split(",")[0]);
  const isNumber = (w: string) => /^\d+\p{L}?$/u.test(w);
  return {
    numbers: all.filter((w, i) => isNumber(w) && all[i + 1] !== "de").map((w) => w.replace(/\D/g, "")), // not in "Avenida 24 de Julho"
    names: all.filter((w) => w.length > 2 && !isNumber(w) && !STREETS.has(w)),
  };
}

/**
 * Behind the same door two names may share only their first word and half of the others: "Oddwood Ales" is
 * "Oddwood Brewing" there. But a hotel can have several bars, so what a place is or its street says nothing:
 * its Game Room isn't its Drawing Room. Pure; tested.
 */
export function sameDoor(a: { name: string; address: string }, b: { name: string; address: string }): boolean {
  const [x, y] = [a, b].map(({ address }) => streetOf(address));
  // One of them may also have the number of a suite.
  const [few, many] = x.numbers.length <= y.numbers.length ? [x, y] : [y, x];
  if (!few.numbers.length || !few.numbers.every((n) => many.numbers.includes(n)) || !few.names.some((w) => many.names.includes(w))) return false;
  const plain = new Set([...GENERIC, ...KINDS_OF_PLACE, "karaoke", ...words(a.address)]);
  const [p, q] = [a, b].map(({ name }) => telling(name, plain).filter((w) => w.length > 2));
  return p.length > 0 && p[0] === q[0] && p.filter((w) => q.includes(w)).length * 2 >= Math.min(p.length, q.length);
}

/** The words that only one of two names has. */
export function wordsApart(a: string, b: string): string[] {
  const [x, y] = [a, b].map((name) => new Set(words(name)));
  return [...x, ...y].filter((w) => !(x.has(w) && y.has(w)));
}

/** The place an answer is about. "Brooklyn Bridge Park" has all the words of "Brooklyn Bridge" too, so the closest name counts. Pure; tested. */
export function closestName(name: string, places: readonly string[]): string | undefined {
  const apart = (place: string) => wordsApart(name, place).length;
  return places.filter((p) => sameName(p, name)).sort((a, b) => apart(a) - apart(b))[0];
}

/** Why a place isn't used, the most telling last. */
const MISSES = ["not on the map", "another name", "too far", "closed"] as const;
type Miss = (typeof MISSES)[number];

/** Google's name for one of its results. */
const nameOf = (p: any) => String(p?.displayName?.text ?? "");

/** Is this result of Google's the place? Says why not. */
function missOf(p: any, wanted: Wanted): Miss | null {
  const [lat, lng] = [p?.location?.latitude, p?.location?.longitude];
  if (typeof p?.id !== "string" || typeof lat !== "number" || typeof lng !== "number") return "not on the map";
  if (!sameName(wanted.name, nameOf(p)) && !sameDoor(wanted, { name: nameOf(p), address: String(p.formattedAddress ?? "") })) return "another name";
  if (distanceMeters(wanted.near, { lat, lng }) > wanted.maxMeters) return "too far";
  return !wanted.closedToo && p.businessStatus && p.businessStatus !== "OPERATIONAL" ? "closed" : null;
}

/**
 * The first result that has the right name, is near enough and, unless it may be closed, open for business.
 * Otherwise why there is none. Pure; tested.
 */
export function pickMatch(json: any, wanted: Wanted, now = Timestamp.now()): Spot | Miss {
  const places: any[] = Array.isArray(json?.places) ? json.places : [];
  const rows = places.map((p) => ({ p, miss: missOf(p, wanted) }));
  // The whole name goes before half of it. So a bar that has closed doesn't hand its nights to the one next door.
  const named = rows.filter(({ p, miss }) => (!miss || miss === "closed") && sameName(wanted.name, nameOf(p)));
  const found = (named.length ? named : rows).find(({ miss }) => !miss)?.p;
  if (!found) return MISSES[Math.max(0, ...rows.map(({ miss }) => MISSES.indexOf(miss!)))];
  const at = { lat: found.location.latitude, lng: found.location.longitude };
  return { placeId: found.id, ...at, cell: cellOf(at), locatedAt: now };
}

// All "Pro" fields, so one request bills as "Text Search Pro".
const FIELD_MASK = "places.id,places.displayName,places.formattedAddress,places.location,places.businessStatus";

/** Looks a place up on Google. Says why when there is no good match. Throws when Google can't be asked. */
async function matchPlace(wanted: Wanted, usage: UsageContext): Promise<Spot | Miss> {
  const res = await tracedFetch("https://places.googleapis.com/v1/places:searchText", {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Goog-Api-Key": GOOGLE_API_KEY.value(), "X-Goog-FieldMask": FIELD_MASK },
    body: JSON.stringify({
      textQuery: [wanted.name, wanted.address].filter(Boolean).join(", "),
      pageSize: 3,
      locationBias: {
        circle: { center: { latitude: wanted.near.lat, longitude: wanted.near.lng }, radius: Math.min(50_000, wanted.maxMeters) },
      },
    }),
  }, "places");
  if (!res.ok) {
    logger.warn("place match failed", { status: res.status });
    throw new Error(`Google text search answered ${res.status}`);
  }
  await recordUsage(usage, { provider: "google", model: TEXT_SEARCH, operation: "place_match", requests: 1 });
  return pickMatch(await res.json(), wanted);
}

/**
 * Looks several places up at once, as far as today's free look-ups go. For each one: where it is,
 * null when Google doesn't know it, undefined when it couldn't be looked up this time. Throws only
 * when every request fails.
 */
export async function matchPlaces(wanted: readonly Wanted[], usage: UsageContext): Promise<(Spot | null | undefined)[]> {
  const asked = await Promise.allSettled(wanted.slice(0, await takeMatches(wanted.length)).map((w) => matchPlace(w, usage)));
  const failed = asked.filter((r) => r.status === "rejected");
  if (failed.length && failed.length === asked.length) throw failed[0].reason;
  const missed: { [why in Miss]?: string[] } = {};
  const spots = wanted.map(({ name }, i) => {
    const answer = asked[i]?.status === "fulfilled" ? asked[i].value : undefined;
    if (typeof answer !== "string") return answer;
    (missed[answer] ??= []).push(name);
    return null;
  });
  // Otherwise nobody could tell why something that was found isn't in the app. These names are the web's.
  if (Object.keys(missed).length) logger.info("places that can't be shown", missed);
  return spots;
}

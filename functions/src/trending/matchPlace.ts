// Turns "The Blue Door, 12 Main St" from a web page or an article into the Google place the app can
// open. It is also the last check on what was found: a venue Google Maps doesn't know near here, or
// lists as closed, is dropped.
//
// Google's terms allow keeping a place ID for good and coordinates for 30 days, and nothing else.
// So Google's name is only compared here, never stored, and coordinates carry when they were read.

import * as logger from "firebase-functions/logger";
import { GOOGLE_API_KEY } from "../secrets";
import { tracedFetch } from "../tracing";
import { recordUsage, type UsageContext } from "../usage";
import { Timestamp } from "firebase-admin/firestore";
import { takeMatches } from "./budget";
import { cellOf, distanceMeters, type LatLng } from "./cells";
import type { Spot } from "./store";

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

// Words that say what a place is, not which one.
const GENERIC = new Set([
  "the", "a", "an", "and", "of", "at", "in", "on", "de", "la", "le", "el", "bar", "pub", "cafe", "restaurant", "grill", "kitchen",
  "lounge", "club", "tavern", "house", "museum", "park", "theatre", "theater", "building", "square",
]);

/** A name's words, without accents, apostrophes and capitals. */
export const words = (name: string) =>
  name.normalize("NFKD").replace(/[\u0300-\u036f'’]/g, "").toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(Boolean);

/** Do two names mean the same place? "Blue Door Bar & Grill" is "The Blue Door"; "Red Door" is not. Pure; tested. */
export function sameName(a: string, b: string, generic: ReadonlySet<string> = GENERIC): boolean {
  const [x, y] = [words(a), words(b)];
  const telling = (w: string[]) => w.filter((t) => !generic.has(t));
  const [tx, ty] = [telling(x), telling(y)];
  // "The Pub" has no telling word, so then every word counts.
  const [p, q] = tx.length && ty.length ? [tx, ty] : [x, y];
  if (!p.length || !q.length) return false;
  const [short, long] = p.length <= q.length ? [p, new Set(q)] : [q, new Set(p)];
  return short.every((t) => long.has(t));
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

/** The first result that has the right name, is near enough and, unless it may be closed, open for business. Pure; tested. */
export function pickMatch(json: any, wanted: Wanted, now = Timestamp.now()): Spot | null {
  for (const p of (Array.isArray(json?.places) ? json.places : []) as any[]) {
    const [lat, lng] = [p?.location?.latitude, p?.location?.longitude];
    if (typeof p?.id !== "string" || typeof lat !== "number" || typeof lng !== "number") continue;
    if (!wanted.closedToo && p.businessStatus && p.businessStatus !== "OPERATIONAL") continue;
    if (distanceMeters(wanted.near, { lat, lng }) > wanted.maxMeters) continue;
    if (sameName(wanted.name, String(p.displayName?.text ?? ""))) return { placeId: p.id, lat, lng, cell: cellOf({ lat, lng }), locatedAt: now };
  }
  return null;
}

// All "Pro" fields, so one request bills as "Text Search Pro".
const FIELD_MASK = "places.id,places.displayName,places.location,places.businessStatus";

/** Looks a place up on Google. Null when there is no good match. Throws when Google can't be asked. */
async function matchPlace(wanted: Wanted, usage: UsageContext): Promise<Spot | null> {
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
  return wanted.map((_, i) => (asked[i]?.status === "fulfilled" ? asked[i].value : undefined));
}

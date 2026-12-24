// Turns "The Blue Door, 12 Main St" from a web page or an article into the Google place the app can
// open. It is also the last check on what was found: a venue Google Maps doesn't know near here, or
// lists as closed, is dropped.
//
// Google's terms allow keeping a place ID for good and coordinates for 30 days, and nothing else.
// So the name shown in the app is the source's own, and coordinates carry the time they were read.

import * as logger from "firebase-functions/logger";
import { GOOGLE_API_KEY } from "../secrets";
import { tracedFetch } from "../tracing";
import { recordUsage, type UsageContext } from "../usage";
import { distanceMeters, type LatLng } from "./cells";

export const TEXT_SEARCH = "places-text-search-pro";
/** Coordinates are read again after this long, inside Google's 30 days. */
export const COORDINATES_DAYS = 25;

export interface Match {
  placeId: string;
  lat: number;
  lng: number;
}

export interface Wanted {
  name: string;
  /** Street address and city. May be empty when `near` is exact. */
  address: string;
  near: LatLng;
  maxMeters: number;
}

// Words that say what a place is, not which one.
const GENERIC = new Set([
  "the", "a", "an", "and", "of", "at", "in", "on", "de", "la", "le", "el", "bar", "pub", "cafe", "restaurant", "grill", "kitchen",
  "lounge", "club", "tavern", "house", "nyc", "new", "york", "museum", "park", "theatre", "theater", "building", "square",
]);

const words = (name: string) =>
  name.normalize("NFKD").replace(/[\u0300-\u036f'’]/g, "").toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(Boolean);

/** Do two names mean the same place? "Blue Door Bar & Grill" is "The Blue Door"; "Red Door" is not. Pure; tested. */
export function sameName(a: string, b: string): boolean {
  const [x, y] = [words(a), words(b)];
  const telling = (w: string[]) => w.filter((t) => !GENERIC.has(t));
  const [tx, ty] = [telling(x), telling(y)];
  // "The Pub" has no telling word, so then every word counts.
  const [p, q] = tx.length && ty.length ? [tx, ty] : [x, y];
  if (!p.length || !q.length) return false;
  const [short, long] = p.length <= q.length ? [p, new Set(q)] : [q, new Set(p)];
  return short.every((t) => long.has(t));
}

/** The first result that has the right name, is near enough and is open for business. Pure; tested. */
export function pickMatch(json: any, wanted: Wanted): Match | null {
  for (const p of (Array.isArray(json?.places) ? json.places : []) as any[]) {
    const [lat, lng] = [p?.location?.latitude, p?.location?.longitude];
    if (typeof p?.id !== "string" || typeof lat !== "number" || typeof lng !== "number") continue;
    if (p.businessStatus && p.businessStatus !== "OPERATIONAL") continue;
    if (distanceMeters(wanted.near, { lat, lng }) > wanted.maxMeters) continue;
    if (sameName(wanted.name, String(p.displayName?.text ?? ""))) return { placeId: p.id, lat, lng };
  }
  return null;
}

// All "Pro" fields, so one request bills as "Text Search Pro".
const FIELD_MASK = "places.id,places.displayName,places.location,places.businessStatus";

/** Looks a place up on Google. Null when there is no good match. Throws when Google can't be asked. */
export async function matchPlace(wanted: Wanted, usage: UsageContext): Promise<Match | null> {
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

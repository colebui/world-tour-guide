// Looks up a place on Google (Places API New) with a SERVER-side key: its review count (used to
// decide the quality tier) plus the facts the guide is written about (name, location, types, city).
//
// The app sends a name, types and location too, but those can't be trusted: a guide is cached
// under the place ID and served to everyone, so anyone could otherwise save a guide for a real
// landmark that was written from a made-up name or from instructions hidden in it. The guide is
// written from these server-side facts; the app's values are only a fallback, and a guide built
// from them is never cached (see writeGuide.ts).
//
// Requires the Places API (New) enabled on that key.

import * as logger from "firebase-functions/logger";
import { HttpError } from "./auth";
import { recordUsage, UsageContext } from "./usage";
import { tracedFetch } from "./tracing";

/** Google place IDs are URL-safe base64-ish strings. Anything else is refused before any lookup. */
const PLACE_ID_RE = /^[A-Za-z0-9_-]{10,300}$/;

export function isValidPlaceId(placeId: unknown): placeId is string {
  return typeof placeId === "string" && PLACE_ID_RE.test(placeId);
}

export interface PlaceFacts {
  reviewCount: number;
  name: string;
  lat: number | null;
  lng: number | null;
  types: string[];
  locality: string | null;
  address: string | null;
  website: string | null;
  /** Not open for business: closed for good or for now, or not open yet. */
  closed: boolean;
}

interface PlaceDetailsResponse {
  userRatingCount?: number;
  displayName?: { text?: string };
  location?: { latitude?: number; longitude?: number };
  types?: string[];
  addressComponents?: { longText?: string; types?: string[] }[];
  formattedAddress?: string;
  websiteUri?: string;
  businessStatus?: string;
}

/** Turns a Place Details response into PlaceFacts; null when it has no usable name. Exported for tests. */
export function toPlaceFacts(json: PlaceDetailsResponse): PlaceFacts | null {
  const name = json.displayName?.text?.trim();
  if (!name) return null;
  const component = (type: string) =>
    json.addressComponents?.find((c) => c.types?.includes(type))?.longText ?? null;
  const city = component("locality") ?? component("postal_town") ?? component("administrative_area_level_2");
  const region = component("administrative_area_level_1");
  const country = component("country");
  const locality = [city, region, country].filter(Boolean).join(", ") || null;
  return {
    reviewCount: json.userRatingCount ?? 0,
    name,
    lat: typeof json.location?.latitude === "number" ? json.location.latitude : null,
    lng: typeof json.location?.longitude === "number" ? json.location.longitude : null,
    types: Array.isArray(json.types) ? json.types.filter((t) => typeof t === "string") : [],
    locality,
    address: json.formattedAddress ?? null,
    website: json.websiteUri ?? null,
    closed: !!json.businessStatus && json.businessStatus !== "OPERATIONAL",
  };
}

// userRatingCount is an Enterprise-tier field, so this bills as "Place Details Enterprise". Google
// bills a request at its highest-tier field, so the extra Essentials/Pro fields cost nothing more.
const FIELD_MASK = "userRatingCount,displayName,location,types,addressComponents,formattedAddress,websiteUri,businessStatus";
/** Google answers in about 0.15 seconds. */
const TIMEOUT_MS = 5000;

/** Did Google say there is no such place? A 400 can also mean that it doesn't accept our key. Pure; tested. */
export const isUnknownPlace = (status: number, answer: string) =>
  status === 404 || (status === 400 && !/API[_ ]KEY/i.test(answer));

/**
 * Google's facts for the place, or null when Google can't be asked right now. Throws HttpError 404 when
 * there is no such place, because a guide to it would be made up, and nobody could open it twice.
 */
export async function fetchPlaceFacts(placeId: string, apiKey: string, usage?: UsageContext): Promise<PlaceFacts | null> {
  try {
    // Traced as "GET places.googleapis.com" (step "places"). The count itself is never put on the span.
    const res = await tracedFetch(`https://places.googleapis.com/v1/places/${encodeURIComponent(placeId)}`, {
      headers: {
        "X-Goog-Api-Key": apiKey,
        "X-Goog-FieldMask": FIELD_MASK,
      },
      signal: AbortSignal.timeout(TIMEOUT_MS),
    }, "places");
    if (!res.ok) {
      const unknown = isUnknownPlace(res.status, await res.text());
      logger.warn("place details lookup failed", { status: res.status, unknown });
      if (unknown) throw new HttpError(404, "unknown_place", "Google Maps no longer has this place");
      return null;
    }
    recordUsage(usage, {
      provider: "google", model: "places-details-enterprise", operation: "place_details", requests: 1,
    });
    return toPlaceFacts((await res.json()) as PlaceDetailsResponse);
  } catch (e) {
    if (e instanceof HttpError) throw e;
    logger.warn("place details lookup error", e as Error);
    return null;
  }
}

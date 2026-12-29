// Finding places and transit routes, with Google. The app asks these four routes (see api.ts)
// instead of calling Google itself, so no Google key ships inside the app.
//
//   /mapPins       POST { lat, lng, radius, interest? }          -> { places }  sights, or one interest
//   /popularPlaces POST { lat, lng, interest }                   -> { places }  best known, with ratings
//   /searchPlaces  POST { query, lat?, lng? }                    -> { places }  with addresses
//   /transitRoute  POST { from: { lat, lng }, to: { lat, lng } } -> { minutes, polyline, lines[] }
//
// The body of each route is one Google call. Its limits are checked in memory first and counted in
// Firestore while Google answers (see lookUp in gate.ts), so going through here costs little time.
// searchNearby() is also for other parts of the backend that need places.
//
// Nothing Google sends back is stored or cached here: its terms only allow keeping place IDs.
//
// Privacy: these requests say where someone is. Positions are rounded to about 100 meters before
// they go to Google (a route needs the real ones), they are never logged, and the traces leave out
// who asked.

import * as logger from "firebase-functions/logger";
import { HttpError, sendError } from "./auth";
import { prepareBudget } from "./budget";
import { authenticate, lookUp, type LookUpKind } from "./gate";
import { isInterest, leftOut, OFFICES, PLACE_TYPES, SIGHT_TYPES } from "./interests";
import { GOOGLE_API_KEY } from "./secrets";
import { tracedFetch, type Handler } from "./tracing";
import { recordUsage, type Operation, type UsageContext } from "./usage";

const GOOGLE_TIMEOUT_MS = 8_000;
/** What Google bills each kind of request as (pricing.ts). It depends on the fields asked for. */
const PINS = "places-nearby-pro";
export const RATED = "places-nearby-enterprise";
const TEXT_SEARCH = "places-text-search-pro";
const ROUTES = "routes-essentials";
/** A search that asks for nothing but IDs. Google doesn't bill those. */
const ID_SEARCH = "places-text-search-ids";
/** How far around a city's center Discover looks. */
const POPULAR_RADIUS_M = 4_000;

export interface Point { lat: number; lng: number }

export interface FoundPlace extends Point {
  id: string;
  name: string;
  types: string[];
  /** What it is in a word or two, such as "Wine Bar". */
  typeLabel: string | null;
  address: string | null;
  rating: number | null;
  ratingCount: number | null;
  /** Only when the search asked for `hours` and Google knows them. */
  hours?: Hours;
}

/** Whether a place is open at the moment, and when that changes next (UTC). */
export interface Hours { openNow: boolean; opensAt: string | null; closesAt: string | null }

export interface NearbySearch extends Point {
  /** Meters, 200 to 50,000. */
  radius: number;
  /** Google place types, at most 50 (see interests.ts). */
  types: string[];
  /** Asked for instead when Google rejects one of `types`. */
  fallback?: string[];
  /** At most 20, which is Google's limit. */
  max?: number;
  rank?: "POPULARITY" | "DISTANCE";
  /** Also asks for ratings. Google bills those requests at its higher Enterprise price. */
  ratings?: boolean;
  /** Also asks whether each place is open. Same price as ratings, so free next to them. */
  hours?: boolean;
}

// ---- Google ------------------------------------------------------------------------------------

/** Google couldn't make sense of the request: usually a place type it has renamed or dropped. */
class RejectedByGoogle extends HttpError {
  constructor() { super(502, "places_unavailable", "Google couldn't answer that. Try again."); }
}

/** One POST to Google, billed as `model`. */
async function askGoogle<T>(
  url: string,
  fields: string[],
  body: object,
  bill: { model: string; operation: Operation },
  usage: UsageContext | undefined
): Promise<T> {
  let res: globalThis.Response;
  try {
    res = await tracedFetch(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Goog-Api-Key": GOOGLE_API_KEY.value(),
        "X-Goog-FieldMask": fields.join(","),
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(GOOGLE_TIMEOUT_MS),
    }, "places");
  } catch (err) {
    logger.warn("google didn't answer", { operation: bill.operation, err: String(err) });
    throw new HttpError(502, "places_unavailable", "Couldn't reach Google. Try again.");
  }
  if (!res.ok) {
    const reason = (await res.text().catch(() => "")).replace(/api_key:[\w-]+/g, "api_key:(hidden)") // that's how it says who is blocked
      .replace(/\s+/g, " ").slice(0, 300);
    logger.error("google refused", { operation: bill.operation, status: res.status, reason });
    if (res.status === 400) throw new RejectedByGoogle();
    throw new HttpError(502, "places_unavailable", "Google couldn't answer that. Try again.");
  }
  recordUsage(usage, { provider: "google", requests: 1, ...bill });
  return (await res.json()) as T;
}

interface GooglePlace {
  id?: string;
  displayName?: { text?: string };
  location?: { latitude?: number; longitude?: number };
  types?: string[];
  primaryType?: string;
  primaryTypeDisplayName?: { text?: string };
  formattedAddress?: string;
  rating?: number;
  userRatingCount?: number;
  businessStatus?: string;
  currentOpeningHours?: { openNow?: boolean; nextOpenTime?: string; nextCloseTime?: string };
}

// All of these are billed at the Pro price or below.
const BASIC_FIELDS = ["id", "displayName", "location", "types", "primaryType", "primaryTypeDisplayName", "businessStatus"];
// These two sets are billed at the Enterprise price.
const RATING_FIELDS = ["rating", "userRatingCount"];
const HOURS_FIELDS = ["openNow", "nextOpenTime", "nextCloseTime"].map((f) => `currentOpeningHours.${f}`);

/** Null when Google doesn't say. A place that never closes has no closing time. */
function toHours(hours: GooglePlace["currentOpeningHours"]): Hours | null {
  if (typeof hours?.openNow !== "boolean") return null;
  return { openNow: hours.openNow, opensAt: hours.nextOpenTime ?? null, closesAt: hours.nextCloseTime ?? null };
}

/** Google's words for what a place mainly is. A sight that Google calls an office gets the sight's name instead. */
function toLabel({ primaryType = "", primaryTypeDisplayName, types = [] }: GooglePlace): string | null {
  const sight = OFFICES.includes(primaryType) && types.find((type) => SIGHT_TYPES.includes(type));
  if (!sight) return primaryTypeDisplayName?.text ?? null;
  return sight.split("_").map((word) => word[0].toUpperCase() + word.slice(1)).join(" "); // "Historical Landmark"
}

/**
 * Keeps the places we can show. `suggesting` also drops the ones that are closed for months or years,
 * or haven't opened yet: searching for them by name still finds them. Pure; tested.
 */
export function toFoundPlaces(json: { places?: GooglePlace[] }, suggesting = false): FoundPlace[] {
  return (json.places ?? []).flatMap((p) => {
    const { latitude: lat, longitude: lng } = p.location ?? {};
    const name = p.displayName?.text?.trim();
    if (!p.id || !name || lat === undefined || lng === undefined) return [];
    if (p.businessStatus === "CLOSED_PERMANENTLY") return [];
    if (suggesting && p.businessStatus && p.businessStatus !== "OPERATIONAL") return [];
    const hours = toHours(p.currentOpeningHours);
    return [{
      id: p.id,
      name,
      lat,
      lng,
      types: p.types ?? [],
      typeLabel: toLabel(p),
      address: p.formattedAddress ?? null,
      rating: p.rating ?? null,
      ratingCount: p.userRatingCount ?? null,
      ...(hours && { hours }),
    }];
  });
}

/** About 100 meters: plenty for a search this wide, and nobody learns the exact spot. */
export const roughly = (degrees: number) => Math.round(degrees * 1000) / 1000;

const placesUrl = (method: string) => `https://places.googleapis.com/v1/places:${method}`;
const placeFields = (fields: string[]) => fields.map((f) => `places.${f}`);

/** Places of the given types around a point, without the kinds that aren't worth a stop. */
export async function searchNearby(
  search: NearbySearch,
  usage: UsageContext | undefined,
  operation: Operation = search.ratings ? "popular_places" : "map_pins"
): Promise<FoundPlace[]> {
  const fields = [...BASIC_FIELDS, ...(search.ratings ? RATING_FIELDS : []), ...(search.hours ? HOURS_FIELDS : [])];
  const ask = (types: string[], excludedPrimaryTypes: string[]) => askGoogle<{ places?: GooglePlace[] }>(
    placesUrl("searchNearby"),
    placeFields(fields),
    {
      includedTypes: types.slice(0, 50),
      excludedPrimaryTypes,
      maxResultCount: Math.min(20, Math.max(1, search.max ?? 20)),
      rankPreference: search.rank ?? "POPULARITY",
      locationRestriction: {
        circle: {
          center: { latitude: roughly(search.lat), longitude: roughly(search.lng) },
          radius: Math.min(50_000, Math.max(200, search.radius)),
        },
      },
    },
    { model: search.ratings || search.hours ? RATED : PINS, operation },
    usage
  );
  const unwanted = leftOut(search.types);
  const { places = [] } = await ask(search.types, unwanted).catch((err) => {
    // The type Google no longer knows may be one of those to leave out.
    if (err instanceof RejectedByGoogle) return ask(search.fallback ?? search.types, []);
    throw err;
  });
  // Now and then Google sends one of them all the same.
  return toFoundPlaces({ places: places.filter((p) => !unwanted.includes(p.primaryType ?? "")) }, true);
}

/** Cities and places matching what someone typed, the ones near `near` first. */
export async function searchText(
  query: string,
  near: Point | null,
  usage: UsageContext | undefined
): Promise<FoundPlace[]> {
  const json = await askGoogle<{ places?: GooglePlace[] }>(
    placesUrl("searchText"),
    placeFields([...BASIC_FIELDS, "formattedAddress"]),
    {
      textQuery: query,
      // Without this Google favors places near the server.
      ...(near ? {
        locationBias: {
          circle: { center: { latitude: roughly(near.lat), longitude: roughly(near.lng) }, radius: 20_000 },
        },
      } : {}),
    },
    { model: TEXT_SEARCH, operation: "place_search" },
    usage
  );
  return toFoundPlaces(json);
}

/** About a rectangle that reaches this far in every direction. It ends at the date line. */
function rectangleAround({ lat, lng }: Point, reachM: number) {
  const dLat = reachM / 111_320;
  const dLng = dLat / Math.max(0.01, Math.cos((lat * Math.PI) / 180));
  return {
    low: { latitude: Math.max(-90, lat - dLat), longitude: Math.max(-180, lng - dLng) },
    high: { latitude: Math.min(90, lat + dLat), longitude: Math.min(180, lng + dLng) },
  };
}

/**
 * Google's ID for a sight that we know from elsewhere, or null when Google doesn't know it. This is free, but Google only
 * says which places it found, not what they are. So the ID has to turn up twice: as the best match for `fullName`, which
 * says the city too, and among what goes by its name within `reachM` of where it is.
 */
export async function findPlaceId(name: string, fullName: string, at: Point, reachM: number): Promise<string | null> {
  const search = async (body: object): Promise<string[]> => {
    const { places = [] } = await askGoogle<{ places?: GooglePlace[] }>(
      placesUrl("searchText"), placeFields(["id"]), body, { model: ID_SEARCH, operation: "known_places" }, undefined);
    return places.flatMap(({ id }) => id ?? []);
  };
  const [here, [best]] = await Promise.all([
    search({ textQuery: name, pageSize: 5, locationRestriction: { rectangle: rectangleAround(at, reachM) } }),
    search({ textQuery: fullName, pageSize: 1, locationBias: { circle: { center: { latitude: at.lat, longitude: at.lng }, radius: 2_000 } } }),
  ]);
  return best && here.includes(best) ? best : null;
}

export interface TransitRoute { minutes: number; polyline: string; lines: string[] }

interface GoogleRoutes {
  routes?: {
    duration?: string; // "1234s"
    polyline?: { encodedPolyline?: string };
    legs?: { steps?: { transitDetails?: { transitLine?: { name?: string; nameShort?: string } } }[] }[];
  }[];
}

/** Null when there is no way to get there by public transport. Pure; tested. */
export function toTransitRoute(json: GoogleRoutes): TransitRoute | null {
  const route = json.routes?.[0];
  const polyline = route?.polyline?.encodedPolyline;
  if (!route || !polyline) return null;
  const lines = (route.legs ?? [])
    .flatMap((leg) => leg.steps ?? [])
    .flatMap((step) => step.transitDetails?.transitLine?.nameShort ?? step.transitDetails?.transitLine?.name ?? []);
  return { minutes: Math.max(1, Math.round(parseFloat(route.duration ?? "0") / 60)), polyline, lines };
}

export async function findTransitRoute(from: Point, to: Point, usage: UsageContext | undefined): Promise<TransitRoute | null> {
  const waypoint = (p: Point) => ({ location: { latLng: { latitude: p.lat, longitude: p.lng } } });
  const json = await askGoogle<GoogleRoutes>(
    "https://routes.googleapis.com/directions/v2:computeRoutes",
    ["routes.duration", "routes.polyline.encodedPolyline", "routes.legs.steps.transitDetails.transitLine"],
    { origin: waypoint(from), destination: waypoint(to), travelMode: "TRANSIT" },
    { model: ROUTES, operation: "transit_route" },
    usage
  );
  return toTransitRoute(json);
}

// ---- What the app sends --------------------------------------------------------------------------

type Body = Record<string, unknown>;

/** Throws 400 unless `value` holds a real position. */
export function parsePoint(value: unknown): Point {
  const { lat, lng } = (value ?? {}) as Body;
  if (typeof lat !== "number" || typeof lng !== "number" || !(Math.abs(lat) <= 90) || !(Math.abs(lng) <= 180)) {
    throw new HttpError(400, "bad_request", "lat and lng are required");
  }
  return { lat, lng };
}

/** Sights when no interest is named. An unknown one is a 400, so a typo doesn't go unnoticed. */
export function parsePinSearch(body: Body): NearbySearch {
  const { interest, radius } = body;
  if (interest !== undefined && !isInterest(interest)) throw new HttpError(400, "bad_request", "unknown interest");
  return {
    ...parsePoint(body),
    radius: typeof radius === "number" && Number.isFinite(radius) ? radius : 1_500,
    ...(interest ? PLACE_TYPES[interest] : { types: SIGHT_TYPES }),
  };
}

/** Line breaks and repeated spaces become one space. At most 200 characters. */
export function parseQuery(value: unknown): string {
  const query = typeof value === "string" ? value.replace(/[\p{Cc}\s]+/gu, " ").trim().slice(0, 200) : "";
  if (!query) throw new HttpError(400, "bad_request", "query is required");
  return query;
}

// ---- Routes --------------------------------------------------------------------------------------

/** What the four routes share: read the question, check who's asking and their limits, ask Google. */
function answering<Question>(
  kind: LookUpKind,
  model: string,
  parse: (body: Body) => Question,
  ask: (question: Question, usage: UsageContext) => Promise<object>
): Handler {
  return async (req, res) => {
    if (req.method !== "POST") { res.status(405).json({ error: "Use POST" }); return; }
    prepareBudget();
    try {
      const question = parse((req.body ?? {}) as Body);
      const uid = await authenticate(req, null);
      res.json(await lookUp(req, uid, kind, { model }, (usage) => ask(question, usage)));
    } catch (err) {
      sendError(res, err);
    }
  };
}

export const mapPins = answering("map_pins", PINS, parsePinSearch, async (search, usage) => ({
  places: await searchNearby(search, usage),
}));

export const popularPlaces = answering(
  "popular_places",
  RATED,
  (body) => ({ ...parsePinSearch({ interest: "sightseeing", ...body }), radius: POPULAR_RADIUS_M, ratings: true }),
  async (search, usage) => ({ places: await searchNearby(search, usage) })
);

export const searchPlaces = answering(
  "place_search",
  TEXT_SEARCH,
  (body) => ({ query: parseQuery(body.query), near: body.lat === undefined ? null : parsePoint(body) }),
  async ({ query, near }, usage) => ({ places: await searchText(query, near, usage) })
);

export const transitRoute = answering(
  "transit_route",
  ROUTES,
  (body) => ({ from: parsePoint(body.from), to: parsePoint(body.to) }),
  async ({ from, to }, usage) => {
    const route = await findTransitRoute(from, to, usage);
    if (!route) throw new HttpError(404, "no_route", "There's no public transport between these places");
    return route;
  }
);

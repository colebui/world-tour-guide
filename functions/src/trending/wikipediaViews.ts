// Where the hot meter gets its numbers for sights, museums, parks and other places with an article:
// how many people read the place's Wikipedia page each day. The counts are free, public domain and
// may be kept, which Google review counts may not.
//
// One Action API query returns the best-known articles around a point with their short
// descriptions, a second returns 60 days of views for up to 50 of them. Both go to en.wikipedia.org.

import { wikimediaJson, WikimediaError } from "../wikimedia";
import type { LatLng } from "./cells";
import type { DailyCounts } from "./score";
import type { HotCategory } from "./store";

const API = "https://en.wikipedia.org/w/api.php";
const PAGES_PER_VIEWS_QUERY = 50;
const VIEW_DAYS = 60;
/** An answer covers about 9 pages' views at a time, so 50 pages take around 6 parts. */
const MAX_PARTS = 20;

export interface Article {
  pageId: number;
  title: string;
  lat: number;
  lng: number;
  category: HotCategory;
}

/** What Wikipedia has around a point, best known first. */
export interface Surroundings {
  /** Somewhere to go. */
  places: Article[];
  /** Cities and neighborhoods, e.g. "SoHo, Manhattan (Neighborhood in New York City)". */
  areas: string[];
  city: string | null;
}

export const articleUrl = (title: string) => `https://en.wikipedia.org/wiki/${encodeURIComponent(title.replace(/ /g, "_"))}`;

/** "SoHo (Manhattan)" and "SoHo, Manhattan" are both called "SoHo". Pure; tested. */
export const articleName = (title: string) => title.replace(/\s*\([^)]*\)$/, "").replace(/,.*$/, "").trim() || title;

/** The part of a short description that says what a thing is: "Park in Museum Mile" is a park. */
const kindOf = (description: string) => description.split(/\b(?:in|on|at|near|from|of)\b/i)[0].trim();

// Things with coordinates that nobody visits: events, transport, districts, organizations.
const NOT_A_PLACE = new RegExp(
  "\\b(attacks?|bombing|shooting|stabbing|murders?|massacre|killings?|riots?|crash|collapse|disaster|hijacking|protests?|battle|siege|" +
  "robbery|heist|accident|explosion|election|company|corporation|newspaper|magazine|law firm|neighbou?rhood|borough|suburb|" +
  "street|avenue|road|highway|subway|metro|tram|bus|railway line|school|university|college|hospital|constituency|parish|consulate|embassy|" +
  "upper house|lower house|former|defunct|demolished|proposed|cancelled|unbuilt)\\b", "i");
/** Listed buildings are described only as "historic place", so the name has to say what they are. */
const NOT_FOR_VISITORS = /\b(hospital|high school|elementary school|middle school|fire station)\b/i;

// First match wins, so the specific kinds come before the general ones.
const CATEGORY_WORDS: readonly (readonly [HotCategory, RegExp])[] = [
  ["nightlife", /\b(night ?club|music venue|jazz club|comedy club|cabaret)\b/i],
  ["drinks", /\b(bar|pub|tavern|brewery|distillery|winery|speakeasy)\b/i],
  ["coffee", /\b(caf[eé]|coffee ?house|coffee shop|bakery|patisserie|tea ?house)\b/i],
  ["food", /\b(restaurant|diner|eatery|steakhouse|pizzeria|food hall|delicatessen|bistro)\b/i],
  ["museums", /\b(museum|art gallery|gallery|arts? cent(er|re))\b/i],
  ["activities", /\b(theat(er|re)|opera house|concert hall|zoo|aquarium|amusement park|theme park|stadium|arena|planetarium|ferris wheel|ice rink|observation deck|venue|performance halls?|performing arts)\b/i],
  ["outdoors", /\b(park|gardens?|beach|lake|reservoir|waterfalls?|mountain|hill|trail|nature reserve|island|canyon|cave|forest|viewpoint)\b/i],
  ["shopping", /\b(market|shopping|department store|book ?(store|shop)|mall)\b/i],
  ["sightseeing", /\b(monument|memorial|statue|sculpture|church|cathedral|basilica|chapel|abbey|monastery|mosque|temple|synagogue|shrine|palace|castle|capitol|fort|fortress|tower|skyscraper|building|bridge|square|plaza|piazza|fountain|ruins|archaeological|historic|landmark|mansion|house|villa|library|terminal|lighthouse|pier|cemetery|city hall|gate|arch|tomb|mausoleum|pyramid|observatory|attraction|artwork|mural|installation|museum ship)\b/i],
];

const CITY = /\b(city|town|village|capital|metropolis|municipality|commune)$/i;
const PART_OF_CITY = /\b(neighbou?rhood|(?<!historic )district|borough|quarter|suburb|ward|arrondissement|hamlet|settlement|community)$/i;

/**
 * What kind of place an article is about, or null when it isn't somewhere to go. Uses the article's
 * short description, e.g. "Art museum in Manhattan, New York". Pure; tested.
 */
export function categoryFor(title: string, description: string): HotCategory | null {
  if (!description || /^(\d{4}|list of|timeline of|history of)\b/i.test(title)) return null;
  const kind = kindOf(description);
  if (NOT_A_PLACE.test(kind) || NOT_FOR_VISITORS.test(title) || CITY.test(kind) || PART_OF_CITY.test(kind)) return null;
  return CATEGORY_WORDS.find(([, words]) => words.test(kind))?.[0] ?? null;
}

const MAX_AREAS = 8;

/** Sorts the pages around a point into places to go and the areas they are in. Pure; tested. */
export function parseSurroundings(pages: readonly any[]): Surroundings {
  const out: Surroundings = { places: [], areas: [], city: null };
  // `index` is the page's place in the search result; the API returns pages in page id order.
  for (const p of [...pages].sort((a, b) => (a?.index ?? Infinity) - (b?.index ?? Infinity))) {
    const at = p?.coordinates?.[0];
    if (typeof p?.pageid !== "number" || typeof p.title !== "string" || typeof at?.lat !== "number" || typeof at?.lon !== "number") continue;
    const description = typeof p.description === "string" ? p.description : "";
    const category = categoryFor(p.title, description);
    if (category) {
      out.places.push({ pageId: p.pageid, title: p.title, lat: at.lat, lng: at.lon, category });
      continue;
    }
    const kind = kindOf(description);
    if (CITY.test(kind)) out.city ??= p.title;
    else if (!PART_OF_CITY.test(kind)) continue;
    if (out.areas.length < MAX_AREAS) out.areas.push(`${p.title} (${description})`);
  }
  return out;
}

/** Adds one page views answer to `into`: page id -> counts by date. Pure; tested. */
export function mergeViews(json: any, into: Map<number, Map<string, number | null>>): void {
  for (const p of (json?.query?.pages ?? []) as any[]) {
    if (typeof p?.pageid !== "number" || !p.pageviews) continue;
    const days = into.get(p.pageid) ?? new Map<string, number | null>();
    for (const [date, n] of Object.entries(p.pageviews)) days.set(date, typeof n === "number" ? n : null);
    into.set(p.pageid, days);
  }
}

/** Oldest first, one entry per day up to the last day that has a number. Pure; tested. */
export function toDailyCounts(days: Map<string, number | null>): DailyCounts {
  const sorted = [...days].sort(([a], [b]) => a.localeCompare(b)).map(([, n]) => n);
  // Yesterday's count is often not in yet. That is a missing day at the end, not a quiet day.
  while (sorted.length && sorted[sorted.length - 1] === null) sorted.pop();
  return sorted;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Collectors run in the background, so when Wikipedia says "slow down" they wait and try again. */
async function patientJson(params: Record<string, string>): Promise<any> {
  const url = `${API}?${new URLSearchParams({ action: "query", format: "json", formatversion: "2", ...params })}`;
  for (let attempt = 0; ; attempt++) {
    try {
      const json = await wikimediaJson(url, "wikipedia");
      if (json?.error) throw new Error(`Wikipedia answered "${json.error.code}"`); // sent with status 200
      return json;
    } catch (err) {
      const busy = err instanceof WikimediaError && (err.status === 429 || err.status === 503);
      if (!busy || attempt >= 3) throw err;
      await sleep(15_000 * (attempt + 1));
    }
  }
}

/** Runs a query to its end. Large answers come in parts. */
async function allParts(params: Record<string, string>, onPart: (json: any) => void): Promise<void> {
  let more: Record<string, string> = {};
  for (let i = 0; i < MAX_PARTS; i++) {
    const json = await patientJson({ ...params, ...more });
    onPart(json);
    if (!json?.continue) return;
    more = json.continue;
  }
}

/** The articles within `radiusM` of a point. The ones most other articles link to come first. */
export async function fetchSurroundings(center: LatLng, radiusM: number, limit = 500): Promise<Surroundings> {
  const pages = new Map<number, any>();
  await allParts({
    generator: "search", gsrsearch: `nearcoord:${Math.round(radiusM / 1000)}km,${center.lat},${center.lng}`,
    gsrsort: "incoming_links_desc", gsrlimit: String(limit), prop: "coordinates|description", colimit: "max",
  }, (json) => {
    for (const p of (json?.query?.pages ?? []) as any[]) pages.set(p.pageid, { ...pages.get(p.pageid), ...p });
  });
  return parseSurroundings([...pages.values()]);
}

/** Daily views of each article over the last 60 days, by page id. */
export async function fetchViews(pageIds: readonly number[]): Promise<Map<number, DailyCounts>> {
  const all = new Map<number, Map<string, number | null>>();
  for (let i = 0; i < pageIds.length; i += PAGES_PER_VIEWS_QUERY) {
    await allParts(
      { prop: "pageviews", pvipdays: String(VIEW_DAYS), pageids: pageIds.slice(i, i + PAGES_PER_VIEWS_QUERY).join("|") },
      (json) => mergeViews(json, all),
    );
  }
  return new Map([...all].map(([id, days]) => [id, toDailyCounts(days)]));
}

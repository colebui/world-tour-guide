// Where the hot meter gets its numbers for sights, museums, parks and other places with an article:
// how many people read the place's Wikipedia page each day. The counts are free, public domain and
// may be kept, which Google review counts may not.
//
// One Action API query returns the articles around a point with their short descriptions, a second
// returns 60 days of views for up to 50 of them. Both go to en.wikipedia.org.

import { wikimediaJson, WikimediaError } from "../wikimedia";
import type { LatLng } from "./cells";
import type { DailyCounts } from "./score";
import type { HotCategory } from "./store";

const API = "https://en.wikipedia.org/w/api.php";
const PAGES_PER_VIEWS_QUERY = 50;
const VIEW_DAYS = 60;
const MAX_CONTINUES = 10;

export interface Article {
  pageId: number;
  title: string;
  description: string;
  lat: number;
  lng: number;
  category: HotCategory;
}

export const articleUrl = (title: string) => `https://en.wikipedia.org/wiki/${encodeURIComponent(title.replace(/ /g, "_"))}`;

// Things with coordinates that nobody visits: events, transport, districts, organizations.
const NOT_A_PLACE = new RegExp(
  "\\b(attacks?|bombing|shooting|stabbing|murders?|massacre|killings?|riots?|crash|collapse|disaster|hijacking|protests?|battle|siege|" +
  "robbery|heist|accident|explosion|election|company|corporation|newspaper|magazine|law firm|neighbou?rhood|borough|suburb|" +
  "street|avenue|road|highway|subway|metro|tram|bus|railway line|school|university|college|hospital|constituency|parish|consulate|embassy|" +
  "former|defunct|demolished|proposed|cancelled|unbuilt)\\b", "i");

// First match wins, so the specific kinds come before the general ones.
const CATEGORY_WORDS: readonly (readonly [HotCategory, RegExp])[] = [
  ["nightlife", /\b(night ?club|music venue|jazz club|comedy club|cabaret)\b/i],
  ["drinks", /\b(bar|pub|tavern|brewery|distillery|winery|speakeasy)\b/i],
  ["coffee", /\b(caf[eé]|coffee ?house|coffee shop|bakery|patisserie|tea ?house)\b/i],
  ["food", /\b(restaurant|diner|eatery|steakhouse|pizzeria|food hall|delicatessen|bistro)\b/i],
  ["museums", /\b(museum|art gallery|gallery|arts? cent(er|re))\b/i],
  ["activities", /\b(theat(er|re)|opera house|concert hall|zoo|aquarium|amusement park|theme park|stadium|arena|planetarium|ferris wheel|ice rink|observation deck)\b/i],
  ["outdoors", /\b(park|gardens?|beach|lake|waterfalls?|mountain|hill|trail|nature reserve|island|canyon|cave|forest|viewpoint)\b/i],
  ["shopping", /\b(market|shopping|department store|book ?(store|shop)|mall)\b/i],
  ["sightseeing", /\b(monument|memorial|statue|sculpture|church|cathedral|basilica|chapel|abbey|monastery|mosque|temple|synagogue|shrine|palace|castle|fort|fortress|tower|skyscraper|building|bridge|square|plaza|piazza|fountain|ruins|archaeological|historic|landmark|mansion|house|villa|library|terminal|lighthouse|pier|cemetery|city hall|gate|arch|tomb|mausoleum|pyramid|observatory|attraction|artwork|mural|installation|museum ship)\b/i],
];

/**
 * What kind of place an article is about, or null when it isn't somewhere to go. Uses the article's
 * short description, e.g. "Art museum in Manhattan, New York". Pure; tested.
 */
export function categoryFor(title: string, description: string): HotCategory | null {
  if (!description || /^(\d{4}|list of|timeline of|history of)\b/i.test(title)) return null;
  const kind = description.split(/\b(?:in|on|at|near|from|of)\b/i)[0]; // "Park in Museum Mile" is a park
  if (NOT_A_PLACE.test(kind)) return null;
  return CATEGORY_WORDS.find(([, words]) => words.test(kind))?.[0] ?? null;
}

/** Turns a geosearch answer into the articles that are places. Pure; tested. */
export function parseArticles(json: any): Article[] {
  const pages: any[] = json?.query?.pages ?? [];
  return pages.flatMap((p) => {
    const at = p?.coordinates?.[0];
    if (typeof p?.pageid !== "number" || typeof p.title !== "string" || typeof at?.lat !== "number" || typeof at?.lon !== "number") return [];
    const description = typeof p.description === "string" ? p.description : "";
    const category = categoryFor(p.title, description);
    return category ? [{ pageId: p.pageid, title: p.title, description, lat: at.lat, lng: at.lon, category }] : [];
  });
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
      return await wikimediaJson(url, "wikipedia");
    } catch (err) {
      const busy = err instanceof WikimediaError && (err.status === 429 || err.status === 503);
      if (!busy || attempt >= 3) throw err;
      await sleep(15_000 * (attempt + 1));
    }
  }
}

/** The places with an article within `radiusM` (at most 10 km) of a point, nearest first. */
export async function fetchArticles(center: LatLng, radiusM: number, limit = 200): Promise<Article[]> {
  const base = {
    generator: "geosearch", ggscoord: `${center.lat}|${center.lng}`, ggsradius: String(Math.round(Math.min(10_000, radiusM))),
    ggslimit: String(limit), prop: "coordinates|description", colimit: "max",
  };
  const found = new Map<number, any>();
  let more: Record<string, string> = {};
  for (let i = 0; i < MAX_CONTINUES; i++) {
    const json = await patientJson({ ...base, ...more });
    for (const p of (json?.query?.pages ?? []) as any[]) found.set(p.pageid, { ...found.get(p.pageid), ...p });
    if (!json?.continue) break;
    more = json.continue;
  }
  return parseArticles({ query: { pages: [...found.values()] } });
}

/** Daily views of each article over the last 60 days, by page id. */
export async function fetchViews(pageIds: readonly number[]): Promise<Map<number, DailyCounts>> {
  const all = new Map<number, Map<string, number | null>>();
  for (let i = 0; i < pageIds.length; i += PAGES_PER_VIEWS_QUERY) {
    const base = { prop: "pageviews", pvipdays: String(VIEW_DAYS), pageids: pageIds.slice(i, i + PAGES_PER_VIEWS_QUERY).join("|") };
    let more: Record<string, string> = {};
    for (let n = 0; n < MAX_CONTINUES; n++) {
      const json = await patientJson({ ...base, ...more });
      mergeViews(json, all);
      if (!json?.continue) break;
      more = json.continue;
    }
  }
  return new Map([...all].map(([id, days]) => [id, toDailyCounts(days)]));
}

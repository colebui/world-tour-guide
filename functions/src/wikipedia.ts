// Finds the Wikipedia article about a place. The guide is built on the whole article, and its
// pictures are the best photos of the place we can get (photos.ts).
//
// One search finds the right article. It returns the five likeliest ones together with their openings
// and coordinates, and prefers the ones near the place. The checks below are strict: no article is
// better than the wrong one. A second request gets the whole text, because Wikipedia only sends
// openings for more than one article at a time.

import * as logger from "firebase-functions/logger";
import { inSpan, markError } from "./tracing";
import { wikimediaJson } from "./wikimedia";

export interface Article {
  title: string;
  url: string;
  /** The whole article, as plain text with its headings. Only the opening if the rest didn't come. */
  extract: string;
  /** True when the article is about this very spot, and not about, say, a chain with many shops. */
  isLocal: boolean;
}

/** What we know about the place we're looking for. */
export interface Spot {
  name: string;
  lat?: number;
  lng?: number;
}

/** One search result, as the API returns it. Its extract is the article's opening. */
export interface Page {
  title: string;
  index?: number;
  extract?: string;
  fullurl?: string;
  coordinates?: { lat: number; lon: number }[];
  pageprops?: { disambiguation?: string };
}

/** Only stops a freak article, which would cost over 10 cents to read. The British Museum's, a long one, has 118,000. */
const MAX_CHARACTERS = 200_000;

/** The article about a place, or null when there is none or Wikipedia doesn't answer. */
export async function findArticle(spot: Spot): Promise<Article | null> {
  return inSpan("wikipedia.grounding", "wikipedia", async (span) => {
    try {
      const reply = await wikimediaJson(searchUrl(spot), "wikipedia");
      const page = pickPage(reply?.query?.pages ?? [], spot);
      span.setAttribute("wg.wikipedia.found", Boolean(page));
      if (!page) return null;
      return {
        title: page.title,
        url: page.fullurl ?? `https://en.wikipedia.org/wiki/${encodeURIComponent(page.title.replace(/ /g, "_"))}`,
        extract: shorten(await wholeText(page), MAX_CHARACTERS),
        isLocal: Boolean(page.coordinates?.length),
      };
    } catch (err) {
      logger.warn("wikipedia lookup failed", { err: String(err) });
      markError(span, err); // best-effort step: the guide is still written, just without an article
      return null;
    }
  });
}

/** All of an article's text. Its opening is better than nothing, so that is the answer when this fails. */
async function wholeText(page: Page): Promise<string> {
  const query = new URLSearchParams({
    action: "query", format: "json", formatversion: "2", titles: page.title, prop: "extracts", explaintext: "1",
  });
  try {
    const reply = await wikimediaJson(`https://en.wikipedia.org/w/api.php?${query}`, "wikipedia");
    return reply?.query?.pages?.[0]?.extract || page.extract!;
  } catch (err) {
    logger.warn("only the article's opening was loaded", { err: String(err) });
    return page.extract!;
  }
}

/**
 * True when an article is about one spot, going by its coordinates. A chain's article has none, and its
 * pictures show other shops. Throws when Wikipedia doesn't answer.
 */
export async function isLocalArticle(title: string): Promise<boolean> {
  const query = new URLSearchParams({
    action: "query", format: "json", formatversion: "2", titles: title, redirects: "1", prop: "coordinates",
  });
  const reply = await wikimediaJson(`https://en.wikipedia.org/w/api.php?${query}`, "wikipedia");
  return Boolean(reply?.query?.pages?.[0]?.coordinates?.length);
}

/** Exported for tests. */
export function searchUrl({ name, lat, lng }: Spot): string {
  // Only words: characters such as " - ~ : have a special meaning in a search.
  const words = name.replace(/[^\p{L}\p{N}']+/gu, " ").trim().slice(0, 120);
  const near = lat !== undefined && lng !== undefined ? `boost-nearcoord:1km,${lat},${lng} ` : "";
  const query = new URLSearchParams({
    action: "query", format: "json", formatversion: "2",
    generator: "search", gsrsearch: near + words, gsrlimit: "5",
    prop: "extracts|coordinates|info|pageprops",
    exintro: "1", explaintext: "1", exlimit: "5", colimit: "5", inprop: "url", ppprop: "disambiguation",
  });
  return `https://en.wikipedia.org/w/api.php?${query}`;
}

const SMALL_WORDS = new Set(["the", "and", "for", "les", "las", "los", "del", "der", "die", "das"]);

/** The words that identify a name: no accents, no short or filler words. */
export function keyWords(text: string): string[] {
  const plain = text.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase();
  return [...new Set(plain.split(/[^\p{L}\p{N}]+/u).filter((w) => w.length > 2 && !SMALL_WORDS.has(w)))];
}

/** How alike two names are: 2 when they have the same words, 0 when they share none. */
export function likeness(a: string, b: string): number {
  const [wordsA, wordsB] = [keyWords(a), keyWords(b)];
  if (!wordsA.length || !wordsB.length) return a.trim().toLowerCase() === b.trim().toLowerCase() ? 2 : 0;
  const shared = wordsA.filter((w) => wordsB.includes(w)).length;
  return shared / wordsA.length + shared / wordsB.length;
}

export function metersBetween(aLat: number, aLng: number, bLat: number, bLng: number): number {
  const rad = Math.PI / 180;
  const x = (bLng - aLng) * rad * Math.cos(((aLat + bLat) / 2) * rad);
  return 6_371_000 * Math.hypot(x, (bLat - aLat) * rad);
}

/** The result that is about this very place, or null. Pure; exported for tests. */
export function pickPage(pages: Page[], spot: Spot): Page | null {
  const ranked = pages
    .filter((p) => p.extract?.trim() && p.pageprops?.disambiguation === undefined)
    .sort((a, b) => (a.index ?? 0) - (b.index ?? 0));
  let best: { page: Page; score: number } | null = null;
  for (const [rank, page] of ranked.entries()) {
    const score = likeness(page.title, spot.name);
    if (!isAbout(page, spot, score, rank)) continue;
    if (!best || score > best.score) best = { page, score };
  }
  return best?.page ?? null;
}

function isAbout(page: Page, spot: Spot, score: number, rank: number): boolean {
  const at = page.coordinates?.[0];
  if (at && spot.lat !== undefined && spot.lng !== undefined) {
    const meters = metersBetween(spot.lat, spot.lng, at.lat, at.lon);
    // The top result right on the spot, under another name ("SFMOMA").
    if (rank === 0 && meters <= 75) return true;
    if (score < 1.2) return false;
    // The more alike the names, the farther apart the two may put the same place. Three words or
    // more leave little doubt, and parks that size have centers miles apart.
    const limit = score < 1.6 ? 1_000 : keyWords(page.title).length < 3 ? 3_000 : 30_000;
    return meters <= limit;
  }
  // No location to compare, as for a chain of shops: every word of the title must be in the name.
  const title = keyWords(page.title);
  const name = keyWords(spot.name);
  return title.every((w) => name.includes(w)) && (title.length > 1 || title.length === name.length) && score >= 1.4;
}

/** Cuts a text to `max` characters, at the end of a sentence. Paragraphs and headings stay on their own lines. */
export function shorten(text: string, max: number): string {
  const clean = text.replace(/[^\S\n]+/g, " ").replace(/ ?\n\s*/g, "\n").trim();
  if (clean.length <= max) return clean;
  const cut = clean.slice(0, max);
  const end = cut.lastIndexOf(". ");
  return end > max / 2 ? cut.slice(0, end + 1) : cut;
}

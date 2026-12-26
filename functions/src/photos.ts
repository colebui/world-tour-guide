// Photos of a place, all freely licensed and from Wikimedia Commons, with their credits.
//
// The best source is the place's own Wikipedia article: its editors already chose good pictures of
// exactly this place. Two quick calls get them, the list of pictures and then their credits. A
// place without an article gets photos that people took on the spot and named after it, if there
// are any. No photo is better than a photo of something else, such as another shop of the chain.

import * as logger from "firebase-functions/logger";
import { inSpan, markError } from "./tracing";
import { wikimediaJson } from "./wikimedia";
import { keyWords, type Spot } from "./wikipedia";

/** One photo as it is saved with a guide. */
export interface Photo {
  /** 1,280 pixels wide, or the original if that is smaller. */
  url: string;
  source: string;
  attribution: string;
  license: string;
  /** Size of the original. */
  width: number;
  height: number;
}

export interface PhotoResult {
  photos: Photo[];
  /** True when Wikimedia didn't answer, so "no photos" is not a real answer. */
  failed: boolean;
}

/** Raise this after improving the search below: saved guides without photos are then looked up again. */
export const PHOTOS_VERSION = 3;
const MAX_PHOTOS = 4;
/**
 * One of the sizes Wikimedia keeps ready (20, 40, 60, 120, 250, 330, 500, 960, 1280, 1920, 3840).
 * Others are made on request, which is slow and gets refused. The app asks for a smaller one of
 * these by changing the number in the address.
 */
const PHOTO_WIDTH = 1280;
/** How many of an article's pictures to look at closely. */
const MAX_CANDIDATES = 16;

/** Finds up to four photos, best first. `article` is the title of the article about the place. Never throws. */
export async function findPhotos(spot: Spot, article: string | null): Promise<PhotoResult> {
  return inSpan("photos.find", "photos", async (span) => {
    try {
      let photos = article ? await articlePhotos(article, spot.name) : [];
      if (!photos.length) photos = await photosTakenThere(spot);
      span.setAttribute("wg.photos.count", photos.length);
      return { photos, failed: false };
    } catch (err) {
      // Best-effort step: the guide still ships without photos, but the trace shows why.
      logger.warn("photo lookup failed", { err: String(err) });
      markError(span, err);
      return { photos: [], failed: true };
    }
  });
}

// ---- Pictures in the article -----------------------------------------------------------------------

/** One picture in an article, as the API lists it. */
export interface ListedImage {
  title: string;
  type?: string;
  leadImage?: boolean;
  showInGallery?: boolean;
}

async function articlePhotos(article: string, placeName: string): Promise<Photo[]> {
  const page = encodeURIComponent(article.replace(/ /g, "_"));
  const list = await wikimediaJson(`https://en.wikipedia.org/api/rest_v1/page/media-list/${page}`, "photos");
  const names = [...keyWords(placeName), ...keyWords(article)];
  const candidates = pickCandidates(list?.items ?? [], names);
  if (!candidates.length) return [];

  const query = new URLSearchParams({
    action: "query", format: "json", formatversion: "2", titles: candidates.map((c) => c.title).join("|"), ...IMAGE_INFO,
  });
  const reply = await wikimediaJson(`https://en.wikipedia.org/w/api.php?${query}`, "photos");
  const files = new Map<string, FilePage>((reply?.query?.pages ?? []).map((p: FilePage) => [p.title, p]));
  return rank(candidates.flatMap(({ title, leadImage }) => {
    const file = files.get(title.replace(/_/g, " "));
    return file ? [{ ...file, isLead: leadImage === true }] : [];
  }), names);
}

/** Pictures that aren't photos of the place today, going by their file name. */
const NOT_A_PHOTO = new Set([
  "map", "plan", "logo", "icon", "seal", "flag", "arms", "drawing", "sketch", "engraving", "etching", "lithograph",
  "painting", "diagram", "section", "elevation", "ticket", "poster", "stamp", "portrait", "signature", "newspaper",
  "caricature", "medal", "model", "postcard", "chart", "graph",
]);

/** A file name as words: "File:TexasStateCapitol-2010-01.JPG" -> texas, state, capitol, 2010. */
const fileWords = (title: string) =>
  keyWords(title.replace(/^File:/, "").replace(/\.\w+$/, "").replace(/(\p{Ll})(\p{Lu})/gu, "$1 $2"));

const isNamed = (title: string, names: string[]) => fileWords(title).some((w) => names.includes(w));

/** The pictures worth looking at, likeliest first. Exported for tests. */
export function pickCandidates(items: ListedImage[], names: string[]): ListedImage[] {
  const photos = items.filter((i) => {
    if (i.type !== "image" || i.showInGallery === false || !/\.jpe?g$/i.test(i.title)) return false;
    const words = fileWords(i.title);
    if (i.leadImage) return !words.includes("logo"); // the only thing that is never the place itself
    return !words.some((w) => NOT_A_PHOTO.has(w)) && !words.some((w) => /^1[0-9]\d\d$/.test(w) && Number(w) < 1980);
  });
  const order = (i: ListedImage) => (i.leadImage ? 0 : isNamed(i.title, names) ? 1 : 2);
  return photos
    .map((item, at) => ({ item, at }))
    .sort((a, b) => order(a.item) - order(b.item) || a.at - b.at)
    .slice(0, MAX_CANDIDATES)
    .map(({ item }) => item);
}

// ---- Photos taken on the spot --------------------------------------------------------------------

async function photosTakenThere({ name, lat, lng }: Spot): Promise<Photo[]> {
  const words = keyWords(name);
  if (lat === undefined || lng === undefined || !words.length) return [];
  const query = new URLSearchParams({
    action: "query", format: "json", formatversion: "2",
    generator: "search", gsrnamespace: "6", gsrlimit: "10",
    gsrsearch: `filetype:bitmap nearcoord:1km,${lat},${lng} ${words.join(" ")}`,
    ...IMAGE_INFO,
  });
  const reply = await wikimediaJson(`https://commons.wikimedia.org/w/api.php?${query}`, "photos");
  const files: FilePage[] = reply?.query?.pages ?? [];
  const sameName = files.filter((f) => words.every((w) => fileWords(f.title).includes(w)));
  return rank(sameName.sort((a, b) => (a.index ?? 0) - (b.index ?? 0)), words);
}

// ---- Choosing -------------------------------------------------------------------------------------

/** Which details of a file to ask for. */
export const IMAGE_INFO = {
  prop: "imageinfo", iiprop: "url|extmetadata|size|mime", iiurlwidth: String(PHOTO_WIDTH),
  iiextmetadatafilter: "Artist|LicenseShortName|DateTimeOriginal",
};

/** One file with its details, as the API returns it. */
export interface FilePage {
  title: string;
  index?: number;
  /** "shared" for Wikimedia Commons, where everything is free to use. */
  imagerepository?: string;
  isLead?: boolean;
  imageinfo?: {
    url: string;
    thumburl?: string;
    width: number;
    height: number;
    mime: string;
    extmetadata?: Partial<Record<"Artist" | "LicenseShortName" | "DateTimeOriginal", { value: string }>>;
  }[];
}

/** The best photos, in order: the article's main picture, then recent ones named after the place. Exported for tests. */
export function rank(files: FilePage[], names: string[]): Photo[] {
  const scored = files.flatMap((file, at) => {
    const info = file.imageinfo?.[0];
    if (!info || info.mime !== "image/jpeg" || file.imagerepository === "local") return [];
    const shape = info.width / info.height;
    const isSharp = Math.max(info.width, info.height) >= 1000;
    if (!file.isLead && (!isSharp || shape < 0.5 || shape > 2.6)) return [];
    const year = Number(/\b(1[0-9]\d\d|20\d\d)\b/.exec(plainText(info.extmetadata?.DateTimeOriginal?.value))?.[1]);
    const age = Number.isNaN(year) ? 1 : year >= 1995 ? 2 : 0;
    const score = (file.isLead ? 100 : 0) + (isNamed(file.title, names) ? 2 : 0) + age + (shape > 1 ? 0.5 : 0);
    return score >= 2 ? [{ info, score, at }] : [];
  });
  return scored
    .sort((a, b) => b.score - a.score || a.at - b.at)
    .slice(0, MAX_PHOTOS)
    .map(({ info }) => ({
      url: withoutTracking(info.thumburl || info.url),
      source: "Wikimedia Commons",
      attribution: plainText(info.extmetadata?.Artist?.value).slice(0, 120) || "Unknown",
      license: plainText(info.extmetadata?.LicenseShortName?.value) || "See source",
      width: info.width,
      height: info.height,
    }));
}

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " " };

/** Credits come as HTML. */
function plainText(html?: string): string {
  return (html ?? "")
    .replace(/<[^>]*>/g, "")
    .replace(/&(?:#(\d+)|(\w+));/g, (all, code, name) => (code ? String.fromCodePoint(Number(code)) : ENTITIES[name] ?? all))
    .replace(/\s+/g, " ")
    .trim();
}

/** Drops Commons' utm_* tracking parameters so stored links are clean and stable. */
export function withoutTracking(url: string): string {
  try {
    const u = new URL(url);
    for (const k of [...u.searchParams.keys()]) if (k.startsWith("utm_")) u.searchParams.delete(k);
    return u.toString();
  } catch {
    return url;
  }
}

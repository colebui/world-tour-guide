// Photo retrieval from Wikimedia Commons. We search Commons (File namespace) for each
// of the LLM's photo_queries and collect real, licensed images with attribution.

import * as logger from "firebase-functions/logger";
import { activeSpan, markError } from "./tracing";
import { WikimediaError, wikimediaJson } from "./wikimedia";

export interface Photo {
  url: string;
  source: string;
  attribution: string;
  license: string;
}

function stripHtml(html?: string): string {
  if (!html) return "";
  return html.replace(/<[^>]*>/g, "").replace(/\s+/g, " ").trim();
}

/**
 * True for a JPEG or PNG link. Commons appends tracking parameters to image URLs
 * (`...jpg?utm_source=commons.wikimedia.org&utm_campaign=imageinfo...`), so the extension is
 * checked on the path, not on the end of the whole URL.
 */
export function isPhotoFile(url: string): boolean {
  try {
    return /\.(jpe?g|png)$/i.test(new URL(url).pathname);
  } catch {
    return false;
  }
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

async function searchCommons(query: string): Promise<Photo[]> {
  const url =
    `https://commons.wikimedia.org/w/api.php?action=query&generator=search` +
    `&gsrsearch=${encodeURIComponent(query)}&gsrnamespace=6&gsrlimit=3` +
    `&prop=imageinfo&iiprop=url|extmetadata&iiurlwidth=1024&format=json&origin=*`;
  const json = await wikimediaJson(url, "photos");
  const pages = json?.query?.pages ?? {};
  const photos: Photo[] = [];

  for (const key of Object.keys(pages)) {
    const ii = pages[key]?.imageinfo?.[0];
    if (!ii?.url) continue;
    if (!isPhotoFile(ii.url)) continue; // skip svg/gif/maps
    const meta = ii.extmetadata ?? {};
    photos.push({
      url: withoutTracking(ii.thumburl || ii.url),
      source: "Wikimedia Commons",
      attribution: stripHtml(meta.Artist?.value) || "Unknown",
      license: stripHtml(meta.LicenseShortName?.value) || "See source",
    });
  }
  return photos;
}

export interface PhotoResult {
  photos: Photo[];
  /** True when Commons refused or failed every query we sent, so "no photos" is not a real answer. */
  failed: boolean;
}

/**
 * Fetch up to `limit` distinct photos across all queries. Stops early if Commons is blocking us
 * (403/429 after the retry), since the remaining queries would be refused too.
 */
export async function fetchPhotos(queries: string[], limit = 4): Promise<PhotoResult> {
  const out: Photo[] = [];
  const seen = new Set<string>();
  let attempted = 0;
  let errors = 0;
  let lastError: unknown;

  for (const q of queries) {
    if (out.length >= limit) break;
    attempted++;
    try {
      const found = await searchCommons(q);
      for (const p of found) {
        if (out.length >= limit) break;
        if (seen.has(p.url)) continue;
        seen.add(p.url);
        out.push(p);
      }
    } catch (e) {
      errors++;
      lastError = e;
      logger.warn(`commons search failed for "${q}"`, e as Error);
      if (e instanceof WikimediaError && (e.status === 403 || e.status === 429)) break;
    }
  }
  const failed = attempted > 0 && errors === attempted;
  // Best-effort step: the guide still ships without photos, but the trace shows why.
  if (out.length === 0 && lastError) markError(activeSpan(), lastError);
  return { photos: out, failed };
}

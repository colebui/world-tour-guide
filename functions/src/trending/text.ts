// Text that came from the web, by way of a model, is cleaned before it is stored or shown.

/** One plain line: no markup, links or control characters, cut at a word near `max`. */
export function plain(value: unknown, max: number): string {
  if (typeof value !== "string") return "";
  const text = value
    .replace(/<[^>]*>/g, " ")
    .replace(/\bhttps?:\/\/\S+/gi, " ")
    .replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (text.length <= max) return text;
  const cut = text.slice(0, max - 1);
  return `${cut.slice(0, Math.max(cut.lastIndexOf(" "), max * 0.6)).trimEnd()}…`;
}

/** "HH:MM" on a 24-hour clock, or null. */
export function clockTime(value: unknown): string | null {
  const m = typeof value === "string" ? /^([01]?\d|2[0-3]):([0-5]\d)$/.exec(value.trim()) : null;
  return m ? `${m[1].padStart(2, "0")}:${m[2]}` : null;
}

/** A real calendar date as "YYYY-MM-DD", or null. */
export function isoDate(value: unknown): string | null {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return null;
  const at = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(at.getTime()) && at.toISOString().slice(0, 10) === value ? value : null;
}

/** Whole days from one YYYY-MM-DD date to another. */
export const daysBetween = (from: string, to: string) => Math.round((Date.parse(to) - Date.parse(from)) / 86_400_000);

export const hostOf = (url: string) => new URL(url).hostname.replace(/^www\./, "").toLowerCase();

const setOf = (list: string) => new Set(list.trim().split(/\s+/));

/** Where a country's sites are one level deeper, as in bbc.co.uk and smh.com.au. */
const isCountryLevel = (labels: string[]) => labels.length > 2 && labels[labels.length - 1].length === 2 && labels[labels.length - 2].length <= 3;
/** Each blog here is somebody else's. */
const BLOG_SITES = setOf("substack.com medium.com blogspot.com wordpress.com tumblr.com beehiiv.com ghost.io wixsite.com weebly.com");

/** The site a page is on, without its city or section: austin.eater.com is eater.com. */
export function siteOf(host: string): string {
  const labels = host.split(".");
  const site = labels.slice(isCountryLevel(labels) ? -3 : -2).join(".");
  return BLOG_SITES.has(site) ? host : site;
}
const nameOf = (host: string) => siteOf(host).split(".")[0];

/** Sites that show other publishers' articles. */
const COPIERS = setOf("aol yahoo msn newsbreak smartnews flipboard headtopics");
/** An article there is most likely somebody else's, so it is no second opinion. */
export const isCopier = (host: string) => COPIERS.has(nameOf(host));

/** Where people look up, book, order, sell or post. These sites have a page about every place, hot or not. */
const NOT_THE_PRESS = setOf(`
  google apple mapquest foursquare yelp tripadvisor restaurantji restaurantguru sluurpy wanderlog roadtrippers wikipedia wikidata
  opentable exploretock sevenrooms toasttab doordash ubereats grubhub postmates seamless deliveroo clover square eventbrite ticketmaster
  facebook instagram threads tiktok twitter x reddit youtube pinterest linkedin nextdoor linktr
  booking expedia airbnb indeed ziprecruiter loopnet zillow prnewswire businesswire globenewswire einpresswire prweb`);

/** Is this the place's own site? "The Blue Door" and thebluedoornyc.com match. */
export function isOwnSite(name: string, host: string): boolean {
  const own = name.toLowerCase().normalize("NFKD").replace(/[^a-z0-9 ]/g, "").split(" ").filter((w) => w.length > 2 && w !== "the");
  const site = host.replace(/[^a-z0-9]/g, "");
  return own.length > 0 && own.every((w) => site.includes(w));
}

/** Can what is written there show that a place is getting attention? */
export const isPress = (place: string, host: string) => !NOT_THE_PRESS.has(nameOf(host)) && !isOwnSite(place, host);

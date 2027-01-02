// Text that came from the web, by way of a model, is cleaned before it is stored or shown.

/** How web pages write some characters. Claude now and then copies that, as in "The Frog &amp; Princess". */
const NAMED: Record<string, string> = {
  amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", lsquo: "‘", rsquo: "’", ldquo: "“", rdquo: "”", nbsp: " ", ndash: "–", mdash: "—", hellip: "…",
};
/** "&eacute;" is an "e" with one of these. */
const ACCENTS: Record<string, string> = { acute: "\u0301", grave: "\u0300", circ: "\u0302", uml: "\u0308", tilde: "\u0303", cedil: "\u0327" };

const unescaped = (text: string) =>
  text.replace(/&(?:#(\d{1,7})|#x([\da-f]{1,6})|([a-z])(acute|grave|circ|uml|tilde|cedil)|([a-z]{2,6}));/gi, (whole, decimal, hex, letter, accent, name) => {
    if (letter) return `${letter}${ACCENTS[accent.toLowerCase()]}`.normalize();
    if (name) return NAMED[name.toLowerCase()] ?? whole;
    const code = parseInt(decimal ?? hex, decimal ? 10 : 16);
    if (code >= 128 && code < 160) return new TextDecoder("windows-1252").decode(Uint8Array.of(code)); // as browsers do
    return code <= 0x10ffff ? String.fromCodePoint(code) : whole;
  });

/** Tags that turn up in names. Claude may write <UNKNOWN> for something it couldn't find. */
const TAGS = "a|b|br|cite|code|div|em|h[1-6]|hr|i|li|mark|ol|p|s|small|span|strong|sub|sup|td|tr|u|ul|wbr|unknown";
/** These, closing tags, comments, and whatever has an attribute. Anything else in < > is a name, as on Korean pages. */
const MARKUP = new RegExp(String.raw`<\s*(?:[/!][^>]*|[a-z][\w:-]*\s+[\w:-]+\s*=[^>]*|(?:${TAGS})\s*/?)>`, "gi");
/** Control characters go first, or they could hide a tag. */
const withoutMarkup = (text: string) => text.replace(/[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/gu, " ").replace(MARKUP, " ");

/** One plain line: no markup, links or control characters, cut at a word near `max`. */
export function plain(value: unknown, max: number): string {
  if (typeof value !== "string") return "";
  const text = withoutMarkup(unescaped(withoutMarkup(value))) // twice, because a tag can have codes in it, or be written with them
    // Only a number may have a "<", as in "I <3 NY". So no tag gets through, not even one that ends in the next text.
    .replace(/<([^>]*)>|<(?!\s*\d)/g, (_, name = "") => ` ${name.replace(/</g, " ")} `)
    .replace(/\bhttps?:\/\/\S+/gi, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (text.length <= max) return text;
  const cut = text.slice(0, max - 1);
  // Never through the middle of an emoji: Firestore doesn't take half of one.
  return `${cut.slice(0, Math.max(cut.lastIndexOf(" "), max * 0.6)).replace(/\p{Cs}$/u, "").trimEnd()}…`;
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

/** Two spellings of the same page compare equal. Null for anything that isn't a public web page. */
export function pageKey(url: unknown): string | null {
  if (typeof url !== "string") return null;
  try {
    const u = new URL(url);
    if (u.protocol !== "https:" && u.protocol !== "http:") return null;
    if (!u.hostname.includes(".") || u.username || u.password) return null;
    return `${u.hostname.replace(/^www\./, "")}${u.pathname.replace(/\/+$/, "")}`.toLowerCase();
  } catch {
    return null;
  }
}

const PLAIN: Record<string, string> = { ı: "i", ł: "l", ø: "o", đ: "d", ð: "d", þ: "th", ß: "ss", æ: "ae", œ: "oe", ħ: "h" };
/** Unicode doesn't take these apart into a letter and an accent: "topkapı" is "topkapi", and "strøget" is "stroget". */
export const plainLetters = (text: string) => text.replace(/[ıłøđðþßæœħ]/g, (letter) => PLAIN[letter]);

/** A name's words, without web codes, accents, apostrophes and capitals. */
export const words = (name: string) =>
  plainLetters(unescaped(name).normalize("NFKD").replace(/[\u0300-\u036f'’‘ʻʼʾʿ]/g, "").toLowerCase()).split(/[^\p{L}\p{N}]+/u).filter(Boolean);

const setOf = (list: string) => new Set(list.trim().split(/\s+/));

/** Under some countries a site's name comes one level deeper, as in bbc.co.uk and smh.com.au. */
const COUNTRY_LEVELS = setOf("co com net org gov govt edu ac or ne go gv gob gouv lg id in");
/** Each blog here is somebody else's. */
const BLOGS = setOf("substack medium blogspot wordpress tumblr beehiiv ghost wixsite weebly livejournal altervista tistory pixnet hatenablog exblog over-blog canalblog sapo");

/**
 * Who is behind a page: the name of its site, whatever the city, the section or the country. So
 * austin.eater.com is "eater", and timeout.com and timeout.pt are one magazine.
 */
export function publisherOf(host: string): string {
  const labels = host.split(".");
  const isDeeper = labels.length > 2 && labels[labels.length - 1].length === 2 && COUNTRY_LEVELS.has(labels[labels.length - 2]);
  const name = labels[Math.max(0, labels.length - (isDeeper ? 3 : 2))];
  return BLOGS.has(name) ? labels[0] : name;
}

/** Sites that show other publishers' articles. */
const COPIERS = setOf("aol yahoo msn newsbreak smartnews flipboard headtopics hyperlocalloop naver daum livedoor");
/** An article there is most likely somebody else's, so it is no second opinion. */
export const isCopier = (host: string) => COPIERS.has(publisherOf(host)) && !host.startsWith("blog.");

/** Where people look up, book, order, sell or post. These sites have a page about every place, hot or not. */
const NOT_THE_PRESS = setOf(`
  google apple mapquest foursquare yelp tripadvisor restaurantji restaurantguru sluurpy wanderlog roadtrippers wikipedia wikidata
  opentable exploretock sevenrooms toasttab thefork lafourchette quandoo zomato swiggy tabelog gnavi hotpepper openrice dianping
  doordash ubereats grubhub postmates seamless deliveroo wolt glovoapp just-eat justeat clover eventbrite ticketmaster songkick bandsintown feverup
  facebook instagram threads tiktok twitter x reddit youtube pinterest linkedin nextdoor linktr
  booking expedia hotels hoteles trip airbnb indeed ziprecruiter loopnet zillow
  prnewswire businesswire globenewswire einpresswire prweb prtimes`);
/** Where a business builds its own site: sals-counter.square.site. */
const SITE_BUILDERS = setOf("square squarespace godaddysites webflow business");

const SMALL_WORDS = "the of and at el la le de a".split(" ");
/** Words that say what a place is, so its address on the web may have them or not. */
export const KINDS_OF_PLACE = (
  "bar pub cafe coffee restaurant grill kitchen lounge club tavern house hotel hall room museum gallery park theatre theater brewery brewing " +
  "pizza bbq barbecue art arts music live jazz comedy official").split(" ");
/** Papers that a place may share its name with. El Nacional is a food hall in Barcelona, and elnacional.cat a newspaper there. */
const PAPERS = setOf("elnacional guardian independent standard metro thelocal telegraph mirror observer express");

/**
 * Is this the place's own site? The Blue Door in New York has thebluedoornyc.com, and denverpost.com isn't
 * the site of The Den. `host` may be a name on social media too, and `where` is the place's address or city.
 * Pure; tested.
 */
export function isOwnSite(name: string, host: string, where = ""): boolean {
  const publisher = publisherOf(host);
  const site = (SITE_BUILDERS.has(publisher) ? host.split(".")[0] : publisher).replace(/[^\p{L}\p{N}]/gu, "");
  const [all, city] = [words(name), words(where)];
  if (!all.length || PAPERS.has(site) || city.includes(site)) return false;
  const rest = all.filter((w, i) => i > 0 || w !== "the");
  if (rest.length > 3 && site.replace(/^the/, "") === rest.map((w) => w[0]).join("")) return true; // moma.org
  if (site.length > 7 && [all, rest].some((w) => w.join("").startsWith(site))) return true; // badlarrys.com is Bad Larry's Burger Club's
  const named = all.filter((w) => !SMALL_WORDS.includes(w));
  const telling = named.filter((w) => !KINDS_OF_PLACE.includes(w));
  // London Art Bar has only its city's name and what it is, and londonist.com is somebody else's. So there all of it counts.
  const own = telling.some((w) => !city.includes(w)) ? telling : telling.length ? named : all;
  if (!own.every((word) => site.includes(word))) return false;

  // How far into the site's name one gets. Before, between and after the place's words there may be what
  // it is and where, and at the end a few letters more, such as "atx".
  const more = [...SMALL_WORDS, ...KINDS_OF_PLACE, ...city];
  const past = (starts: number[], word: string) => starts.filter((i) => site.startsWith(word, i)).map((i) => i + word.length);
  const skip = (starts: number[]) => {
    const ends = new Set(starts);
    for (const i of ends) more.flatMap((word) => past([i], word)).forEach((end) => ends.add(end)); // which it then goes on from
    return [...ends];
  };
  const ends = own.reduce((starts, word) => skip(past(starts, word)), skip([0]));
  return ends.some((end) => site.length - end <= 4);
}

/** Where everyone has a page, and the name in its address says whose it is. */
const SOCIAL = setOf("facebook instagram threads tiktok twitter x linktr");
/** Whose page is it? Its site, or on social media its account. */
export function ownerOf(url: string): string {
  const [host, account] = [hostOf(url), new URL(url).pathname.split("/").find(Boolean)];
  return SOCIAL.has(publisherOf(host)) && account ? account.toLowerCase().replace(/\./g, "") : host;
}

/** Can what is written there show that a place is getting attention? */
export const isPress = (place: string, host: string, where = "") =>
  !NOT_THE_PRESS.has(publisherOf(host)) && !SITE_BUILDERS.has(publisherOf(host)) && !isOwnSite(place, host, where);

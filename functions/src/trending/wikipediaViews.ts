// Where the hot meter gets its numbers for sights, museums, parks and other places with an article:
// how many people read the place's Wikipedia page each day. The counts are free, public domain and
// may be kept, which Google review counts may not.
//
// One Action API query returns the best-known articles around a point with their short
// descriptions, a second returns 60 days of views for up to 50 of them. Both go to en.wikipedia.org.

import * as logger from "firebase-functions/logger";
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

type Rules = readonly (readonly [HotCategory, RegExp])[];

/** Without accents, because to \b the last letter of "Café" isn't one. */
const unaccented = (text: string) => text.normalize("NFKD").replace(/[\u0300-\u036f]/g, "");

const HOW_MANY = /^(?:one|two|pair|trio|group|set|series|row|suite|cycle|collection|complex|ensemble|network|site|ruins?|remains|remnants) of (?:the )?/i;
/** After one of these comes where it is, or what it's for. */
const WHERE = new RegExp("(?<!-)\\b(?:in|on|at|near|from|of|by|to|for|above|under|beneath|inside|within|between|across|along|around|beside|behind|opposite|outside|" +
  "surrounding|overlooking|spanning|connecting|linking|with|is|serving|operating|located|situated|built|designed|dedicated|devoted|held|known|taken|" +
  "used(?= (?:as|by|for|in|to)))\\b(?!-)", "i");
/** The part that says what a thing is: "Park in Museum Mile" is a park, and "One of the seven hills of Rome" a hill. */
const kindOf = (text: string) => unaccented(text).replace(/\bhall of fame\b/gi, "hall-of-fame")
  .replace(/^area(?= (?:in|at) .*\b(?:theme parks?|universal|disney\w*)\b)/i, "themed area").replace(HOW_MANY, "").split(WHERE)[0].trim();

/** "Mosque and former church" is two things. */
const partsOf = (kind: string) => kind.split(/[,;&(]|\band\b/i).map((part) => part.trim());

// Things with coordinates that nobody visits: events, transport, organizations, plans.
const NOT_A_PLACE = new RegExp(
  "\\b(attacks?|bombings?|shooting|stabbing|murders?|massacre|killings?|riots?|crash|collapse|disaster|hijacking|protests?|battle|siege|" +
  "robbery|heist|accident|explosion|election|(?<!(theater|theatre|opera|dance) )company(?! war memorial)|corporation|newspaper|magazine|law firm|" +
  "(fashion|design|auction|publishing|upper|lower) house|(stock|share|securities) (exchange|market)|(subway|metro|tram|bus)(?! museum)|railway line|" +
  "proposed|planned|future|upcoming|(?<!development )project|cancell?ed|unbuilt|never built|demolished|destroyed|bygone|(sex|strip|fisting) club|brothel)\\b", "i");
/** These only when nothing follows, because a road bridge is a bridge and a parish church a church. An ancient road is a sight. */
const ENDS_AS_NO_PLACE = new RegExp(
  "\\b((?<!power )station|(?<!(shopping|pedestrian) )street|avenue|road|highway|boulevard|(pre)?school|university|college|academy|" +
  "(?<!art )institute|(arts|music) conservatory|research cent(er|re)|hospital|courthouse|constituency|parish|consulate|embassy|" +
  "condominiums?|apartments?|residential|residence hall|dormitory|port|fire|event|party|festival)$", "i");
const WORTH_SEEING_ANYWAY = /\b(ancient|historic(al)?|landmark)\b/i;
/** "World Trade Center (1973–2001)", "List of museums in Manhattan" */
const NAMED_NO_PLACE = /^(list|timeline|history) of\b|\bfire$|\bcancell?ed\b|\(\d{4}[–-]\d{4}\)$/i;
/** "Building in Lisbon" or "United States historic place" leaves it to the name what's there. */
const SAYS_LITTLE = /\b(buildings?|historic(al)?|houses?|structure|landmark|monument|cultural property|heritage site)\b/gi;
const NOT_FOR_VISITORS = /\b(hospital|(high|middle|elementary) school|fire station)\b/i;

const CITY = new RegExp("\\b((mega)?city(-(parish|county|state))?|(?<!ghost )town|village|capital|metropolis|municipality|municipal unit|commune|comune|" +
  "township|census-designated place|cdp|seaside resort|microstate|special administrative region|federal region)$", "i");
/** Nice is the "Prefecture of Alpes-Maritimes, Southern France", Gettysburg a "Borough in Pennsylvania, United States", and Zermatt a "Place in Valais, Switzerland". */
const ALSO_A_TOWN = /^(prefecture of .*\bfrance\b|borough in .*\b(county|pennsylvania|new jersey|connecticut)\b|place in (?!.*\bregister\b))/i;
/** These can be any small part of a city too, so they are towns only when no other town or part of one is around. */
const PLACE_IN = /^place in\b/i;
const CENSUS_PLACE = /^(census-designated place|cdp)\b/i;
const PART_OF_CITY = new RegExp(
  "\\b(neighbou?rhood|(?<!(historic(al)?|shopping|entertainment) )(sub)?district|borough|quarter|suburb|ward|arrondissement|hamlet|settlement|community|locality|" +
  "civil parish|ortsteil|rione|barrio|colonia|khet|khwaeng|((north|south|east|west)ern|central|inner|innermost) part|" +
  "(?<!(protected|natural|recreation|recreational|wilderness|conservation|shopping|themed|ski|metropolitan|statistical|government) )area)$", "i");
/** Neighborhoods, going by their descriptions, that people visit for what they're named after: Taksim Square, Bondi Beach. */
const NAMED_AFTER_A_SIGHT: Rules = [["outdoors", /\b(beach|island)$/i], ["sightseeing", /\b(square|circle|plaza|wharf)$/i]];
/** Lines on a map, names and people, some of them long gone. */
const NOTHING_TO_SEE = new RegExp("\\b((school|house|congressional|senate|council|electoral|police) district|(metropolitan|statistical|government) area|" +
  "kingdom|empire|(?<!city-)state|province|(?<!(administrative|federal) )region|(?<!union )territory|people|tribe|deme|name|nickname|king|queen|prince|princess|pharaoh|emperor|vizier|priest|god|goddess|deity)$", "i");

const isElse = (kind: string) => NOT_A_PLACE.test(kind) || CITY.test(kind) || PART_OF_CITY.test(kind) || NOTHING_TO_SEE.test(kind);
const isNoPlace = (kind: string) => isElse(kind) || (ENDS_AS_NO_PLACE.test(kind) && !WORTH_SEEING_ANYWAY.test(kind));

const FORMER = /\b(former|formerly|defunct|decommissioned|abandoned|depopulated)\b/i;
/** "Ancient Greek city in Anatolia": Ephesus is no town any more, but well worth a visit. */
const RUINED_CITY = /\b(ancient|roman|pre-columbian|maya|inca|aztec|ruined|archa?eological|ceremonial)\b.*\b(city(-state)?|town|settlement|capital|site)( destroyed)?$/i;
/** "Ancient suburb of Byzantium", "Town in Bithynia", "Capital of the Byzantine and Ottoman Empires" */
const NOT_THERE_NOW = new RegExp("\\bancient\\b.*\\b(city|town|settlement|suburb|quarter|capital)\\b|-era\\b|\\b(bithynia|constantinople)\\b|\\bmandatory palestine$|" +
  "\\b(city(-state)?|town|quarter|capital) (of|in) (ancient\\b|the .*\\bempires?\\b)", "i");
/** Former or not, these are mostly still there to see. */
const STAYS = new RegExp("\\b((?<!movie )palace|residence|castle|fort|fortress|prison|jail|gaol|penitentiary|monastery|convent|abbey|priory|church|" +
  "cathedral|chapel|mosque|synagogue|temple|hospital complex|power station|border crossing|checkpoint)\\b", "i");
/**
 * "Fortress in Paris (1370 – 1789)", "Theatre of the Paris Opera from 1821 to 1873", "Roman Catholic Church, no longer extant".
 * A warship's years are its years at sea, and the Berlin Wall's those of the border. "Historic casino" always means that it's gone.
 */
const HAD_ITS_TIME = new RegExp(
  "^(?!.*\\b(barrier|frigate|cruiser|battleship|submarine)\\b).*([(,] ?\\d{3,4} ?([–-]|to) ?\\d{2,4}\\)*|\\bfrom \\d{3,4} (to|until) \\d{4})$|^\\d{4}[–-]\\d{4}\\b|" +
  "\\b(destroyed|demolished) in\\b|\\bno longer\\b|\\bnon-?extant\\b|\\bformerly located\\b|\\b(forerunner|predecessor) of\\b|" +
  "^historic (hotel and casino|casino|resort)\\b", "i");

// The first match wins, so the specific kinds come before the general ones. The words in the third place only
// count in a description: many a "house" or "hall" in a name is a home, an office or a dormitory.
const CATEGORY_WORDS: readonly (readonly [HotCategory, string, string?])[] = [
  ["sightseeing", "ancient"], // nobody goes to an ancient theater for the plays
  ["nightlife", "night ?clubs?|(music|dance|techno) (venue|club)|(jazz|comedy) club|cabaret|dance hall|honky[- ]tonk|casinos?"],
  ["drinks", "bars?|(gastro)?pubs?|tavern|brewery|brewpub|distillery|winery|speakeasy|beer (garden|hall)"],
  ["coffee", "caff?es?|coffee ?house|coffee shop|bakery|patisserie|tea ?(house|room)|ice cream parlou?r"],
  ["food", "restaurants?|diner|eatery|steakhouse|pizzeria|food (hall|court|truck|cart|stand)|delicatessen|bistro"],
  ["museums", "museums?|galler(y|ies)|(?<!performing )arts? (cent(er|re)|institution)|aircraft carrier|battleship|cruiser|frigate|clipper|submarine",
    "(arts?|exhibition) (space|hall)|(art|private) collection"],
  ["activities", "theat(er|re)s?|amphitheat(er|re)|(opera|dance) (house|company)|(concert|music|sports?) hall|cinema|movie palace|auditorium|cultural (cent(er|re)|complex)|" +
    "performance halls?|performing arts|venues?|zoo|aquarium|(amusement|theme|water|wildlife|baseball) park|ball ?park|stadium|arena|velodrome|hippodrome|" +
    "race ?(course|track)|speedway|golf course|(cricket|football|sports) ground|sport(s|ing) complex|planetarium|(ferris|observation) wheel|ice rink|" +
    "observation deck|bull ?ring|roller ?coaster",
    "(racing|street) circuit|rides?|studio tour|model rail(way|road)|themed (area|land)s?|(ski|winter|snow) (area|resort)|(event|indoor) hall|(event|entertainment) (complex|precinct|cent(er|re))"],
  ["outdoors", "(?<!(research|business|industrial|office|science|technology|retail|historical|archa?eological) )parks?|" +
    "gardens?|beach|lakes?|reservoir|waterfalls?|mountains?|hills?|" +
    "trails?|islands?|canyon|caves?|forest|viewpoint|(open|green) space|heath|woods?|woodland|springs?|swimming pool|promenade|boardwalk|walkway|" +
    "promontory|headlands?|volcano|cliffs?|wetlands?|greenhouse|arboretum|(nature|natural|wildlife|bird) (reserve|preserve|refuge|sanctuary)|" +
    "(protected|natural|recreation|recreational|wilderness|conservation) area",
    "geographical features?|landform|natural site|(foot)?paths?|pools?|peak|highest point|rock formations?|(sandstone|granite) rock|" +
    "monolith|stacks|geysers?|glacier|gorge|valley|crater|(cinder|tuff) cone|f[ij]ord|lagoon|reefs?|cenote|dunes?|salt (flats?|pan)|rice terraces|" +
    "waterfront|wharf|marina|harbou?r"],
  ["shopping", "market(place)?s?|bazaar|souk|shopping|stores?|book ?(store|shop)|mall|arcade|covered passage",
    "bookseller|((mixed|multi)[- ]?use|commercial) (urban )?(development|complex(es)?)|(?<!(housing|research) )development( project)?(?=,|$)"],
  ["sightseeing", "monument(al)?|memorial|statues?|sculptures?|church|cathedral|basilica|chapel|abbey|priory|monastery|convent|hermitage|mosque|temples?|" +
    "synagogues?|shrines?|sanctuary|pagoda|madrasa|khanqah|sabil|palaces?|palazzo|castle|capitol|fort|fortress|fortifications?|citadel|acropolis|walls?|" +
    "clocks?|clocktower|belfry|towers?|skyscrapers?|buildings?|bridges?|viaduct|squares?|plaza|piazza|fountains?|ruins|archaeological|historic(al)?|" +
    "landmark|mansion|manor|villa|hotel particulier|estate|residence|library|terminal|lighthouse|windmill|pier|" +
    "cemetery|burial (ground|mound)|catacombs?|necropolis|ossuary|" +
    "(city|town) hall|gates?|gateway|arch|columns?|colonnade|portico|stoa|odeon|dome|rotunda|obelisks?|tombs?|mausoleum|columbarium|mastaba|pyramids?|" +
    "observatory|attraction|artwork|mural|(?<!(naval|navy|military) )installation|" +
    "baths?|hamm?am|cistern|caravanserai|aqueduct|dam|canal|funicular|cable car|aerial tramway|stairs|stairway|staircases?|steps|structure|" +
    "pavilion|heritage site|(historical|archa?eological) park|ghost town|hall-of-fame|stupa|place of worship",
    "houses?|town ?houses?|halls?|courtyards?|cultural property|pal(a)?eontological|(religious|holy|sacred|pilgrimage) site|(religious|funerary) complex|" +
    "(?<!(diplomatic|consular|peacekeeping|trade|military|space) )mission|neon sign|elevator|lift|seat|meeting place|crossing point|checkpoint|" +
    "fresco(e?s)?|geoglyphs?|petroglyphs?|mask|bell|rooms|replica|reconstruction|salt mine|integrated resort|(?<!\\w )(home|tunnels)(?=,|$)"],
];
/** These say something only at the end of a name. */
const NAME_WORDS: typeof CATEGORY_WORDS = [["outdoors", "common|green|falls"], ["sightseeing", "circus|circle|crossing|forum|bell"]];
const IN_TEXT: Rules = CATEGORY_WORDS.map(([category, words, more]) => [category, new RegExp(`\\b(${more ? `${words}|${more}` : words})\\b`, "i")]);
const ENDS_NAME: Rules = [...CATEGORY_WORDS, ...NAME_WORDS].map(([category, words]) => [category, new RegExp(`\\b(${words})$`, "i")]);
/** "Museo Nacional de San Carlos", "Teatro Aberto", "Rohm Theatre Kyoto" */
const IN_NAME: Rules = [["museums", /^(museo|museu|musee)\b|\bmuseum\b/i], ["activities", /^teatr[eo]\b|\btheat(er|re)\b/i], ["coffee", /^caf(e|fe)\b/i],
  ["outdoors", /^(parque|parco|parc|jardin|jardim)\b/i], ["shopping", /^(mercado|mercat|mercato)\b/i],
  ["sightseeing", /^(palacio|palazzo|palais|palau|castillo|castello|iglesia|igreja|templo|wat|plaza|placa|praca|piazza)\b/i]];
const firstMatch = (text: string, rules: Rules) => rules.find(([, words]) => words.test(text))?.[0] ?? null;
/** With one of these for a description, a name such as "Alexis Park" or "Inner Temple" is just a name. */
const NAMED_LIKE_A_PLACE = /\b(hotel|motel|offices?|office complex|residential complex|mixed-use|club|association|society|body|agency|(?<!arts )organi[sz]ation)$/i;

/** "Church of the Pantanassa" is a church, and "Strengthen the Arm of Liberty Monument" a monument. */
function categoryByName(title: string): HotCategory | null {
  const name = unaccented(articleName(title));
  if (/^(siege|battle|fall|capture|death) of\b/i.test(name)) return null;
  if (/\bmuseum( (and|of|for)\b|$)/i.test(name)) return "museums";
  const found = firstMatch(kindOf(name), ENDS_NAME);
  // The end of "Photo op at St. John's Church" only says where it was.
  return found ?? (/\b(in|on|at|near)\b/i.test(name) ? null : firstMatch(name, ENDS_NAME) ?? firstMatch(name, IN_NAME));
}

/**
 * What kind of place an article is about, or null when it isn't somewhere to go. Uses the article's short
 * description, e.g. "Art museum in Manhattan, New York". When that doesn't say it, as in "Intersection and
 * area in Manhattan, New York", the name has to: "Times Square". Pure; tested.
 */
export function categoryFor(title: string, description: string): HotCategory | null {
  if (NAMED_NO_PLACE.test(title) || HAD_ITS_TIME.test(description)) return null;
  const kind = kindOf(description);
  const [first, ...more] = partsOf(kind);
  if (RUINED_CITY.test(first)) return "sightseeing";
  // The first one decides: an "island and neighborhood" is a place to go, a "neighborhood and shopping street" isn't.
  if (isElse(first)) return PART_OF_CITY.test(first) ? firstMatch(articleName(title), NAMED_AFTER_A_SIGHT) : null;
  // "Cargo ship from World War II, now a museum ship"
  const now = firstMatch(/\b(?:now|later|today|currently)\b(.*)/i.exec(unaccented(description))?.[1] ?? "", IN_TEXT);
  if (FORMER.test(first)) return now ?? (STAYS.test(kind) ? "sightseeing" : null);

  const text = [first, ...more].filter((part) => !FORMER.test(part) && !isNoPlace(part)).join(", ");
  const found = now === "museums" ? now : firstMatch(text, IN_TEXT) ?? now;
  const named = categoryByName(title);
  if (found === "sightseeing" && (named === "museums" || !firstMatch(text.replace(SAYS_LITTLE, ""), IN_TEXT)))
    return NOT_FOR_VISITORS.test(title) ? null : named ?? found;
  if (found) return found;
  if (isNoPlace(first) || NAMED_LIKE_A_PLACE.test(first) || NOT_A_PLACE.test(kind)) return null;
  // "Part of the Palace of Domitian" is as much worth seeing as the palace.
  return named ?? firstMatch(kindOf(/^(?:part|component|wing) of (?:an? )?(.*)/i.exec(description)?.[1] ?? ""), IN_TEXT);
}

/** "Los Angeles" in "Neighborhood in Los Angeles, California, US". "Neighborhood in Louisiana, United States" doesn't say which city. */
const ITS_CITY = new RegExp("\\b(?:(?:neighbou?rhood|suburb|borough|(?:sub)?district|quarter|area|part|barrio|colonia|khet) (?:in|of)|(?:ward|arrondissement|locality|rione) of) " +
  "(?!(?:the )?united (?:kingdom|states)\\b)(?:the )?(?:.* (?:borough|city|municipality|arrondissement|side) of )?(washington, d\\.c\\.|[^,(]+?)(?: in .*)?(?:$|,(?! (?:united states|u\\.?s\\.?|usa|australia|canada)$))", "i");
/** "Western Cape" in "Coastal town in the Western Cape, South Africa" */
const ITS_REGION = /\bin (?:the )?([^,(]+)/i;

/** The name that comes up most often, if it does more than once: "District of Portugal" alone doesn't make Portugal a city. */
function mostOften(names: readonly string[]): string | null {
  const times = (name: string) => names.filter((n) => n === name).length;
  const [first] = [...names].sort((a, b) => times(b) - times(a));
  return times(first) > 1 ? first : null;
}

const MAX_AREAS = 8;

/** Sorts the pages around a point into places to go and the areas they are in. Pure; tested. */
export function parseSurroundings(pages: readonly any[]): Surroundings {
  const out: Surroundings = { places: [], areas: [], city: null };
  let town: { title: string; description: string } | undefined;
  /** The cities that the parts of town say they are in. */
  const cities: string[] = [];
  // `index` is the page's place in the search result; the API returns pages in page id order.
  for (const p of [...pages].sort((a, b) => (a?.index ?? Infinity) - (b?.index ?? Infinity))) {
    const at = p?.coordinates?.[0];
    if (typeof p?.pageid !== "number" || typeof p.title !== "string" || typeof at?.lat !== "number" || typeof at?.lon !== "number") continue;
    const description = typeof p.description === "string" ? p.description : "";
    const category = categoryFor(p.title, description);
    if (category) out.places.push({ pageId: p.pageid, title: p.title, lat: at.lat, lng: at.lon, category });
    if (HAD_ITS_TIME.test(description) || NOT_THERE_NOW.test(description)) continue;
    // Or two suburbs of New Orleans would take the places of the Garden District and the Lower Ninth Ward.
    if (out.areas.length && CENSUS_PLACE.test(description)) continue;
    // "Subprefecture and commune" is a town, and an "island and town" as well. "Plaza de la Constitución, Mexico City" isn't.
    const parts = partsOf(kindOf(description)).filter((part, i) =>
      !FORMER.test(part) && !NOTHING_TO_SEE.test(part) && !RUINED_CITY.test(part) && (!i || /(^| )[a-z-]+$/.test(part)));
    if (parts.some((part) => CITY.test(part)) || (!category && ALSO_A_TOWN.test(description))) {
      if (!out.areas.length) out.city = p.title;
      else if (!PLACE_IN.test(description)) town ??= { title: p.title, description };
    } else if (!parts.length || !PART_OF_CITY.test(parts[0])) continue;
    if (out.areas.length === MAX_AREAS) continue;
    out.areas.push(`${p.title} (${description})`);
    // A "Borough in Bergen County, New Jersey" is a town itself.
    const itsCity = ALSO_A_TOWN.test(description) ? null : ITS_CITY.exec(description)?.[1];
    if (itsCity) cities.push(itsCity);
  }
  // A few kilometers from its middle a big city's own article is out of reach. But Hollywood comes before
  // Beverly Hills there, and says that it's in Los Angeles. What the town says it's in is a region, such as the
  // Western Cape, unless something there is a part "of" it.
  const region = ITS_REGION.exec(town?.description ?? "")?.[1];
  const isCity = (name: string) => name !== region || out.areas.some((area) => area.includes(` of ${name}`));
  out.city ??= mostOften(cities.filter(isCity)) ?? town?.title ?? null;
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

/** Runs a query to its end, or until `onPart` says it has enough. Large answers come in parts. */
async function allParts(params: Record<string, string>, onPart: (json: any) => "enough" | void): Promise<void> {
  let more: Record<string, string> = {};
  for (let i = 0; i < MAX_PARTS; i++) {
    const json = await patientJson({ ...params, ...more });
    if (onPart(json) === "enough" || !json?.continue) return;
    more = json.continue;
  }
}

/**
 * The articles within `radiusM` of a point. The ones most other articles link to come first, so it stops once
 * there are `maxPlaces` and all areas, and does without the rest when a later request fails: a big city has
 * thousands more, in up to 20 requests.
 */
export async function fetchSurroundings(center: LatLng, radiusM: number, maxPlaces: number): Promise<Surroundings> {
  const pages = new Map<number, any>();
  let found: Surroundings | undefined;
  await allParts({
    generator: "search", gsrsearch: `nearcoord:${Math.round(radiusM / 1000)}km,${center.lat},${center.lng}`,
    gsrsort: "incoming_links_desc", gsrlimit: "500", prop: "coordinates|description", colimit: "max",
  }, (json) => {
    for (const p of (json?.query?.pages ?? []) as any[]) pages.set(p.pageid, { ...pages.get(p.pageid), ...p });
    // Before a batch is complete, some of its pages have no coordinates or description yet.
    if (json?.batchcomplete) found = parseSurroundings([...pages.values()]);
    if (found && found.places.length >= maxPlaces && found.areas.length >= MAX_AREAS) return "enough";
  }).catch((err) => {
    if (!found) throw err;
    logger.warn("only the best-known articles were read", { articles: pages.size, error: String(err) });
  });
  found ??= parseSurroundings([...pages.values()]);
  return { ...found, places: found.places.slice(0, maxPlaces) };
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

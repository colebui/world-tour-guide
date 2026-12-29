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

const HOW_MANY = /^(?:one|two|pair|trio|group|set|series|row|suite|cycle|collection|complex|ensemble|network|site|flight|ruins?|remains|remnants) of (?:the )?/i;
/** After one of these comes where it is, or what it's for. */
const WHERE = new RegExp("(?<!-)\\b(?:in|on|at|near|from|of|by|to|for|above|under|beneath|inside|within|between|across|along|around|beside|behind|opposite|outside|off|" +
  "surrounding|overlooking|protecting|guarding|against|spanning|connecting|linking|with|is|serving|operating|located|situated|built|designed|dedicated|devoted|based(?= (?:in|on|at|near)\\b)|held|known|taken|" +
  "used(?= (?:as|by|for|in|to))|\\d+ (?:km|miles?)|(?:north|south|east|west)\\w*(?= of))\\b(?!-)", "i");
/** The part that says what a thing is: "Park in Museum Mile" is a park, and "One of the seven hills of Rome" a hill. */
const kindOf = (text: string) => unaccented(text).replace(/\bhall of fame\b/gi, "hall-of-fame")
  .replace(/^area(?= (?:in|at) .*\b(?:theme parks?|universal|disney\w*)\b)/i, "themed area")
  .replace(/\b(?:business|commercial|industrial|residential|financial) and (?=\w+ (?:area|district|quarter|zone)\b)/i, "")
  .replace(/^body of water\b/i, "lake").replace(/\binns? of court\b/i, "historic hall")
  .replace(/^area of (?=(?:ancient |open |common |natural |wild )*(?:woods?|(?:wood|moor|park|grass|heath|marsh)land|open space)\b)/i, "").replace(HOW_MANY, "").split(WHERE)[0].trim();

/** "Seat of the French Senate" says something, and "Seat" doesn't. */
const NO_LABEL = /^(seat|part|section|portion|site|place|home|location|institution|former|one|structure)$/i;

/** "Art museum" from "Art museum in Manhattan, New York". Null when that says too little, or too much for a line. Pure; tested. */
export function labelFrom(description: string): string | null {
  const label = description.replace(/^united states (?=historic|national)/i, "").split(WHERE)[0].replace(/[\s,;(]+$/, "");
  if (label.length < 3 || label.length > 40 || NO_LABEL.test(label) || HOW_MANY.test(description)) return null;
  return label[0].toUpperCase() + label.slice(1);
}

/** "Mosque and former church" is two things. */
const partsOf = (kind: string) => kind.split(/[,;&(]|\band\b/i).map((part) => part.trim());

// Things with coordinates that nobody visits: events, transport, organizations, plans.
const NOT_A_PLACE = new RegExp(
  "\\b(attacks?|bombings?|shooting(?! (gallery|range))|stabbing|murders?|massacre|killings?|riots?|crash|collapse|disaster|hijacking|protests?|battle|siege|" +
  "robbery|heist|theft|accident|explosion|election|(?<!(theater|theatre|opera|dance) )company(?! war memorial)|corporation|newspaper|magazine|law firm|" +
  "(fashion|design|auction|publishing|upper|lower) house|(stock|share|securities) (exchange|market)|(subway|metro|tram|bus)(?! museum)|railway line|" +
  "proposed|planned|future|upcoming|awaiting construction|(?<!development )project|housing (estate|development|complex|scheme)|think tank|cancell?ed|unbuilt|never built|demolished|destroyed|bygone|(sex|strip|fisting) club|brothel)\\b", "i");
/** These only when nothing follows, because a road bridge is a bridge and a parish church a church. An ancient road is a sight. */
const ENDS_AS_NO_PLACE = new RegExp(
  "\\b((?<!power )station|(?<!(shopping|pedestrian|pedestriani[sz]ed) )street|avenue|road|highway|boulevard|(?<!riding )(pre)?school|university|college|academy|" +
  "(?<!art )institute|(arts|music) conservatory|research cent(er|re)|hospital|courthouse|constituency|parish|consulate|embassy|interchange|race|court case|" +
  "condominiums?|apartments?|residential|residence hall|dormitory|port|fire|event|party|festival|seminary|denomination|(arch)?diocese|society|association|agency|authority|" +
  "(historic(al)?|administrative|cadastral|electoral) division|(?<!(arts?|cultural|theat(er|re)|museums?|dance|opera|library) )organi[sz]ation)$", "i");
const WORTH_SEEING_ANYWAY = /\b(ancient|historic(al)?|landmark)\b(?!.*\b(constituency|division|society|association|agency|organi[sz]ation)$)/i;
/** "World Trade Center (1973–2001)", "List of museums in Manhattan", "Baldwin Hills Dam disaster" */
const NAMED_NO_PLACE = /^(list|timeline|history|meeting) o[fn]\b|\b(fire|disaster|collapse|theft|massacre|bombing|controversy|scandal)$|\bcancell?ed\b|\(\d{4}[–-]\d{4}\)$/i;
/** "Building in Lisbon" or "United States historic place" leaves it to the name what's there. */
const SAYS_LITTLE = /\b(buildings?|historic(al)?|houses?|structure|landmark|monument|cultural property|heritage site)\b/gi;
/** "Ravine in Kyiv, Ukraine, and massacre site" should never be called hot. A memorial or a museum about it may be. */
const PLACE_OF_HORROR = /^(?!.*\b(memorial|museum|monument|cemetery)).*\b(massacre|genocide|mass (grave|murder|shooting)|killing field|(concentration|extermination|death) camp)/i;
const NOT_FOR_VISITORS = /\b(hospital|(high|middle|elementary) school|fire station)\b/i;

const CITY = new RegExp("\\b((mega)?city(-(parish|county|state))?|(?<!ghost )town|(?<!(folk|model|traditional|recreated|reconstructed|open[- ]air) )village|capital|metropolis|municipality|municipal unit|commune|comune|" +
  "township|census-designated place|cdp|(seaside|coastal) resort|microstate|special administrative region|federal region)$", "i");
/** Nice is the "Prefecture of Alpes-Maritimes, Southern France", Gettysburg a "Borough in Pennsylvania, United States", and Zermatt a "Place in Valais, Switzerland". */
const ALSO_A_TOWN = /^(prefecture of .*\bfrance\b|borough in .*\b(county|pennsylvania|new jersey|connecticut)\b|place in (?!.*\bregister\b))/i;
/** These can be any small part of a city too, so they are towns only when no other town or part of one is around. */
const PLACE_IN = /^place in\b/i;
const CENSUS_PLACE = /^(census-designated place|cdp)\b/i;
const PART_OF_CITY = new RegExp(
  "\\b(neighbou?rhoods?|(?<!(historic(al)?|shopping|entertainment) )(sub)?district|boroughs?|(?<!(museums?|living) )quarters?|suburbs?|ward|arrondissement|hamlet|settlement|(?<!(jewish|religious|monastic|retirement|housing) )community|locality|" +
  "civil parish|ortsteil|rione|barrio|colonia|khet|khwaeng|tambon|sestier[ei]|subzone|subdivisions?|((north|south|east|west)ern|central|inner|innermost) part|(china|japan|korea)town|ethnic enclave|" +
  "(?<!(protected|natural|recreation|recreational|wilderness|conservation|conservancy|open|cultural|viticultural|waterfront|coastal|parkland|shopping|themed|ski|metropolitan|statistical|government) )area)$", "i");
/** Parts of a city as well as somewhere to go. */
const PART_TO_SEE = /^(waterfront|cultural|museums?) (area|quarter)$/i;
/** Neighborhoods, going by their descriptions, that people visit for what they're named after: Taksim Square, Bondi Beach. */
const NAMED_AFTER_A_SIGHT: Rules = [["outdoors", /\b(beach|island|waterfront)$/i], ["sightseeing", /\b(square|circle|plaza|wharf|quay)$/i], ["shopping", /(?<!\bof |-)\b(market|bazaar|souk)$/i]];
/** Monument Valley is just a "Region of the Colorado Plateau". */
const REGION_TO_SEE = /^(geographic )?region: (.*\b(valley|canyon|coast|desert)|bay of .*)$/i;
/** Lines on a map, names and people, some of them long gone. */
const NOTHING_TO_SEE = new RegExp("\\b((school|college|house|congressional|senate|legislative|council|electoral|police|government|utility) district|(metropolitan|statistical|government) area|" +
  "island country|kingdom|empire|(?<!city-)state|province|(?<!(administrative|federal|coastal|wine) )(eco)?region|(?<!union )territory|people|tribe|deme|name|nickname|king|queen|prince|princess|pharaoh|emperor|vizier|priest|god|goddess|deity)$", "i");

const isElse = (kind: string) => NOT_A_PLACE.test(kind) || CITY.test(kind) || PART_OF_CITY.test(kind) || NOTHING_TO_SEE.test(kind);
const isNoPlace = (kind: string) => isElse(kind) || (ENDS_AS_NO_PLACE.test(kind) && !WORTH_SEEING_ANYWAY.test(kind));

const FORMER = /\b(former|formerly|defunct|dissolved|decommissioned|abandoned|depopulated)\b/i;
/** "Ancient Greek city in Anatolia": Ephesus is no town any more, but well worth a visit. */
const RUINED_CITY = /\b(ancient|roman|pre-columbian|maya|inca|aztec|ruined|archa?eological|ceremonial)\b.*\b(city(-state)?|town|settlement|capital|site)( destroyed)?$/i;
/** "Ancient suburb of Byzantium", "Town in Bithynia", "Capital of the Byzantine and Ottoman Empires" */
const NOT_THERE_NOW = new RegExp("\\bancient\\b.*\\b(city|town|settlement|suburb|quarter|capital)\\b|-era\\b|\\b(bithynia|constantinople)\\b|\\bmandatory palestine$|" +
  "\\b(city(-state)?|town|quarter|capital) (of|in) (ancient\\b|the .*\\bempires?\\b)", "i");
/** Former or not, these are mostly still there to see. */
const STAYS = new RegExp("\\b((?<!movie )palace|residence|castle|fort|fortress|prison|jail|gaol|penitentiary|monastery|convent|abbey|priory|church|" +
  "cathedral|chapel|mosque|synagogue|temple|hospital complex|power station|ocean liner|border crossing|checkpoint)\\b", "i");
/**
 * "Fortress in Paris (1370 – 1789)", "Theatre of the Paris Opera from 1821 to 1873", "Roman Catholic Church, no longer extant".
 * A warship's years are its years at sea, and the Berlin Wall's those of the border. "Historic casino" always means that it's gone.
 */
const HAD_ITS_TIME = new RegExp(
  "^(?!.*\\b(barrier|aircraft carrier|frigate|destroyer|corvette|cruiser|battleship|submarine|warship)\\b|.*(?<!king|queen|monarch|emperor|hitler)'s (residence|home)\\b).*([(,] ?\\d{3,4} ?([–-]|to) ?\\d{2,4}\\)*|\\bfrom \\d{3,4} (to|until) \\d{4})$|^\\d{4}[–-]\\d{4}\\b|" +
  "\\b(destroyed|demolished) in\\b|\\bno longer\\b|\\bnon-?extant\\b|\\bformerly located\\b|\\b(forerunner|predecessor) of\\b|" +
  "^historic (hotel and casino|casino|resort)\\b", "i");

// The first match wins, so the specific kinds come before the general ones. The words in the third place only
// count in a description: many a "house" or "hall" in a name is a home, an office or a dormitory.
const CATEGORY_WORDS: readonly (readonly [HotCategory, string, string?])[] = [
  ["sightseeing", "ancient(?! wood(s|land)?\\b)"], // nobody goes to an ancient theater for the plays
  ["nightlife", "night ?clubs?|(music|dance|techno) (venue|club)|(jazz|comedy) club|cabaret|dance hall|honky[- ]tonk|casinos?"],
  ["drinks", "bars?|(gastro)?pubs?|public house|tavern|saloon|(micro)?brewery|brewpub|distillery|winery|speakeasy|beer (garden|hall)", "inn(?=,|$)|wine (region|estate|cellar|producer)|viticultural area"],
  ["coffee", "caff?es?|coffee ?house|coffee shop|bakery|patisserie|tea ?(house|room)|ochaya|ice cream parlou?r", "confectioner(y|s)?"],
  ["food", "restaurants?|diner|eatery|steakhouse|pizzeria|food (hall|court|truck|cart|stand)|delicatessen|bistro", "food stall|hot dog stand|chip shop"],
  ["museums", "museums?|galler(y|ies)|(?<!performing )arts? (cent(er|re)|institution)|" +
    "aircraft carrier|battleship|cruiser|frigate|destroyer|corvette|clipper|submarine|warship|ocean liner(?! terminal)|schooner|barque|brigantine|steamboat|riverboat|tug ?boat|" +
    "light ?(ship|vessel)|(first-rate|whaling|rigged|sailing|steam|tall|viking|exploration|training) ?(ship|vessel)",
    "gunboat|coast guard cutter|yacht(?=,|$)|^archives?(?=,|$)|(arts?|exhibition) (space|hall)|(?<!(health|nuclear|social|life|agricultural|military|defen[cs]e) )(science|heritage) cent(er|re)|(art|private) collection"],
  ["activities", "theat(er|re)s?|amphitheat(er|re)|playhouse|(opera|dance) (house|company)|(concert|music|sports?) hall|cinema|movie palace|auditorium|cultural (cent(er|re)|complex|hub|area)|" +
    "performance halls?|performing arts( cent(er|re))?|venues?|zoo|aquarium|(amusement|theme|wildlife|baseball) park|water ?park|ball ?park|stadium|arena|velodrome|hippodrome|" +
    "rac(e|ing) ?(course|track)|speedway|golf course|(cricket|football|sports) ground|sport(s|ing) complex|planetarium|(ferris|observation) wheel|(ice|skating) rink|skate ?park|aquatics? cent(er|re)|bowling alley|carousel|" +
    "observation deck|bull ?ring|roller ?coaster",
    "(racing|street) circuit|rides?|riding school|studio tour|(model|miniature|narrow[ -]gauge|heritage|preserved|scenic|tourist|steam|rack|cog(wheel)?)( light)? rail(way|road)(?! ((under|over)?bridge|viaduct))|themed (area|land)s?|(ski|winter|snow) (area|resort)|(event|indoor) hall|(event|entertainment|arts?) (complex|precinct|cent(er|re))|(?<!roman )circus|(football|cricket|sports) oval|(?<!forces )(swimming|leisure|recreation|tennis|sports) cent(er|re)|(baseball|sports) (fields?|stadium)|tennis (complex|courts?)|(sports|tennis|equestrian) facility|motorsports? track|parade ground|floating stage|^stage(?=,|$)|(cirque du soleil|cirque de soleil|stage) (show|production)|ski (course|jump|slope)|bobsleigh (track|run)|(?<!, )spa(?=,|$)"],
  ["outdoors", "(?<!(research|business|industrial|office|science|technology|innovation|aerospace|retail|historical|archa?eological) )parks?|" +
    "gardens?|beach(?! (hotel|resort|club))|lakes?|reservoir|waterfalls?|mountains?|hills?|" +
    "trails?|islands?|canyon|caves?|forest|meadows?|viewpoint|look-?out(?! tower)|(open|green) space|(play|camp)ground|ponds?|tarn|heath|woods?|(wood|moor|park|grass|heath|marsh)land|springs?|swimming pool|promenade|boardwalk|walkway|" +
    "promontory|headlands?|volcano|cliffs?|wetlands?|greenhouse|arboretum|(nature|natural|wildlife|bird|marine|biosphere|game|scenic) (reserve|preserve|refuge|sanctuary)|" +
    "(protected|natural|recreation|recreational|wilderness|conservation|conservancy) area",
    "(geographical|natural) features?|^summit(?=,|$)|landform|natural site|(foot)?paths?|pathway|seafront|pools?|peak|highest point|rock formations?|(sandstone|granite) rock|" +
    "geological (feature|formation)|monolith|monadnock|butte|mesa|plateau|massif|badlands|hoodoo|escarpment|bluff|ridge|ravine|sea stack|stacks|sinkhole|cavern|grotto|" +
    "geysers?|rapids|glacier|gorge|valley|desert|oasis|crater|(cinder|tuff) cone|f[ij]ord|lagoon|embayment|(bays?|baylet|gulf|coves?|inlets?|boulders?)(?=,|$)|^((north|south|east|west)ern )?arm(?=,|$)|arete|reefs?|cenote|dunes?|" +
    "(salt|clay) (flats?|pan)|rice terraces|coastline|coast(?! guard)|coastal (area|region)|cape(?=,|$)|(north|south|east|west)\\w*most (tip|point)|" +
    "islet|atoll|archipelago|sand ?(bank|bar)|river delta|swamp|marsh|bog|(?<!(christmas|holiday) )tree|oak|sequoia|redwood|waterfront|wharf|marina|harbou?r|(mountain|alpine) hut|fell(?=,|$)|(walking|hiking|hillwalking) route|surf(ing)? (spot|break|location)"],
  ["shopping", "market(place)?s?|bazaar|souk|shopping|stores?|book ?(store|shop)|mall|arcade|covered passage",
    "book ?(seller|retailer)|((mixed|multi)[- ]?use|commercial) (urban )?(development|complex(es)?)|(?<!(housing|research) )development( project)?(?=,|$)|(?<!blacksmith )shop(?=,|$)|retail cent(er|re)"],
  ["sightseeing", "monument(al)?|memorial|statues?|sculptures?|totem pole|pillar|pillory|church|cathedral|basilica|chapel|abbey|priory|friary|nunnery|oratory|monastery|convent|hermitage|mosque|temples?|mandir|gurdwara|edifice|" +
    "synagogues?|shrines?|sanctuary|pagoda|madrasa|khanqah|sabil|palaces?|palazzo|castle|haveli|alcazars?|capitol|fort|fortress|fortifications?|bastion|citadel|acropolis|walls?|" +
    "clocks?|clocktower|watchtower|belfry|towers?|skyscrapers?|buildings?|(foot|draw)?bridges?|viaduct|squares?|plaza|piazza|fountains?|ruins|archaeological|historic(al)?( site)?|" +
    "landmark|mansion|manor|villa|plantation|hunting lodge|hotel particulier|(?<!real )estate|residence|library|terminal|lighthouse|(wind|water|grist) ?mills?|piers?|" +
    "cemetery|(grave|church|kirk)yard|burial (ground|site|chamber|vault)|mound|catacombs?|crypt|necropolis|ossuary|" +
    "(city|town) hall|gates?|gatehouse|gateway|arch|columns?|colonnade|portico|stoa|odeon|dome|rotunda|obelisks?|tombs?|mausoleum|columbarium|mastaba|pyramids?|" +
    "observatory|attraction|artwork|mural|(art|light|sound|video|sculptural|outdoor|permanent|interactive) installation|" +
    "baths?|hamm?am|cistern|stepwell|ghats?|caravanserai|aqueduct|dam|weir|(?<!(missile|rocket|drone|artillery) )barrage|canal|(?<!(cancer|tornado) )alley|band(stand|shell)|bunker complex|funicular|cable car|aerial tramway|ropeway|stairs|stairway|staircases?|steps|structure|" +
    "pavilion|heritage(-listed)? site|architectural (work|ensemble)|(christmas|holiday) (tree|decoration|lights?)|(historical|archa?eological) park|ghost town|hall-of-fame|stupa|place of worship",
    "pueblo|(folk|model|traditional|recreated|reconstructed|open[- ]air) village|(flood|storm surge) (barrier|defen[cs]e)|(?<!drug )bust|(coast(al)?|artillery) (site|battery|defen[cs]e)|chateau|houses?|town ?houses?|halls?|courtyards?|cultural property|pal(a)?eontological|(religious|holy|sacred|pilgrimage) site|(religious|funerary) complex|" +
    "(?<!(diplomatic|consular|peacekeeping|trade|military|space) )mission|sign(?=,|$)|(?<!(oil|gas|water) )well(?=,|$)|birthplace|(childhood|stately) home|pedestrian(i[sz]ed)? (street|zone|thoroughfare)|national trust property|(crescent|terrace|century home)(?=,|$)|palacette|cottages?|farmhouse|barn|chalet|royal stables|boathouse|folly|(lime ?)?kilns?|locks?(?=,|$)|lock flight|elevator|lift|seat|meeting place|crossing point|checkpoint|" +
    "fresco(e?s)?|geoglyphs?|petroglyphs?|mask|bell|rooms|state room|^suite(?=,|$)|altar|quays?|quadrangles?|hofjes?|almshouses?|beguinage|inner courts?|maze|labyrinth|hill ?fort|standing stones?|stone circle|menhir|dolmen|barrows?(?=,|$)|megalithic site|(?<!(degree|diploma) )mills?(?=,|$)|foot tunnel|replica|reconstruction|salt mine|gasworks|laundry|mascot|meridian|resting place|integrated resort|(?<!\\w )(home|tunnels)(?=,|$)"],
];
/** These say something only at the end of a name. */
const NAME_WORDS: typeof CATEGORY_WORDS = [["outdoors", "common|green|falls|peak|crater|waterfront|hut"], ["sightseeing", "circus|circle|crossing|forum|bell|arsenal|mint|vaults|(craft|pottery|woodworking) village"]];
const inPlural = (words: string) => `(${words.replace(/\By\b/g, "(?:y|ies)")})(e?s)?`;
const IN_TEXT: Rules = CATEGORY_WORDS.map(([category, words, more]) => [category, new RegExp(`\\b${inPlural(more ? `${words}|${more}` : words)}\\b`, "i")]);
const ENDS_NAME: Rules = [...CATEGORY_WORDS, ...NAME_WORDS].map(([category, words]) => [category, new RegExp(`\\b(${words})$`, "i")]);
/** "Museo Nacional de San Carlos", "Teatro Aberto", "Rohm Theatre Kyoto" */
const IN_NAME: Rules = [["museums", /^(museo|museu|musee)\b|\bmuseum\b|(galerie|museum)$/i], ["activities", /^teatr[eo]\b|\btheat(er|re)\b/i], ["coffee", /^caf(e|fe)\b/i],
  ["outdoors", /^(parque|parco|parc|jardin|jardim)\b/i], ["shopping", /^(mercado|mercat|mercato)\b/i],
  ["sightseeing", /^(palacio|palazzo|palais|palau|castillo|castello|iglesia|igreja|templo|wat|plaza|placa|praca|piazza|notre[- ]dame)\b|\bstoa\b|(kirche|kerk|kapelle|kloo?ster)$/i]];
/** Only without a description, or Fort Lauderdale's airport would be a fort. */
const NAME_ALONE = /^(campo san(t[aio]?)?|ponte?|puente|fort|santa maria|scuola grande)\b|-(ji|do|dera|jingu|taisha)$/i;
const firstMatch = (text: string, rules: Rules) => rules.find(([, words]) => words.test(text))?.[0] ?? null;
/** With one of these for a description, a name such as "Alexis Park" or "Inner Temple" is just a name. */
const NAMED_LIKE_A_PLACE = /\b(hotel|motel|offices?|office complex|residential complex|mixed-use|club|association|society|body|agency|corridor|campus|(?<!arts )organi[sz]ation)$|\b(army|military|naval|navy|air force|ammunition|munitions|weapons)\b/i;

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
  if (NAMED_NO_PLACE.test(title) || HAD_ITS_TIME.test(description) || PLACE_OF_HORROR.test(description)) return null;
  const kind = kindOf(description);
  const [first, ...more] = partsOf(kind);
  if (RUINED_CITY.test(first)) return "sightseeing";
  // The first one decides: an "island and neighborhood" is a place to go, a "neighborhood and shopping street" isn't.
  if (isElse(first)) return PART_OF_CITY.test(first) ? firstMatch(articleName(title), NAMED_AFTER_A_SIGHT) : REGION_TO_SEE.test(`${first}: ${articleName(title)}`) ? "outdoors" : null;
  // "Cargo ship from World War II, now a museum ship"
  const now = firstMatch(/\b(?:now|later|today|currently|and an?(?= tourist attraction))\b(.*)/i.exec(unaccented(description))?.[1] ?? "", IN_TEXT);
  if (FORMER.test(first)) return now ?? (STAYS.test(kind) ? "sightseeing" : null);

  const text = [first, ...more].filter((part) => !FORMER.test(part) && !isNoPlace(part)).join(", ");
  const found = now === "museums" ? now : firstMatch(text, IN_TEXT) ?? now;
  const named = categoryByName(title) ?? (!description && NAME_ALONE.test(unaccented(articleName(title))) ? "sightseeing" : null);
  if (found === "sightseeing" && (named === "museums" || !firstMatch(text.replace(SAYS_LITTLE, ""), IN_TEXT)))
    return NOT_FOR_VISITORS.test(title) ? null : named ?? found;
  if (found) return found;
  if (isNoPlace(first) || NAMED_LIKE_A_PLACE.test(first) || NOT_A_PLACE.test(kind)) return null;
  // "Part of the Palace of Domitian" is as much worth seeing as the palace.
  return named ?? firstMatch(kindOf(/^(?:\w+ )?(?:part|component|wing|section|portion(?= of coast)) of (?:an? )?(.*)/i.exec(description)?.[1] ?? ""), IN_TEXT);
}

/** "Los Angeles" in "Neighborhood in Los Angeles, California, US". "Neighborhood in Louisiana, United States" doesn't say which city. */
const ITS_CITY = new RegExp("\\b(?:(?:neighbou?rhood|suburb|borough|(?:sub)?district|subdivision|quarter|area|part|barrio|colonia|khet) (?:in|of)|(?:ward|arrondissement|locality|rione) of|" +
  "(?<!unincorporated |and )community in(?= [^,]+,(?! wales))) (?!(?:the )?united (?:kingdom|states)\\b)(?:the )?(?:(?:.* )?(?:borough|city|town|capital|municipality|emirate|arrondissement|area|zone|part|side) of )?" +
  "(washington, d\\.c\\.|[^,(]+?)(?: in .*)?(?:$|,(?! (?:united states|u\\.?s\\.?|usa|australia|canada)$))", "i");
/** London calls its own parts towns: "Town in south-east London". Not Watford, "north of London", nor East London in South Africa. */
const IN_LONDON = new RegExp("^london borough\\b|^[^,]*?(?<!north|south|east|west|miles|outskirts) (?:in|of) (?:the )?" +
  "(?:(?!new |(?<!the )(?:north|south|east|west)\\w* of )[\\w-]+ )*london(?: borough of [^,(]+)?" +
  "(?:$|,(?!.* (?:ontario|ohio|kentucky|eastern cape|south africa)\\b))|, london$|, (?:(?:north|south|east|west|central|inner|outer|greater)[\\w-]* )*london, (?:england|united kingdom|uk)$", "i");
/** So do these, or they name their ward first: "HDB town in Central Region, Singapore", "Neighborhood in Shibuya, Tokyo, Japan". */
const IN_BIG_CITY = new RegExp("(?<!north|south|east|west|miles|km|outskirts) (?:in|of) (?:.*, )?(singapore|hong kong|istanbul|tokyo|mumbai|delhi|bangkok|beijing|shanghai|seoul|" +
  "jakarta|new york city|mexico city|berlin|vienna|brussels)(?: city| island| suburban|-capital region)?(?:, [\\w ]+){0,2}$", "i");

/** The city that a part of it says it is in. One of the big ones is meant even when only one place says so. Pure. */
function cityIn(description: string): { name: string; isBig?: boolean } | null {
  const big = IN_LONDON.test(description) ? "London" : IN_BIG_CITY.exec(unaccented(description))?.[1];
  if (big) return { name: big, isBig: true };
  // A "Borough in Bergen County, New Jersey" is a town itself.
  const name = ALSO_A_TOWN.test(description) ? undefined : ITS_CITY.exec(description)?.[1];
  if (!name || /^(county|shire of) |^broward$|(\b(province|county|region|governorate|prefecture|regency|municipality)|shire)$|^\w?\d/i.test(name)) return null;
  // "southwestern Jerusalem" and "Prague 3", but not "West Hollywood"
  const the = description.includes(` The ${name}`) ? "The " : "";
  return { name: the + name.replace(/^(?:(?:north|south|east|west|central|inner|downtown|city)(?:ern)?[ -]?)+(?=\p{Lu})| \d+$/gu, "") };
}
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
  /** The best-known town around, unless it is part of a city, such as Sloten, a "village and neighborhood of Amsterdam". */
  let town: { name: string; description: string; isFirst: boolean } | undefined;
  let bigCity: string | undefined, townInCity: string | undefined;
  /** The cities that the parts of town say they are in. */
  const cities: { name: string; description: string }[] = [];
  // `index` is the page's place in the search result; the API returns pages in page id order.
  for (const p of [...pages].sort((a, b) => (a?.index ?? Infinity) - (b?.index ?? Infinity))) {
    const at = p?.coordinates?.[0];
    if (typeof p?.pageid !== "number" || typeof p.title !== "string" || typeof at?.lat !== "number" || typeof at?.lon !== "number") continue;
    const description = typeof p.description === "string" ? p.description : "";
    const category = categoryFor(p.title, description);
    if (category) out.places.push({ pageId: p.pageid, title: p.title, lat: at.lat, lng: at.lon, category });
    // "Miami metropolitan area", a "Metropolis in the U.S. state of Florida", isn't one of its towns.
    if (HAD_ITS_TIME.test(description) || NOT_THERE_NOW.test(description) || / metropolitan area$/i.test(p.title)) continue;
    // Or two suburbs of New Orleans would take the places of the Garden District and the Lower Ninth Ward.
    if (out.areas.length && CENSUS_PLACE.test(description)) continue;
    // "Subprefecture and commune" is a town, and an "island and town" as well. "Plaza de la Constitución, Mexico City" isn't.
    const parts = partsOf(kindOf(description)).filter((part, i) =>
      !FORMER.test(part) && !NOTHING_TO_SEE.test(part) && !RUINED_CITY.test(part) && (!i || /(^| )[a-z-]+$/.test(part)));
    const isTown = parts.some((part) => CITY.test(part)) || (!category && ALSO_A_TOWN.test(description));
    const isPart = PART_OF_CITY.test(parts[0] ?? "") || PART_TO_SEE.test(parts[0] ?? "");
    if (!isTown && !isPart) continue;
    const its = cityIn(description);
    // Oxford, a "City and district in Oxfordshire", is not a part of Oxfordshire.
    const isInCity = its && (its.isBig || isPart || (parts.some((part) => PART_OF_CITY.test(part)) && description.includes(` of ${its.name}`)));
    const isFirst = !out.areas.length;
    const name = p.title.replace(/ \([^)]*\)/, ""); // "Nara (city)"
    if (isTown && isInCity) townInCity ??= name;
    else if (isTown && (isFirst || !PLACE_IN.test(description))) town ??= { name, description, isFirst };
    if (out.areas.length === MAX_AREAS) continue;
    out.areas.push(`${p.title} (${description})`);
    if (isInCity) cities.push({ name: its.name, description });
    if (its?.isBig) bigCity ??= its.name;
  }
  // A few kilometers from its middle a big city's own article is out of reach. But Hollywood comes before
  // Beverly Hills there, and says that it's in Los Angeles. What the town says it's in is a region, such as the
  // Western Cape, unless something there is a part "of" it.
  const region = ITS_REGION.exec(town?.description ?? "")?.[1];
  const isCity = ({ name }: { name: string }) => name !== region || out.areas.some((area) => area.includes(` of ${name}`));
  const city = mostOften(cities.filter(isCity).map((c) => c.name));
  // The best-known area of all is the city, unless half of them say they're in another one: Jollyville is the
  // best-known around The Domain in Austin. "Neighborhood in East Jerusalem" still means Jerusalem.
  const others = cities.filter((c) => c.name === city && !c.description.includes(articleName(town?.name ?? "")));
  out.city = (town?.isFirst && others.length * 2 < out.areas.length ? town.name : city) ?? town?.name ?? bigCity ?? townInCity ?? null;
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

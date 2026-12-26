// Looks real places up on Wikipedia in both of the ways that src/wikipedia.ts uses at the same time, by their
// name and with a search. Shows which article each way finds, and how long it takes.
//
//   npm run build && node bench/articles.mjs
//
// Free, and needs no key. The requests and the choice of the article are the backend's own code. Wikipedia
// lets some networks ask only about ten times a minute. Then this waits, and takes about ten minutes.

import { createRequire } from "node:module";

const { nameUrl, pickPage, searchUrl } = createRequire(import.meta.url)("../lib/wikipedia.js");

/** As Google names them. Sights, and some shops and cafés, most of them known well enough to have an article. */
const PLACES = [
  ["Colosseum", 41.8902, 12.4922], ["Trevi Fountain", 41.9009, 12.4833], ["Pantheon", 41.8986, 12.4769],
  ["Louvre Museum", 48.8606, 2.3376], ["Eiffel Tower", 48.8584, 2.2945], ["Arc de Triomphe", 48.8738, 2.295],
  ["Notre-Dame Cathedral of Paris", 48.853, 2.3499], ["Sainte-Chapelle", 48.8554, 2.345],
  ["Shakespeare and Company", 48.8526, 2.3471], ["Le Procope", 48.853, 2.3387],
  ["Big Ben", 51.5007, -0.1246], ["The British Museum", 51.5194, -0.127], ["Tower of London", 51.5081, -0.0759],
  ["Westminster Abbey", 51.4993, -0.1273], ["Borough Market", 51.5055, -0.091],
  ["St Dunstan in the East Church Garden", 51.5097, -0.0834], ["Monmouth Coffee Company", 51.5054, -0.0915],
  ["Golden Gate Bridge", 37.8199, -122.4783], ["San Francisco Museum of Modern Art", 37.7857, -122.4011],
  ["Coit Tower", 37.8024, -122.4058], ["Ghirardelli Square", 37.8059, -122.423], ["Tartine Bakery", 37.7614, -122.4241],
  ["Grand Central Terminal", 40.7527, -73.9772], ["The Metropolitan Museum of Art", 40.7794, -73.9632],
  ["Statue of Liberty", 40.6892, -74.0445], ["Trinity Church", 40.7081, -74.012], ["Katz's Delicatessen", 40.7223, -73.9874],
  ["McSorley's Old Ale House", 40.7287, -73.9897], ["Joe's Pizza Broadway", 40.7547, -73.987],
  ["Texas Capitol", 30.2747, -97.7404], ["Barton Springs Municipal Pool", 30.264, -97.7713], ["The Driskill", 30.2682, -97.7417],
  ["Franklin Barbecue", 30.2701, -97.7313], ["Houndstooth Coffee", 30.2687, -97.7429],
  ["Livraria Lello", 41.1469, -8.6148], ["Miradouro da Graça", 38.7164, -9.1315],
  ["Basílica de la Sagrada Família", 41.4036, 2.1744], ["Park Güell", 41.4145, 2.1527],
  ["Brandenburg Gate", 52.5163, 13.3777], ["Memorial to the Murdered Jews of Europe", 52.5139, 13.3788],
  ["Sensō-ji", 35.7148, 139.7967], ["Tokyo Skytree", 35.7101, 139.8107], ["Meiji Jingu", 35.6764, 139.6993],
  ["Voodoo Doughnut - Old Town", 45.5226, -122.6731], ["Pike Place Market", 47.6097, -122.3425], ["Space Needle", 47.6205, -122.3493],
  ["Sydney Opera House", -33.8568, 151.2153], ["Maple Street Laundromat", 46.7867, -92.1005],
];

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function ask(url, tries = 5) {
  const began = performance.now();
  const res = await fetch(url, { headers: { "User-Agent": "travel-guide-bench/1.0 (a few lookups by hand)", Accept: "application/json" } });
  const isBusy = res.status === 429 || /too-busy/.test(res.headers.get("mediawiki-api-error") ?? ""); // as in src/wikimedia.ts
  if (isBusy && tries > 1) {
    await res.body?.cancel();
    await sleep(Math.max(20, Number(res.headers.get("retry-after")) || 0) * 1_000);
    return ask(url, tries - 1);
  }
  if (!res.ok) throw new Error(`Wikipedia answered ${res.status}: ${(await res.text()).slice(0, 80)}`);
  const { query, error } = await res.json();
  if (error) throw new Error(`Wikipedia answered ${error.code}`);
  return { pages: query?.pages ?? [], ms: performance.now() - began };
}

/** Halfway between the two in the middle, if there are two. */
function median(values) {
  const sorted = [...values].sort((a, b) => a - b), half = sorted.length / 2;
  return sorted.length ? Math.round((sorted[Math.ceil(half) - 1] + sorted[Math.floor(half)]) / 2) : null;
}

await ask(nameUrl({ name: "Wikipedia" })); // so that the first place doesn't have to connect
const found = [];
for (const [name, lat, lng] of PLACES) {
  const spot = { name, lat, lng };
  const named = await ask(nameUrl(spot));
  const searched = await ask(searchUrl(spot));
  const page = pickPage(named.pages, spot);
  const byName = page?.coordinates?.length ? page.title : null; // as in articleByName()
  const bySearch = pickPage(searched.pages, spot)?.title ?? null;
  found.push({ byName, bySearch, nameMs: named.ms, searchMs: searched.ms });
  console.log(`${name.padEnd(42)} name ${String(Math.round(named.ms)).padStart(5)} ms  search ${String(Math.round(searched.ms)).padStart(5)} ms   ${
    byName && bySearch && byName !== bySearch ? `NOT THE SAME: "${byName}" by name, "${bySearch}" by search` : bySearch ?? byName ?? "no article"}${byName ? "" : bySearch ? " (only the search finds it)" : ""}${byName && !bySearch ? " (only the name finds it)" : ""}`);
  await sleep(1_000);
}
const any = found.filter((f) => f.byName || f.bySearch), named = found.filter((f) => f.byName);
console.log(`\n${any.length} of ${found.length} places have an article. ${named.length} of those are found by name.`);
console.log(`Their middle values: ${median(named.map((f) => f.nameMs))} ms by name and ${median(named.map((f) => f.searchMs))} ms with the search.`);
console.log(`The slowest of all: ${Math.round(Math.max(...found.map((f) => f.nameMs)))} ms by name and ${Math.round(Math.max(...found.map((f) => f.searchMs)))} ms with the search.`);

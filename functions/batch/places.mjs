// Makes the list of places to write guides for, and gets their Wikipedia articles. Free: it only asks Wikipedia.
//
//   npm run build && node batch/places.mjs --dir ~/world-guide-batch [--most 6000] [--cities paris,rome]
//
// Writes <dir>/places.json, the city by city and the best known sights of each first, and <dir>/articles/<page id>.txt.
// Run it again to go on where it stopped: what is already there isn't loaded again.

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { CITIES } from "./cities.mjs";
import { options, save } from "./shared.mjs";
import { plainText } from "./wikitext.mjs";

const require = createRequire(import.meta.url);
const { categoryFor, articleName, articleUrl } = require("../lib/trending/wikipediaViews.js");
const { shorten } = require("../lib/wikipedia.js");

const { dir, most, cities } = options({ dir: null, most: "6000", cities: "" });
/** As in the backend, so that one freak article doesn't cost as much as ten others. */
const MAX_CHARACTERS = 200_000;
/** An article shorter than this is a stub: nothing to build a guide on. */
const MIN_CHARACTERS = 1_500;
const PER_REQUEST = 50;
/** Wikipedia lets a program that doesn't say whose it is ask ten times a minute, so this asks one thing at a time. */
const USER_AGENT = "guide-batch/1.0", MS_BETWEEN = 6_300;

const articles = join(dir, "articles"), found = join(dir, "found");
for (const folder of [articles, found]) mkdirSync(folder, { recursive: true });
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));

let next = 0;
async function wikipedia(params) {
  for (let attempt = 0; ; attempt++) {
    await sleep(Math.max(0, next - Date.now()));
    next = Date.now() + MS_BETWEEN;
    const res = await fetch("https://en.wikipedia.org/w/api.php", {
      method: "POST",
      headers: { "User-Agent": USER_AGENT },
      body: new URLSearchParams({ action: "query", format: "json", formatversion: "2", ...params }),
      signal: AbortSignal.timeout(60_000),
    }).catch((err) => ({ ok: false, status: String(err) }));
    if (res.ok) return res.json();
    if (attempt >= 4) throw new Error(`Wikipedia answered ${res.status}`);
    await sleep((Number(res.headers?.get("retry-after")) || 15) * 1000);
  }
}

/** Sights whose short description says it in a word that the backend doesn't know, such as "Observation wheel in London". */
const ALSO = [
  ["outdoors", /\b(swimming pool|springs?|promenade|canals?)\b/i],
  ["shopping", /\b(marketplace|bazaar|souk)\b/i],
  ["museums", /\bmuseums\b/i],
  ["activities", /\b(observation wheel|race ?course)\b/i],
  ["sightseeing", /\b(amphitheat(er|re)|citadel|forum|stairs|stairway|steps|residence|seat|meeting place|headquarters of the|crossing point|intersection|casino|clock|catacombs|obelisk|mosque|church|cathedral|palace)\b/i],
];
const NEVER = /\b(fashion|religious order|institution|jurisdiction|diocese|prelature|patriarchate|society|attacks?|bombing|shooting|murders?|massacre|riots?|crash|disaster|battle|siege|company|newspaper|magazine|university|college|school|hospital|embassy|station|line|demolished|proposed|unbuilt)\b/i;
const NEVER_AT_ALL = /\b(fashion|religious order|jurisdiction|diocese|prelature|patriarchate)\b/i;
function kindOfPlace(title, description) {
  const known = NEVER_AT_ALL.test(description) ? null : categoryFor(title, description);
  if (known || NEVER.test(description) || /^(\d{4}|list of|history of)\b/i.test(title)) return known;
  return ALSO.find(([, words]) => words.test(description))?.[0] ?? null;
}

/** The sights around a city's center. The ones that most other articles link to come first. */
async function sights(city) {
  const file = join(found, `${city.name.replace(/[^\p{L}]+/gu, "-")}.json`);
  if (!existsSync(file)) {
    const pages = new Map();
    for (let more = {}; more;) {
      const json = await wikipedia({
        generator: "search", gsrsearch: `nearcoord:${city.km}km,${city.lat},${city.lng}`, gsrsort: "incoming_links_desc", gsrlimit: "500",
        prop: "coordinates|description", colimit: "max", ...more,
      });
      for (const page of json.query?.pages ?? []) pages.set(page.pageid, { ...pages.get(page.pageid), ...page });
      // The answer's own next part is wanted, the next 500 articles aren't.
      more = json.continue && !json.continue.gsroffset ? json.continue : null;
    }
    const best = [...pages.values()].filter((p) => p.coordinates?.[0]).sort((a, b) => (a.index ?? Infinity) - (b.index ?? Infinity));
    save(file, best.flatMap((p) => {
      const category = kindOfPlace(p.title, p.description ?? "");
      return category ? [{ pageId: p.pageid, title: p.title, lat: p.coordinates[0].lat, lng: p.coordinates[0].lon, category }] : [];
    }));
  }
  return JSON.parse(readFileSync(file, "utf8")).slice(0, city.most);
}

/** Loads the articles that aren't there yet. A long answer leaves out the last ones, so those are asked for again. */
async function loadArticles(ids) {
  for (let left = ids.filter((id) => !existsSync(join(articles, `${id}.txt`))); left.length;) {
    const json = await wikipedia({ prop: "revisions", rvprop: "content", rvslots: "main", pageids: left.slice(0, PER_REQUEST).join("|") });
    const pages = (json.query?.pages ?? []).filter((p) => p.revisions?.[0]);
    if (!pages.length) return;
    for (const page of pages) writeFileSync(join(articles, `${page.pageid}.txt`), shorten(plainText(page.revisions[0].slots.main.content), MAX_CHARACTERS));
    const got = new Set(pages.map((p) => p.pageid));
    left = left.filter((id) => !got.has(id));
  }
}

// City by city, and the list is saved after each few, so that writing can start while this goes on.
const wanted = cities.toLowerCase().split(",").filter(Boolean);
const chosen = CITIES.filter(({ name }) => !wanted.length || wanted.some((part) => name.toLowerCase().includes(part)));
const list = new Map();
let waiting = [];
for (const [i, city] of chosen.entries()) {
  try {
    for (const p of await sights(city)) {
      if (list.has(p.pageId)) continue;
      const place = { id: p.pageId, name: articleName(p.title), title: p.title, url: articleUrl(p.title), lat: p.lat, lng: p.lng, category: p.category, city: city.name };
      list.set(p.pageId, place);
      waiting.push(p.pageId);
    }
  } catch (err) { console.log(`${city.name}: ${err.message}`); }
  const last = i === chosen.length - 1 || list.size >= Number(most);
  while (waiting.length >= PER_REQUEST || (last && waiting.length)) {
    await loadArticles(waiting.splice(0, PER_REQUEST)).catch((err) => console.log(`Articles: ${err.message}. Run this again to load the rest.`));
  }
  saveList(city.name);
  if (last) break;
}

function saveList(city) {
  const ready = [];
  for (const place of list.values()) {
    const file = join(articles, `${place.id}.txt`);
    if (!existsSync(file)) continue;
    const characters = readFileSync(file, "utf8").length;
    if (characters >= MIN_CHARACTERS) ready.push({ ...place, characters });
  }
  save(join(dir, "places.json"), ready);
  const all = ready.reduce((n, p) => n + p.characters, 0);
  console.log(`${new Date().toISOString().slice(11, 19)} ${city}: ${ready.length} places in all, ${Math.round(all / Math.max(1, ready.length))} characters each on average`);
}

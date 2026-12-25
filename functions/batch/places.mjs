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
const { parseSurroundings, articleName, articleUrl } = require("../lib/trending/wikipediaViews.js");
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
    save(file, parseSurroundings([...pages.values()]).places);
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

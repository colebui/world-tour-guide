// Tests for picking the right Wikipedia article. The titles, their order and their distances are
// what Wikipedia really answered on 2026-12-24.
// Run: npm test

import { test, afterEach } from "node:test";
import assert from "node:assert/strict";
import { configureTracing } from "./tracing";
import { findArticle, likeness, pickPage, searchUrl, shorten, type Page, type Spot } from "./wikipedia";

configureTracing({ register: false, sink: async () => undefined });
const realFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = realFetch; });

/** A search result, `meters` north of the spot, or without a location. */
const result = (title: string, meters: number | null, over: Partial<Page> = {}) => ({ title, meters, ...over });
function pick(spot: Spot, ...results: ReturnType<typeof result>[]): string | null {
  const pages = results.map(({ meters, ...page }, i): Page => ({
    index: i + 1, extract: "Text.", ...page,
    ...(meters === null ? {} : { coordinates: [{ lat: spot.lat! + meters / 111_195, lon: spot.lng! }] }),
  }));
  return pickPage(pages.reverse(), spot)?.title ?? null; // the API returns them in any order
}
const at = (name: string): Spot => ({ name, lat: 30.27, lng: -97.74 });

test("picks the article about the place, not one with a similar name elsewhere", () => {
  assert.equal(pick(at("Eiffel Tower"), result("Eiffel Tower (Paris, Texas)", 7_600_000), result("Eiffel Tower", 20)), "Eiffel Tower");
  assert.equal(pick(at("The British Museum"), result("British Museum", 30), result("Natural History Museum, London", 3900)), "British Museum");
  assert.equal(pick(at("Notre-Dame Cathedral of Paris"), result("Notre-Dame de Paris", 40), result("Notre-Dame fire", 40)), "Notre-Dame de Paris");
});

test("accepts another form of the same name nearby", () => {
  assert.equal(pick(at("Texas Capitol"), result("Texas State Capitol", 30), result("Texas Senate", 40)), "Texas State Capitol");
  assert.equal(pick(at("Barton Springs Municipal Pool"), result("Barton Springs Pool", 150), result("Austin, Texas", 1900), result("Barton Springs", 200)), "Barton Springs Pool");
  // The article puts a big park's center far from Google's pin.
  assert.equal(pick(at("Zilker Metropolitan Park"), result("Zilker Park", 900), result("Moonlight towers (Austin, Texas)", 1500)), "Zilker Park");
});

test("a neighborhood in the name doesn't win over the shop itself", () => {
  assert.equal(pick(at("Voodoo Doughnut - Old Town"), result("Voodoo Doughnut", null), result("Old Town Chinatown", 302)), "Voodoo Doughnut");
});

test("accepts the top result right on the spot under another name", () => {
  assert.equal(pick(at("SFMOMA"), result("San Francisco Museum of Modern Art", 25)), "San Francisco Museum of Modern Art");
  assert.equal(pick(at("SFMOMA"), result("Yerba Buena Gardens", 160)), null);
});

test("no article is better than the wrong one", () => {
  assert.equal(pick(at("Houndstooth Coffee"), result("Houndstooth", null), result("Frost Bank Tower", 90)), null);
  assert.equal(pick(at("Central Park Cafe"), result("Central Park", 5000)), null);
  assert.equal(pick(at("Mercury"), result("Mercury", null, { pageprops: { disambiguation: "" } })), null);
  assert.equal(pick(at("Mercury Hall"), result("Mercury Hall", 10, { extract: "" })), null);
  assert.equal(pick(at("Mercury Hall")), null);
});

test("names compare by their words, without accents and small words", () => {
  assert.equal(likeness("Musée d'Orsay", "the musee d orsay"), 2);
  assert.equal(likeness("Colosseum", "Eiffel Tower"), 0);
  assert.equal(likeness("京都駅", "京都駅"), 2);
  assert.equal(likeness("故宫", "天坛"), 0); // two characters, too short to be words: must be equal
});

test("one search asks for all we choose by, and the name can't change what it means", () => {
  const url = new URL(searchUrl({ name: 'Bob\'s "Diner" - Main~St: incategory:x', lat: 30.27, lng: -97.74 }));
  assert.equal(url.searchParams.get("gsrsearch"), "boost-nearcoord:1km,30.27,-97.74 Bob's Diner Main St incategory x");
  assert.equal(url.searchParams.get("prop"), "extracts|coordinates|info|pageprops");
  assert.equal(new URL(searchUrl({ name: "Big Ben" })).searchParams.get("gsrsearch"), "Big Ben");
});

/** Answers the search with one page, and the request for its whole text with `whole`. */
function wikipedia(whole: () => Response): string[] {
  const asked: string[] = [];
  const json = (pages: object[]) => new Response(JSON.stringify({ query: { pages } }), { headers: { "content-type": "application/json" } });
  globalThis.fetch = (async (url: string) => {
    asked.push(url);
    if (new URL(url).searchParams.has("titles")) return whole();
    return json([{ index: 1, title: "Big Ben", extract: "Big  Ben is a clock.", fullurl: "https://en.wikipedia.org/wiki/Big_Ben", coordinates: [{ lat: 51.5007, lon: -0.1245 }] }]);
  }) as typeof fetch;
  return asked;
}
const BIG_BEN: Spot = { name: "Big Ben", lat: 51.5007, lng: -0.1246 };

test("findArticle returns the whole text, the link and whether it is about this spot", async () => {
  const text = "Big  Ben is a clock.\n\n\n== History ==\nThe bell cracked. ";
  const asked = wikipedia(() => new Response(JSON.stringify({ query: { pages: [{ title: "Big Ben", extract: text }] } }), { headers: { "content-type": "application/json" } }));
  assert.deepEqual(await findArticle(BIG_BEN), {
    title: "Big Ben", url: "https://en.wikipedia.org/wiki/Big_Ben", isLocal: true,
    extract: "Big Ben is a clock.\n== History ==\nThe bell cracked.",
  });
  assert.equal(asked.length, 2);
  assert.equal(new URL(asked[1]).searchParams.get("titles"), "Big Ben");
  assert.equal(new URL(asked[1]).searchParams.has("exintro"), false);
});

test("without the whole text, the opening has to do", async () => {
  wikipedia(() => new Response("down for a moment", { status: 503 }));
  assert.equal((await findArticle(BIG_BEN))?.extract, "Big Ben is a clock.");
});

test("a search that Wikipedia turns down is no article, not an error", async () => {
  globalThis.fetch = (async () =>
    new Response(JSON.stringify({ error: { code: "cirrussearch-too-busy-error" } }), { headers: { "content-type": "application/json" } })) as typeof fetch;
  assert.equal(await findArticle({ name: "Big Ben", lat: 51.5, lng: -0.12 }), null);
});

test("a long text is cut at the end of a sentence, and keeps its lines", () => {
  assert.equal(shorten("One two. Three four. Five six seven.", 24), "One two. Three four.");
  assert.equal(shorten("Short.", 24), "Short.");
  assert.equal(shorten(" One \n\n  two  three. ", 24), "One\ntwo three.");
});

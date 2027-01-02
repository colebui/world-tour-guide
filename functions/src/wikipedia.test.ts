// Tests for picking the right Wikipedia article. The titles, their order and their distances are
// what Wikipedia really answered on 2026-12-24.
// Run: npm test

import { test, afterEach } from "node:test";
import assert from "node:assert/strict";
import { setTimeout as sleep } from "node:timers/promises";
import { configureTracing } from "./tracing";
import { findArticle, likeness, nameUrl, pickPage, searchUrl, shorten, type Page, type Spot } from "./wikipedia";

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
  assert.equal(likeness("Topkapı Palace", "Topkapi Palace"), 2);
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

test("asked for by name, it's one article, whatever the name is", () => {
  const titles = (name: string) => new URL(nameUrl({ name })).searchParams.get("titles");
  assert.equal(titles("Katz's Delicatessen"), "Katz's Delicatessen");
  assert.equal(titles("Bar 7|Eiffel Tower\n#1 [Paris]"), "Bar 7 Eiffel Tower 1 Paris");
  assert.equal(titles("Draft: House"), "Draft House"); // and not the draft of an article, which anyone can write
});

const json = (body: object) => new Response(JSON.stringify(body), { headers: { "content-type": "application/json" } });
const pages = (...found: object[]) => json({ query: { pages: found } });
const NEVER = new Promise<Response>(() => undefined);
type Reply = () => Response | Promise<Response>;

/** Answers like Wikipedia, and returns what it was asked for: the article of that name, a search, or all of an article's text. */
function wikipedia(replies: { name?: Reply; search?: Reply; text?: Reply }): string[] {
  const asked: string[] = [];
  globalThis.fetch = (async (url: string) => {
    const query = new URL(url).searchParams;
    const what = query.has("gsrsearch") ? "search" : query.has("redirects") ? "name" : "text";
    asked.push(what === "text" ? `text of ${query.get("titles")}` : what);
    assert.equal(query.has("exintro"), what === "search"); // the others get all of the text
    if (what === "search") await sleep(5); // it takes longer than the others
    return (replies[what] ?? (() => pages()))();
  }) as typeof fetch;
  return asked;
}
const BIG_BEN: Spot = { name: "Big Ben", lat: 51.5007, lng: -0.1246 };
const BELL = { title: "Big Ben", fullurl: "https://en.wikipedia.org/wiki/Big_Ben", coordinates: [{ lat: 51.5007, lon: -0.1245 }] };
const SHORT = { ...BELL, index: 1, extract: "Big  Ben is a clock." };
const WHOLE = { ...BELL, extract: "Big  Ben is a clock.\n\n\n== History ==\nThe bell cracked. " };
const TEXT = "Big Ben is a clock.\n== History ==\nThe bell cracked.";

test("an article under the place's own name is there with all of its text, before the search is done", async () => {
  const asked = wikipedia({ name: () => pages(WHOLE), search: () => NEVER });
  const { text, ...article } = (await findArticle(BIG_BEN))!;
  assert.deepEqual(article, { title: "Big Ben", url: "https://en.wikipedia.org/wiki/Big_Ben", isLocal: true });
  assert.equal(await text, TEXT);
  assert.deepEqual(asked, ["name", "search"]);
});

test("an article of that name about anything else doesn't count, and the search finds the right one", async () => {
  for (const other of [
    { title: "Big Ben", missing: true },
    { ...WHOLE, coordinates: undefined }, // the band
    { ...WHOLE, coordinates: [{ lat: 40.7, lon: -74 }] },
    { ...WHOLE, pageprops: { disambiguation: "" } },
  ]) {
    const asked = wikipedia({ name: () => pages(other), search: () => pages({ ...SHORT, title: "Big Ben (clock)" }), text: () => pages(WHOLE) });
    const article = (await findArticle(BIG_BEN))!;
    assert.deepEqual([article.title, article.isLocal, await article.text], ["Big Ben (clock)", true, TEXT]);
    assert.deepEqual(asked, ["name", "search", "text of Big Ben (clock)"]);
  }
  const asked = wikipedia({ name: () => pages(WHOLE) });
  assert.equal(await findArticle({ name: "Big Ben" }), null); // it could be any Big Ben
  assert.deepEqual(asked, ["search"]);
});

test("asking by name is the surer way, so it gets a little longer than the search", async () => {
  const shrine = { title: "Meiji Shrine", extract: "A shrine.", coordinates: [{ lat: 35.6764, lon: 139.6993 }] };
  const stadium = { index: 1, title: "Meiji Jingu Stadium", extract: "A stadium.", coordinates: [{ lat: 35.6745, lon: 139.7171 }] };
  wikipedia({ name: async () => { await sleep(30); return pages(shrine); }, search: () => pages(stadium) });
  assert.equal((await findArticle({ name: "Meiji Jingu", lat: 35.6764, lng: 139.6993 }))?.title, "Meiji Shrine");
});

test("when one of the two fails or takes too long, the other one is enough", async () => {
  const down = () => new Response("down for a moment", { status: 503 });
  for (const replies of [
    { name: down, search: () => pages(SHORT) },
    { name: () => NEVER, search: () => pages(SHORT) },
    { name: () => pages(WHOLE), search: down },
  ]) {
    wikipedia({ ...replies, text: () => pages(WHOLE) });
    assert.equal(await (await findArticle(BIG_BEN))?.text, TEXT);
  }
});

test("without the whole text, the opening has to do", async () => {
  wikipedia({ search: () => pages(SHORT), text: () => new Response("down for a moment", { status: 503 }) });
  assert.equal(await (await findArticle(BIG_BEN))?.text, "Big Ben is a clock.");
});

test("when Wikipedia turns us down there is no article, and no error", async () => {
  const busy = () => json({ error: { code: "cirrussearch-too-busy-error" } });
  wikipedia({ name: busy, search: busy });
  assert.equal(await findArticle(BIG_BEN), null);
});

test("a long text is cut at the end of a sentence, and keeps its lines", () => {
  assert.equal(shorten("One two. Three four. Five six seven.", 24), "One two. Three four.");
  assert.equal(shorten("Short.", 24), "Short.");
  assert.equal(shorten(" One \n\n  two  three. ", 24), "One\ntwo three.");
});

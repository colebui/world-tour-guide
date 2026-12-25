// Tests for what a guide's web search keeps, and for the prompt that hands it on.
// Run: npm test

import { test } from "node:test";
import assert from "node:assert/strict";
import { checkFinds, POP_SCHEMA } from "./popCulture";
import { guideRequest } from "./prompt";
import { buildSearchParams, SMALL_MODEL, type SeenPages } from "./trending/claudeSearch";

const seen: SeenPages = new Map([["news.example/clock", "2024-05-01"], ["tiktok.com/@clock/video/1", null]]);

test("a find counts only with a page that the search showed", () => {
  const find = (what: unknown, url: unknown) => ({ what, url });
  assert.deepEqual(checkFinds({ seen, json: { finds: [
    find("A pigeon  went <b>viral</b>, see https://spam.example/x\nin 2024.", "https://www.news.example/clock/?utm=1"),
    find("Two million views.", "https://www.tiktok.com/@clock/video/1"),
    find("Made up.", "https://other.example/page"), find("", "https://news.example/clock"), find("No page.", null), find(7, "https://news.example/clock"),
  ] } }), [
    { what: "A pigeon went viral , see in 2024.", url: "https://www.news.example/clock/?utm=1", site: "news.example" },
    { what: "Two million views.", url: "https://www.tiktok.com/@clock/video/1", site: "tiktok.com" },
  ]);
  for (const json of [null, {}, { finds: "none" }, { finds: [null, "x"] }]) assert.deepEqual(checkFinds({ seen, json }), []);

  const [long, ...more] = checkFinds({ seen, json: { finds: Array(9).fill(find("word ".repeat(200), "https://news.example/clock")) } });
  assert.ok(long.what.length <= 500 && more.length === 5);
});

test("the finds are numbered, and come before what to do with them", () => {
  const finds = [{ what: "It's a meme.", url: "https://a.example/1", site: "a.example" }, { what: "It's in a song.", url: "https://b.example/2", site: "b.example" }];
  const question = (...more: Parameters<typeof guideRequest> extends [any, ...infer R] ? R : never) => String(guideRequest({ name: "Tower" }, ...more).messages.at(-1)!.content);
  const [plain, withFinds] = [question("[summary]\nA tower."), question("[summary]\nA tower.", finds)];
  assert.match(withFinds, /^<found_on_the_web>\n\[1\] a\.example: It's a meme\.\n\[2\] b\.example: It's in a song\.\n<\/found_on_the_web>\n\n/);
  assert.ok(withFinds.includes(plain) && !plain.includes("web"));
  assert.doesNotMatch(withFinds, /https/); // the model only needs the numbers
});

test("a quick search reads all results itself, opens no pages, and doesn't say where anyone is", () => {
  const { tools, output_config } = buildSearchParams({
    model: SMALL_MODEL, effort: "low", system: "s", prompt: "p", schema: POP_SCHEMA, maxSearches: 2, maxPages: 0, readsAll: true, maxSeconds: 12,
    operation: "place_content", usage: { uid: "u", requestId: "r" },
  }, []);
  const [search, report, ...others] = tools as any[];
  assert.deepEqual([search.name, search.max_uses, search.allowed_callers, "user_location" in search], ["web_search", 2, ["direct"], false]);
  assert.deepEqual([report.name, others, output_config.effort], ["report", [], "low"]);
});

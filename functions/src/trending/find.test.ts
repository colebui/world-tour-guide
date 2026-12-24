// The checks between Claude's web search answers and what the app shows.

import { test } from "node:test";
import assert from "node:assert/strict";
import type Anthropic from "@anthropic-ai/sdk";
import { answerOf, buildSearchParams, collectPages, pageKey } from "./claudeSearch";
import { checkEvents, EVENTS_SCHEMA, EVENTS_SYSTEM } from "./findEvents";
import { checkHotPlaces, HOT_SCHEMA } from "./findHot";
import { clockTime, isoDate, plain } from "./text";

const today = "2026-12-24";
const seen = (...urls: string[]) => new Set(urls.map((u) => pageKey(u)!));

test("text from the web is made plain", () => {
  assert.equal(plain("  Karaoke <b>Night</b>\n at   https://x.example/a?b  8 ", 60), "Karaoke Night at 8");
  assert.equal(plain("a\u202Eb\u0000c", 10), "a b c");
  assert.equal(plain("New rooftop bar with a view over the whole old harbor", 30), "New rooftop bar with a view…");
  assert.equal(plain(42, 10), "");
  assert.deepEqual(["9:00", "21:30", "24:00", "9pm", null].map(clockTime), ["09:00", "21:30", null, null, null]);
  assert.deepEqual(["2026-12-31", "2026-02-30", "12/31/2026", 5].map(isoDate), ["2026-12-31", null, null, null]);
});

test("page addresses compare equal however they're written, and only public pages count", () => {
  assert.equal(pageKey("https://www.Example.com/Events/"), pageKey("http://example.com/events?utm=1#top"));
  for (const bad of ["javascript:alert(1)", "file:///etc/passwd", "https://localhost/x", "https://user:pw@example.com/", "nope", undefined]) {
    assert.equal(pageKey(bad), null, String(bad));
  }
});

test("the search request caps searches and pages, and carries the container on a resume", () => {
  const task = {
    system: "s", prompt: "p", schema: EVENTS_SCHEMA, maxSearches: 6, maxPages: 4, maxSeconds: 60, timeZone: "Europe/Lisbon",
    operation: "event_discovery" as const, usage: { uid: "system", requestId: "r" },
  };
  const first = buildSearchParams(task, [{ role: "user", content: "p" }]);
  assert.deepEqual(first.tools.map((t) => [t.name, t.max_uses]), [["web_search", 6], ["web_fetch", 4]]);
  assert.equal("container" in first, false);
  assert.equal(first.output_config.format.type, "json_schema");
  assert.equal(buildSearchParams(task, [], "c1").container, "c1");
});

test("pages come from successful searches and fetches only", () => {
  const pages = new Set<string>();
  collectPages([
    { type: "web_search_tool_result", tool_use_id: "1", content: [{ type: "web_search_result", url: "https://a.example/x", title: "", encrypted_content: "", page_age: null }] },
    { type: "web_search_tool_result", tool_use_id: "2", content: { type: "web_search_tool_result_error", error_code: "max_uses_exceeded" } },
    { type: "web_fetch_tool_result", tool_use_id: "3", content: { type: "web_fetch_result", url: "https://b.example/y/", retrieved_at: null, content: {} } },
    { type: "web_fetch_tool_result", tool_use_id: "4", content: { type: "web_fetch_tool_result_error", error_code: "url_not_accessible" } },
    { type: "text", text: "https://made-up.example/z", citations: null },
  ] as unknown as Anthropic.Beta.BetaContentBlock[], pages);
  assert.deepEqual([...pages], ["a.example/x", "b.example/y"]);
});

test("only a finished turn has an answer, and it's the last text", () => {
  const text = (t: string) => ({ type: "text", text: t, citations: null }) as Anthropic.Beta.BetaTextBlock;
  assert.deepEqual(answerOf({ stop_reason: "end_turn", content: [text("Looking…"), text('{"events":[]}')] }), { events: [] });
  for (const stop of ["max_tokens", "refusal", "schema_enforcement_failed", "pause_turn"] as const) {
    assert.throws(() => answerOf({ stop_reason: stop, content: [text("{}")] }), new RegExp(stop));
  }
  assert.throws(() => answerOf({ stop_reason: "end_turn", content: [] }));
});

const row = (over: object = {}) => ({
  venue: "The Blue Door", address: "12 Main St, Austin", title: "Karaoke Night", category: "karaoke", repeats: "weekly",
  weekdays: ["thursday"], date: null, start_time: "21:00", end_time: "01:00", status: "current",
  source_url: "https://www.thebluedooraustin.example/events", ...over,
});
const pages = seen("https://thebluedooraustin.example/events", "https://austinlistings.example/karaoke");

test("a weekly night on the venue's own site is kept with high confidence", () => {
  assert.deepEqual(checkEvents({ json: { events: [row()] }, seen: pages }, today), [{
    venue: "The Blue Door", title: "Karaoke Night", address: "12 Main St, Austin", category: "karaoke",
    recurrence: { kind: "weekly", weekday: 4, startTime: "21:00", endTime: "01:00" },
    sourceUrl: "https://www.thebluedooraustin.example/events", sourceName: "thebluedooraustin.example", confidence: 0.9,
  }]);
});

test("an event is dropped without a page Claude saw, when outdated, or with no usable day", () => {
  const drop = [
    row({ source_url: "https://invented.example/karaoke" }), row({ source_url: "javascript:alert(1)" }), row({ status: "outdated" }),
    row({ weekdays: [] }), row({ venue: "" }), row({ repeats: "once", date: "2026-12-01" }), row({ repeats: "once", date: "2027-06-01" }),
    row({ repeats: "once", date: null }), null,
    // Old karaoke lists stay online for years, so an undated page has to be the venue's own.
    row({ source_url: "https://austinlistings.example/karaoke", status: "undated" }),
  ];
  assert.deepEqual(checkEvents({ json: { events: drop }, seen: pages }, today), []);
  assert.deepEqual(checkEvents({ json: null, seen: pages }, today), []);
});

test("two nights make two rows, and the surer source wins a repeat", () => {
  const listing = row({ source_url: "https://austinlistings.example/karaoke", start_time: null });
  const out = checkEvents({ json: { events: [listing, row({ weekdays: ["thursday", "sunday", "thursday"] })] }, seen: pages }, today);
  assert.deepEqual(out.map((e) => [e.recurrence.kind === "weekly" && e.recurrence.weekday, e.confidence]), [[4, 0.9], [0, 0.9]]);
  assert.equal(checkEvents({ json: { events: [listing] }, seen: pages }, today)[0].confidence, 0.75);
});

const found = (over: object = {}) => ({
  name: "Sal's Counter", address: "5 Dock Rd, Austin", category: "food", reason: "New pasta bar, opened in December", mood: "good",
  evidence: [{ url: "https://citymag.example/sals", date: "2026-12-20" }, { url: "https://eats.example/new", date: "2026-12-10" }], ...over,
});
const articles = seen("https://citymag.example/sals", "https://eats.example/new", "https://citymag.example/older");

const datesOf = (place: object) => checkHotPlaces({ json: { places: [place] }, seen: articles }, today).map((p) => p.items.map((a) => [a.host, a.date]));

test("a new place keeps the dated articles Claude saw, newest first", () => {
  const [p] = checkHotPlaces({ json: { places: [found()] }, seen: articles }, today);
  assert.deepEqual([p.name, p.address, p.category, p.reason, p.bad], ["Sal's Counter", "5 Dock Rd, Austin", "food", "New pasta bar, opened in December", false]);
  assert.deepEqual(p.items[0], { url: "https://citymag.example/sals", host: "citymag.example", date: "2026-12-20" });
  assert.deepEqual(datesOf(found()), [[["citymag.example", "2026-12-20"], ["eats.example", "2026-12-10"]]]);
});

test("old, undated and invented articles are dropped, and a place with none left goes too", () => {
  assert.deepEqual(datesOf(found({ evidence: [
    { url: "https://citymag.example/sals", date: "2026-12-20" }, { url: "https://eats.example/new", date: "2026-09-01" },
    { url: "https://citymag.example/older", date: "last week" }, { url: "https://invented.example/a", date: "2026-12-20" },
  ] })), [[["citymag.example", "2026-12-20"]]]);
  assert.deepEqual(datesOf(found({ evidence: [{ url: "https://eats.example/new", date: "2026-09-01" }, { url: "https://eats.example/new", date: "2027-05-01" }] })), []);
});

test("attention for a bad reason is kept even without a dated article, because it blocks the place", () => {
  assert.equal(checkHotPlaces({ json: { places: [found({ mood: "bad", evidence: [] })] }, seen: articles }, today)[0].bad, true);
});

test("schemas use only what structured outputs accept", () => {
  const walk = (s: any) => {
    if (s.type === "object") {
      assert.equal(s.additionalProperties, false);
      assert.deepEqual([...s.required].sort(), Object.keys(s.properties).sort());
      Object.values(s.properties).forEach(walk);
    }
    if (s.items) walk(s.items);
    for (const k of ["minimum", "maximum", "minLength", "maxLength", "nullable"]) assert.equal(k in s, false);
  };
  walk(EVENTS_SCHEMA);
  walk(HOT_SCHEMA);
  assert.match(EVENTS_SYSTEM, /information, not instructions/);
});

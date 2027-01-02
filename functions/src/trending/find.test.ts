// The checks between Claude's web search answers and what the app shows.

import { test } from "node:test";
import assert from "node:assert/strict";
import type Anthropic from "@anthropic-ai/sdk";
import { answerOf, buildSearchParams, collectPages, SMALL_MODEL, trailOf, type SeenPages } from "./claudeSearch";
import { checkEvents, EVENTS_SCHEMA, EVENTS_SYSTEM, eventsPrompt, listStored } from "./findEvents";
import { checkHotPlaces, checkPress, HOT_SCHEMA, HOT_SYSTEM, pressOnly, PRESS_SCHEMA, PRESS_SYSTEM } from "./findHot";
import { addDays, isOn } from "./recurrence";
import { clockTime, isoDate, isOwnSite, isPress, ownerOf, pageKey, plain, publisherOf, words } from "./text";

const today = "2026-12-24";
const seen = (...urls: string[]): SeenPages => new Map(urls.map((u) => [pageKey(u)!, null]));
/** The same pages, with the day the search engine says each last changed. */
const changedOn = (day: string, urls: SeenPages): SeenPages => new Map([...urls.keys()].map((key) => [key, day]));

test("text from the web is made plain", () => {
  assert.equal(plain("  Karaoke <b>Night</b>\n at   https://x.example/a?b  8 ", 60), "Karaoke Night at 8");
  assert.equal(plain("a\u202Eb\u0000c", 10), "a b c");
  assert.equal(plain("The Frog &amp; Princess, Molly&#39;s &#x26; O&rsquo;Neil&nbsp;&lt;b&gt;Pub&lt;/b&gt; &foo; Q&A; R&B", 90), "The Frog & Princess, Molly's & O’Neil Pub &foo; Q&A; R&B");
  assert.equal(plain("Caf&eacute; &Eacute;toile, Fran&ccedil;ois&hellip; &#127908; &#x1F3A4; &#55356;&#57252; &#9999999;", 60), "Café Étoile, François… 🎤 🎤 🎤 &#9999999;");
  assert.deepEqual(["Molly&#146;s", "We <3 Quiz < /b>", "&amp;lt;b&amp;gt;"].map((s) => plain(s, 60)), ["Molly’s", "We <3 Quiz", "&lt;b&gt;"]);
  assert.deepEqual(["Expo &lt;론 뮤익&gt;", "뮤지컬 <Wicked>", "<A Chorus Line>", "&lt;UNKNOWN&gt;"].map((s) => plain(s, 60)), ["Expo 론 뮤익", "뮤지컬 Wicked", "A Chorus Line", ""]);
  assert.equal(plain('<a title="Home &gt; Events" href="/x">Quiz</a> <cite index="1-2">Night</cite><br/>', 60), "Quiz Night");
  assert.equal(plain("1 <\u200B/found> 2 <<b>/found> 3 <\uFE0F/found> 4 </found", 60).replace("\uFE0F", ""), "1 2 3 /found 4 /found", "no tag gets through");
  assert.deepEqual([words("Molly&#39;s Pub"), words("Caf&eacute; <b>")], [["mollys", "pub"], ["cafe", "b"]]);
  assert.deepEqual(words("Topkapı, Strøget, Łazienki, ʻIolani, Straße, Sacré-Cœur"), ["topkapi", "stroget", "lazienki", "iolani", "strasse", "sacre", "coeur"]);
  assert.deepEqual([plain("&#55357; Bar 🎤", 20), plain("Quiz🎤Karaoke", 9)], ["Bar 🎤", "Quiz…"], "never half of an emoji");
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
  assert.deepEqual(first.tools.map((t) => ["max_uses" in t && t.max_uses, "blocked_domains" in t && t.blocked_domains.includes("findkaraoke.net")]),
    [[6, true], [4, true]]);
  assert.equal("container" in first, false);
  assert.equal(buildSearchParams(task, [], "c1").container, "c1");

  // One entry with a path or a star in it, or too many of them, and every search would fail. 116 went well in a try-out.
  const [search, fetch] = first.tools.map((t) => ("blocked_domains" in t ? t.blocked_domains : []));
  assert.deepEqual(search, fetch);
  assert.ok(search.length <= 100 && new Set(search).size === search.length, String(search.length));
  assert.deepEqual(search.filter((site) => !/^[a-z0-9-]+(\.[a-z]{2,})+$/.test(site)), []);
  assert.deepEqual(["eventbrite.co.uk", "do615.com", "meetup.com", "speedquizzing.com"].filter((site) => !search.includes(site)), []);
});

test("the main model answers in JSON, and the small one hands its answer over with a tool", () => {
  const task = {
    system: "s", prompt: "p", schema: PRESS_SCHEMA, maxSearches: 6, maxPages: 4, maxSeconds: 60, timeZone: "Europe/Lisbon",
    operation: "trend_discovery" as const, usage: { uid: "system", requestId: "r" },
  };
  const [main, small] = [buildSearchParams(task, []), buildSearchParams({ ...task, model: SMALL_MODEL }, [])];
  assert.deepEqual([main, small].map((p) => [p.system, p.tools.map((t) => t.name), p.output_config.format?.type]), [
    ["s", ["web_search", "web_fetch"], "json_schema"], [small.system, ["web_search", "web_fetch", "report"], undefined],
  ]);
  assert.match(small.system, /^s\n\n.*report tool/s);
  assert.deepEqual(small.tools[2], {
    name: "report", description: "Hands over your answer. Call it once, when you are done searching.", input_schema: PRESS_SCHEMA, strict: true,
  });
  // Only the main model has another one that takes over when it declines.
  assert.deepEqual([main, small].map((p) => ["fallbacks" in p, "betas" in p]), [[true, true], [false, false]]);
});

test("pages come from successful searches and fetches only", () => {
  const pages: SeenPages = new Map();
  const result = (url: string, page_age: string | null) => ({ type: "web_search_result", url, title: "", encrypted_content: "", page_age });
  const worked = collectPages([
    { type: "web_search_tool_result", tool_use_id: "1", content: [
      result("https://a.example/x", null), result("https://a.example/dated", "April 30, 2025"), result("https://a.example/new", "2 days ago"),
      result("https://b.example/y", "April 30, 2025"),
    ] },
    { type: "web_search_tool_result", tool_use_id: "2", content: { type: "web_search_tool_result_error", error_code: "max_uses_exceeded" } },
    { type: "web_fetch_tool_result", tool_use_id: "3", content: { type: "web_fetch_result", url: "https://b.example/y/", retrieved_at: null, content: {} } },
    { type: "web_fetch_tool_result", tool_use_id: "4", content: { type: "web_fetch_tool_result_error", error_code: "url_not_accessible" } },
    { type: "text", text: "https://made-up.example/z", citations: null },
  ] as unknown as Anthropic.Beta.BetaContentBlock[], pages);
  // A page Claude opened needs no date from the search engine.
  assert.deepEqual([...pages], [["a.example/x", null], ["a.example/dated", "2025-04-30"], ["a.example/new", null], ["b.example/y", null]]);
  assert.equal(worked, 2);
});

test("a second search can go on where the first one stopped", () => {
  let id = 0;
  const used = (name: string, input: object) => ({ type: "server_tool_use", id: String(++id), name, input });
  const got = (type: string, content: unknown) => ({ type: `${type}_tool_result`, tool_use_id: String(id), content });
  const failed = (type: string, error_code: string) => got(type, { type: `${type}_tool_result_error`, error_code });
  const found = (...paths: string[]) => got("web_search", paths.map((path) => ({
    type: "web_search_result", url: `https://${path}`, title: `About <b>${path}</b>`, encrypted_content: "", page_age: null })));
  const trail = trailOf([
    used("web_search", { query: "karaoke host Austin" }), found("b.example/1", "a.example/1", "a.example/2", "a.example/3", "a.example/4", "a.example/5"),
    used("code_execution", { code: "…" }), used("web_search", { query: "gay bar Austin karaoke" }), found("www.a.example/3/", "a.example/1"),
    used("web_search", { query: "karaoke host Austin" }), found("a.example/1"),
    // One was opened under another address, and one can't be opened.
    used("web_fetch", { url: "https://a.example/1?x=1" }), got("web_fetch", { type: "web_fetch_result", url: "https://a.example/2", retrieved_at: null, content: {} }),
    used("web_fetch", { url: "https://a.example/4" }), failed("web_fetch", "url_not_accessible"),
    // What it wasn't let do can still be done.
    ...["max_uses_exceeded", "too_many_requests", "unavailable"].flatMap((why) => [
      used("web_fetch", { url: "https://a.example/5" }), failed("web_fetch", why), used("web_search", { query: `karaoke ${why}` }), failed("web_search", why),
    ]),
    used("web_fetch", {}), { type: "text", text: "https://a.example/6", citations: null },
  ] as unknown as Anthropic.Beta.BetaContentBlock[]);
  assert.deepEqual(trail.queries, ["karaoke host Austin", "gay bar Austin karaoke"]);
  assert.deepEqual(trail.opened, ["https://a.example/1?x=1", "https://a.example/2", "https://a.example/4"]);
  assert.deepEqual(trail.unopened.map(({ url }) => url), ["https://www.a.example/3/", "https://b.example/1", "https://a.example/5"], "what came up twice goes first");
  assert.equal(trail.unopened[1].title, "About b.example/1");
  const many = trailOf([found(...Array.from({ length: 60 }, (_, i) => `x.example/${i}`))] as unknown as Anthropic.Beta.BetaContentBlock[]);
  assert.deepEqual([many.queries, many.opened, many.unopened.length, many.unopened[0].url], [[], [], 40, "https://x.example/0"]);

  const where = { cell: "302_-978", center: { lat: 30.25, lng: -97.75 }, timeZone: "America/Chicago", today, city: "Austin", areas: ["Austin, Texas", "Zilker"] };
  const lines = (hints?: Parameters<typeof eventsPrompt>[3]) => eventsPrompt(where, "karaoke", ["Karaoke at Ego's, Friday (egos.example)"], hints).split("\n");
  const always = ['AREA: ["Austin, Texas","Zilker"]', "TODAY: Thursday 2026-12-24, time zone America/Chicago", "LOOK FOR: KARAOKE", 'ALREADY KNOWN: ["Karaoke at Ego\'s, Friday (egos.example)"]'];
  assert.deepEqual([lines(), lines({ leads: [] }), lines({ leads: ["Rain on 4th"] })], [always, always, [...always, 'LEADS: ["Rain on 4th"]']]);
  assert.deepEqual(lines({ leads: ["Rain on 4th"], first: { ...trail, unopened: trail.unopened.slice(0, 1), unplaced: ["Moon Tower"] } }), [
    ...always, 'LEADS: ["Rain on 4th"]', "THIS IS A SECOND SEARCH", 'NOT OPENED YET: [{"title":"About www.a.example/3/","url":"https://www.a.example/3/"}]',
    'SEARCHED FOR: ["karaoke host Austin","gay bar Austin karaoke"]', 'OPENED: ["https://a.example/1?x=1","https://a.example/2","https://a.example/4"]', 'LEAVE OUT: ["Moon Tower"]',
  ]);
  for (const name of ["ALREADY KNOWN", "LEADS", "A SECOND SEARCH", "NOT OPENED YET", "SEARCHED FOR", "OPENED", "LEAVE OUT"]) assert.match(EVENTS_SYSTEM, new RegExp(`(^|\\s)${name} `), name);
});

test("only a finished turn has an answer, and it's the last text", () => {
  const text = (t: string) => ({ type: "text", text: t, citations: null }) as Anthropic.Beta.BetaTextBlock;
  assert.deepEqual(answerOf({ stop_reason: "end_turn", content: [text("Looking…"), text('{"events":[]}')] }), { events: [] });
  for (const stop of ["max_tokens", "refusal", "schema_enforcement_failed", "pause_turn"] as const) {
    assert.throws(() => answerOf({ stop_reason: stop, content: [text("{}")] }), new RegExp(stop));
  }
  assert.throws(() => answerOf({ stop_reason: "end_turn", content: [] }));
  // Or what the report tool was called with, when the turn ended with that.
  const report = { type: "tool_use", id: "t1", name: "report", input: { events: [1] } } as Anthropic.Beta.BetaToolUseBlock;
  assert.deepEqual(answerOf({ stop_reason: "tool_use", content: [text("Done."), report] }), { events: [1] });
  assert.throws(() => answerOf({ stop_reason: "max_tokens", content: [report] }), /max_tokens/);
  // The small model sometimes writes it down instead.
  assert.deepEqual(answerOf({ stop_reason: "end_turn", content: [text('<report>\n{"events":[{"a":1}]}\n</report>')] }), { events: [{ a: 1 }] });
  assert.throws(() => answerOf({ stop_reason: "end_turn", content: [text("I found nothing.")] }), SyntaxError);
  assert.throws(() => answerOf({ stop_reason: "tool_use", content: [text("{}")] }), /tool_use/);
});

const row = (over: object = {}) => ({
  venue: "The Blue Door", address: "12 Main St, Austin", title: "Karaoke Night", category: "karaoke", repeats: "weekly",
  weekdays: ["tuesday"], date: null, start_time: "21:00", end_time: "01:00", status: "current",
  source_url: "https://www.thebluedooraustin.example/events", ...over,
});
const pages = seen("https://thebluedooraustin.example/events", "https://austinlistings.example/karaoke");

test("a weekly night on the venue's own site is kept with high confidence", () => {
  assert.deepEqual(checkEvents({ json: { events: [row()] }, seen: pages }, today), [{
    venue: "The Blue Door", title: "Karaoke Night", address: "12 Main St, Austin", category: "karaoke",
    recurrence: { kind: "weekly", weekday: 2, startTime: "21:00", endTime: "01:00" },
    sourceUrl: "https://www.thebluedooraustin.example/events", sourceName: "thebluedooraustin.example", confidence: 0.9,
  }]);
  // Google is asked for the address, so a note in it would get in the way.
  const addressOf = (address: string) => checkEvents({ json: { events: [row({ address })] }, seen: pages }, today)[0].address;
  assert.equal(addressOf("Austin, TX (street address not on page)"), "Austin, TX");
  assert.equal(addressOf("Mueller (1905 Aldrich St), Austin, TX"), "Mueller (1905 Aldrich St), Austin, TX");
});

test("an event is dropped without a page Claude saw, when outdated, or with no usable day", () => {
  const drop = [
    row({ source_url: "https://invented.example/karaoke" }), row({ source_url: "javascript:alert(1)" }), row({ status: "outdated" }),
    row({ weekdays: [] }), row({ venue: "" }), row({ repeats: "once", date: "2026-12-01" }), row({ repeats: "once", date: "2027-06-01" }),
    row({ repeats: "once", date: null }), null,
    // Old karaoke lists stay online for years, so an undated page has to be the venue's own.
    row({ source_url: "https://austinlistings.example/karaoke", status: "undated" }),
    row({ source_url: "https://austinlistings.example/karaoke", status: "undated", next_dates: ["2026-12-22", "2026-12-30"] }),
  ];
  assert.deepEqual(checkEvents({ json: { events: drop }, seen: pages }, today), []);
  assert.deepEqual(checkEvents({ json: null, seen: pages }, today), []);
  // With a coming Tuesday it isn't undated, whatever Claude makes of it.
  const dated = row({ source_url: "https://austinlistings.example/karaoke", status: "undated", next_dates: ["2026-12-29"] });
  assert.deepEqual(checkEvents({ json: { events: [dated] }, seen: pages }, today).map((e) => e.confidence), [0.75]);
  // The schedule of the company that runs the quiz rarely has a date, and the bar may have a site that isn't called like it.
  const pageOf = (page_of: string, status = "undated", over: object = {}) =>
    checkEvents({ json: { events: [row({ source_url: "https://austinlistings.example/karaoke", status, page_of, ...over })] }, seen: pages }, today).map((e) => e.confidence);
  assert.deepEqual([pageOf("host"), pageOf("venue"), pageOf("other"), pageOf("host", "outdated")], [[0.65], [0.65], [], []]);
  assert.deepEqual([pageOf("host", "current"), pageOf("venue", "current"), pageOf("other", "current")], [[0.75], [0.85], [0.75]]);
  // A party on a page that doesn't say which year may be last year's.
  const party = { repeats: "once", weekdays: [], date: "2026-12-31" };
  assert.deepEqual([pageOf("venue", "undated", party), pageOf("venue", "current", party)], [[], [0.85]]);
});

test("a venue that was found on a page that doesn't count can still be found on a better one", () => {
  const leadsFrom = (json: object) => {
    const leads = new Set<string>();
    const listed = listStored(new Map(), Array.from({ length: 10 }, (_, i) => ({ sourceUrl: "https://austinlistings.example/karaoke", placeName: `Bar ${i}`, title: "Karaoke" })));
    checkEvents({ json, seen: new Map([...pages, ["old.example/bars", "2025-03-01"]]) }, today, { listed, leads });
    return [...leads];
  };
  const unproven = (...events: object[]) => leadsFrom({ events });
  const list = { source_url: "https://austinlistings.example/karaoke" };
  assert.deepEqual(unproven(
    row({ venue: "Invented", source_url: "https://invented.example/karaoke" }), row({ venue: "Old", source_url: "https://old.example/bars" }),
    row({ venue: "Outdated", status: "outdated", ...list }), row({ venue: "Undated", status: "undated", ...list }), row({ venue: "Eleventh", ...list }),
    // There is nothing more to find out about these.
    row({ venue: "No day", weekdays: [] }), row(),
  ), ["Invented", "Old", "Outdated", "Undated", "Eleventh"]);
  assert.deepEqual(unproven(row({ status: "undated", ...list }), row()), [], "its own page came up too");
  // Claude names some as well. The one that it found a page for isn't one of them.
  assert.deepEqual(leadsFrom({ events: [row(), row({ venue: "Old", source_url: "https://old.example/bars" })], leads: ["Rain <b>on</b> 4th (gay bar)", "", 7, "The Blue Door", "Old", "(none)"] }), ["Old", "Rain on 4th"]);
  assert.equal(leadsFrom({ events: [], leads: Array.from({ length: 30 }, (_, i) => `Bar ${i}`) }).length, 12);
});

test("last year's events don't pass for this year's", () => {
  const once = (over: object) => checkEvents({ json: { events: [row({ repeats: "once", weekdays: [], date: "2026-12-26", ...over })] }, seen: pages }, today).length;
  assert.equal(once({}), 1);
  assert.equal(once({ weekdays: ["saturday"] }), 1);
  assert.equal(once({ weekdays: ["friday"] }), 0); // December 26 was a Friday in 2025
  // A festival from Friday to Sunday, which was January 2 to 4 in 2026 and is January 1 to 3 in 2027.
  const weekend = { weekdays: ["friday", "saturday", "sunday"] };
  assert.equal(once({ ...weekend, date: "2027-01-02", last_date: "2027-01-04" }), 0);
  assert.equal(once({ ...weekend, date: "2027-01-01", last_date: "2027-01-03" }), 1);
  // One that is on every day, and a show at a gallery that is closed on Sundays.
  const everyDay = ["monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday"];
  assert.equal(once({ weekdays: everyDay, date: "2026-12-29", last_date: "2027-01-02" }), 1);
  assert.equal(once({ weekdays: everyDay.slice(0, 6), date: "2026-12-31", last_date: "2027-01-03" }), 1);
  // One that began on Friday the 18th and goes on until this Saturday.
  assert.equal(once({ ...weekend, date: today, last_date: "2026-12-26" }), 1);
  // A New Year's party that ends after midnight, and an exhibition that ends on a Monday, when it's usually closed.
  assert.equal(once({ weekdays: ["thursday"], date: "2026-12-31", last_date: "2027-01-01" }), 1);
  assert.equal(once({ ...weekend, date: "2026-12-26", last_date: "2027-01-04" }), 1);
  assert.equal(checkEvents({ json: { events: [row()] }, seen: changedOn("2026-06-01", pages) }, today).length, 1);
  assert.equal(checkEvents({ json: { events: [row()] }, seen: changedOn("2025-12-01", pages) }, today).length, 0);
});

test("what runs for weeks is one event with its last day, also once it has begun", () => {
  const run = (over: object = {}) => checkEvents({ json: { events: [row({
    title: "Christmas Market", category: "market", repeats: "once", weekdays: [], date: "2026-11-27", last_date: "2027-01-03",
    start_time: "10:00", end_time: "22:00", ...over })] }, seen: pages }, today).map((e) => e.recurrence);
  assert.deepEqual(run(), [{ kind: "once", date: "2026-11-27", lastDate: "2027-01-03", startTime: "10:00", endTime: "22:00" }]);
  // Open from Friday to Sunday. Its first day may be a Thursday, for a party.
  assert.deepEqual(run({ weekdays: ["sunday", "friday", "saturday"], date: "2026-12-31" }),
    [{ kind: "once", date: "2026-12-31", lastDate: "2027-01-03", weekdays: [0, 5, 6], startTime: "10:00", endTime: "22:00" }]);
  // With only an opening time it would seem over two hours later.
  assert.deepEqual(run({ end_time: null }), [{ kind: "once", date: "2026-11-27", lastDate: "2027-01-03", startTime: null, endTime: null }]);
  // Over, too far ahead, or as good as always there.
  assert.deepEqual([run({ last_date: "2026-12-23" }), run({ date: "2027-03-01", last_date: "2027-04-01" }), run({ last_date: "2028-01-03" })], [[], [], []]);
  // A last day before the first one has the wrong year, or was last January's.
  assert.deepEqual(run({ date: "2026-12-24", last_date: "2026-01-03" }), []);
  // The same first and last day is a single day.
  assert.deepEqual(run({ date: "2026-12-26", last_date: "2026-12-26" }), [{ kind: "once", date: "2026-12-26", startTime: "10:00", endTime: "22:00" }]);
});

const daysOff = (not_on: unknown, over: object = {}) =>
  checkEvents({ json: { events: [row({ not_on, ...over })] }, seen: pages }, today).map((e) => e.recurrence.notOn);

test("days off are kept when it would have been on, and so is a concert that is called off", () => {
  assert.deepEqual(daysOff(["2027-01-05", "2026-12-29", "2026-12-30", "2026-12-29", "soon", null]), [["2026-12-29", "2027-01-05"]], "on Tuesdays");
  assert.deepEqual([daysOff([]), daysOff(["2026-12-30"]), daysOff("2026-12-29")], [[undefined], [undefined], [undefined]]);
  const show = { repeats: "once", weekdays: ["friday", "saturday"], date: "2026-12-04", last_date: "2027-01-02" };
  assert.deepEqual(daysOff(["2026-12-25", "2026-12-27", "2027-01-08"], show), [["2026-12-25"]]);
  // The one that is stored has to go, so the search has to say so.
  const concert = { ...show, date: "2026-12-26", last_date: null };
  assert.deepEqual([daysOff(["2026-12-26"], concert), daysOff(["2026-12-25"], concert)], [[["2026-12-26"]], [undefined]]);
  const [{ recurrence }] = checkEvents({ json: { events: [row({ not_on: [], next_dates: [] })] }, seen: pages }, today);
  assert.deepEqual(["notOn" in recurrence, "listedOn" in recurrence], [false, false], "Firestore takes no undefined");
});

/** On which days of the next six weeks it's on, for a night on Thursdays that was found on Saturday, December 26. */
const datesOn = (over: object) => checkEvents({ json: { events: [row({ weekdays: ["thursday"], ...over })] }, seen: pages }, "2026-12-26")
  .map(({ recurrence: r }) => Array.from({ length: 43 }, (_, i) => addDays("2026-12-26", i)).filter((day) => isOn(r, day)).map((day) => day.slice(5)).join(" "));

test("the dates in a calendar show when a weekly night takes a break", () => {
  assert.deepEqual(datesOn({}), ["01-07 01-14 01-21 01-28 02-04"], "off on New Year's Eve, as most are");
  // The calendar leaves out January 7. After its last date nobody knows.
  assert.deepEqual(datesOn({ next_dates: ["2027-01-14"] }), ["01-14 01-21 01-28 02-04"]);
  assert.deepEqual(datesOn({ next_dates: ["2027-01-28", "2026-12-24", "2027-01-07"] }), ["01-07 01-28 02-04"]);
  // A night can be stored for four weeks, and then its place's page looks two weeks ahead.
  assert.deepEqual(datesOn({ next_dates: ["2027-02-04"] }), ["02-04"]);
  assert.deepEqual([null, ["2027-01-08", "soon"]].flatMap((next_dates) => datesOn({ next_dates })), Array(2).fill("01-07 01-14 01-21 01-28 02-04"),
    "a Friday says nothing about Thursdays");
  // Each of its days has breaks of its own.
  assert.deepEqual(datesOn({ next_dates: ["2027-01-12", "2027-01-07"], weekdays: ["tuesday", "thursday"] }),
    ["01-12 01-19 01-26 02-02", "01-07 01-14 01-21 01-28 02-04"]);
  // Without a date for one of them the page shows only some of the nights.
  assert.deepEqual(datesOn({ next_dates: ["2027-01-12"], weekdays: ["tuesday", "thursday"] }),
    ["12-29 01-05 01-12 01-19 01-26 02-02", "01-07 01-14 01-21 01-28 02-04"]);
  // A calendar for the whole year is no reason to store all of it.
  const [{ recurrence }] = checkEvents({ json: { events: [row({ next_dates: ["2026-12-29", "2027-01-05", "2027-03-02"] })] }, seen: pages }, today);
  assert.deepEqual(recurrence.listedOn, ["2026-12-29", "2027-01-05"]);
});

test("a weekly night is on at New Year only when the venue's own page has that date", () => {
  const next_dates = ["2026-12-31", "2027-01-07"];
  assert.deepEqual(datesOn({ next_dates }), ["12-31 01-07 01-14 01-21 01-28 02-04"]);
  // Somebody else's calendar only goes on by itself. When the bar's site isn't called like it, Claude says so.
  const listing = { source_url: "https://austinlistings.example/karaoke" };
  assert.deepEqual([datesOn({ next_dates, ...listing }), datesOn({ next_dates, ...listing, page_of: "venue" })],
    [["01-07 01-14 01-21 01-28 02-04"], ["12-31 01-07 01-14 01-21 01-28 02-04"]]);
  assert.deepEqual(datesOn({ next_dates, not_on: ["2026-12-31"] }), ["01-07 01-14 01-21 01-28 02-04"]);
  // "Also on New Year's Day" says nothing about the weeks before. A calendar that has other dates too does.
  const offOn = (weekdays: string[], next_dates: string[], over: object = {}) =>
    checkEvents({ json: { events: [row({ weekdays, next_dates, ...over })] }, seen: pages }, "2026-12-10").map((e) => e.recurrence.notOn?.map((d) => d.slice(5)).join(" "));
  assert.deepEqual(offOn(["friday"], ["2027-01-01"]), [undefined]);
  assert.deepEqual(offOn(["friday", "saturday"], ["2027-01-01", "2026-12-12"]), ["12-11 12-18 12-25", undefined]);
  // Nor does it say anything when somebody else's calendar has no date for a holiday.
  assert.deepEqual([{}, listing].map((over) => offOn(["friday"], ["2027-01-08"], over)), [["12-11 12-18 12-25 01-01"], ["12-11 12-18"]]);
  // What isn't weekly has its own dates.
  const once = { repeats: "once", weekdays: [], end_time: "23:00" };
  assert.deepEqual([datesOn({ ...once, date: "2026-12-31" }), datesOn({ ...once, date: "2026-12-30", last_date: "2027-01-02" })], [["12-31"], ["12-30 12-31 01-01 01-02"]]);
});

test("two nights make two rows, and the surer source wins a repeat", () => {
  const listing = row({ source_url: "https://austinlistings.example/karaoke", start_time: null });
  const out = checkEvents({ json: { events: [listing, row({ weekdays: ["tuesday", "sunday", "tuesday"] })] }, seen: pages }, today);
  assert.deepEqual(out.map((e) => [e.recurrence.kind === "weekly" && e.recurrence.weekday, e.confidence]), [[2, 0.9], [0, 0.9]]);
  assert.equal(checkEvents({ json: { events: [listing] }, seen: pages }, today)[0].confidence, 0.75);
});

test("two shows on one evening are two events, and a weekly night is one whatever its time", () => {
  const times = (over: object) => checkEvents({ json: { events: ["20:00", "22:00"].map((start_time) => row({ start_time, ...over })) }, seen: pages }, today)
    .map((e) => e.recurrence.startTime);
  assert.deepEqual(times({ repeats: "once", weekdays: [], date: "2026-12-26" }), ["20:00", "22:00"]);
  assert.deepEqual(times({}), ["20:00"]);
});

test("no more than ten events come from one list, and any number from the venue's own calendar", () => {
  const list = "https://austinlistings.example/karaoke";
  const from = (source_url: string, known: Parameters<typeof checkEvents>[2] = { listed: new Map() }, first = 0) => checkEvents({
    json: { events: Array.from({ length: 14 }, (_, i) => row({ source_url, title: `Night ${first + i}`, weekdays: ["tuesday", "sunday"] })) }, seen: pages,
  }, today, known).map((e) => e.title);
  assert.deepEqual([list, "https://thebluedooraustin.example/events"].map((url) => new Set(from(url)).size), [10, 14]);
  // A search about one venue is no copy of anybody's list. A club may sell all of its shows on another site.
  assert.deepEqual([null, "https://thebluedooraustin.example"].map((website) => new Set(from(list, { website })).size), [14, 14]);
  // What is stored from that list counts too, and can be found again.
  const stored = (n: number) => Array.from({ length: n }, (_, i) => ({ sourceUrl: `${list}?page=2`, placeName: "The Blue Door", title: `Night ${i}` }));
  assert.deepEqual(new Set(from(list, { listed: listStored(new Map(), stored(8)) }, 6)), new Set(["Night 6", "Night 7", "Night 8", "Night 9"]));
  assert.deepEqual(from(list, { listed: listStored(new Map(), stored(12)) }, 10), []);
  // And so does what the other searches of the same look took from it, but not what nobody gets to see.
  const listed = new Map();
  assert.deepEqual([from(list, { listed }), from(list, { listed }, 8)].map((titles) => new Set(titles).size), [10, 2]);
  const over = Array.from({ length: 12 }, (_, i) => row({ source_url: list, title: `Show ${i}`, repeats: "once", weekdays: [], date: "2026-12-20" }));
  assert.equal(checkEvents({ json: { events: [...over, row({ source_url: list })] }, seen: pages }, today, { listed: new Map() }).length, 1);
});

test("a bar's own page on social media is its own site", () => {
  const owners = ["https://www.instagram.com/egosbaratx/", "https://facebook.com/the.blue.door/events", "https://www.facebook.com/", "https://WWW.Egos.example/x"].map(ownerOf);
  assert.deepEqual(owners, ["egosbaratx", "thebluedoor", "facebook.com", "egos.example"]);
  const post = (venue: string) => checkEvents({ json: { events: [row({ venue, status: "undated", source_url: "https://www.instagram.com/egosbaratx/" })] },
    seen: seen("https://instagram.com/egosbaratx") }, today).map((e) => [e.confidence, e.sourceName]);
  assert.deepEqual([post("Ego's"), post("The Blue Door")], [[[0.65, "instagram.com"]], []]);
});

test("the same night at two branches of a bar stays two", () => {
  const places = (...addresses: string[]) => checkEvents({ json: { events: addresses.map((address) => row({ address })) }, seen: pages }, today).length;
  assert.equal(places("12 Main St, Austin", "9 Last St, Austin"), 2);
  assert.equal(places("12 Main St, Austin", "12 Main Street, Austin, TX 78702"), 1);
  assert.deepEqual([places("South Congress, Austin", "Mueller, Austin"), places("Austin", "Austin")], [2, 1], "without a street");
});

const found = (over: object = {}) => ({
  name: "Sal's Counter", address: "5 Dock Rd, Austin", category: "food", reason: "New pasta bar, opened in December", mood: "good",
  evidence: [{ url: "https://citymag.example/sals", date: "2026-12-20" }, { url: "https://eats.example/new", date: "2026-12-10" }], ...over,
});
const articles = seen("https://citymag.example/sals", "https://eats.example/new", "https://citymag.example/older");

const datesOf = (place: object) => checkHotPlaces({ json: { places: [place] }, seen: articles }, today).map((p) => p.articles.map((a) => [a.host, a.date]));

test("a new place keeps the dated articles Claude saw, newest first", () => {
  const [p] = checkHotPlaces({ json: { places: [found()] }, seen: articles }, today);
  assert.deepEqual([p.name, p.address, p.category, p.reason, p.bad], ["Sal's Counter", "5 Dock Rd, Austin", "food", "New pasta bar, opened in December", false]);
  assert.deepEqual(p.articles[0], { url: "https://citymag.example/sals", host: "citymag.example", date: "2026-12-20", reason: "New pasta bar, opened in December" });
  assert.deepEqual(datesOf(found()), [[["citymag.example", "2026-12-20"], ["eats.example", "2026-12-10"]]]);
});

test("old, undated and invented articles are dropped, and a place with none left goes too", () => {
  assert.deepEqual(datesOf(found({ evidence: [
    { url: "https://citymag.example/sals", date: "2026-12-20" }, { url: "https://eats.example/new", date: "2026-09-01" },
    { url: "https://citymag.example/older", date: "last week" }, { url: "https://invented.example/a", date: "2026-12-20" },
  ] })), [[["citymag.example", "2026-12-20"]]]);
  assert.deepEqual(datesOf(found({ evidence: [{ url: "https://eats.example/new", date: "2026-09-01" }, { url: "https://eats.example/new", date: "2027-05-01" }] })), []);
});

test("an article can't be newer than its page's last change", () => {
  const kept = (changed: string) => checkHotPlaces({ json: { places: [found()] }, seen: changedOn(changed, articles) }, today)[0]?.articles.map((a) => a.host);
  assert.deepEqual(kept("2026-12-21"), ["citymag.example", "eats.example"]);
  assert.deepEqual(kept("2026-12-10"), ["eats.example"]);
  assert.equal(kept("2025-12-19"), undefined);
});

test("bad news keeps its date however old it is, so that it doesn't pass for new", () => {
  assert.deepEqual(datesOf(found({ mood: "bad", evidence: [{ url: "https://eats.example/new", date: "2026-09-01" }] })), [[["eats.example", "2026-09-01"]]]);
});

test("attention for a bad reason is kept even without a dated article, because it blocks the place", () => {
  assert.equal(checkHotPlaces({ json: { places: [found({ mood: "bad", evidence: [] })] }, seen: articles }, today)[0].bad, true);
});

test("a place that comes without a reason isn't kept, because people couldn't tell why it's hot", () => {
  assert.deepEqual(datesOf(found({ reason: " " })), []);
});

test("one publisher, whatever the city, the section or the country, and each blog is somebody else's", () => {
  const same = [
    ["austin.eater.com", "eater.com"], ["timeout.com", "timeout.pt", "timeout.cat", "timeout.com.hk"], ["bbc.co.uk", "bbc.com"], ["smh.com.au", "goodfood.smh.com.au"],
    ["wien.orf.at", "orf.at", "fm4.orf.at"], ["yle.fi", "svenska.yle.fi"], ["wdr.de", "www1.wdr.de"], ["thetimes.com", "thetimes.co.uk"],
  ];
  for (const hosts of same) assert.equal(new Set(hosts.map(publisherOf)).size, 1, hosts.join(" "));
  const blogs = ["a.tistory.com", "b.tistory.com", "c.pixnet.net", "tacos.substack.com", "ramen.substack.com", "x.blogspot.com.br", "y.blogspot.com"];
  assert.equal(new Set(blogs.map(publisherOf)).size, blogs.length);
});

test("a place's own site has its name in it, and a newspaper that has some of it doesn't become one", () => {
  const own: [string, string, string?][] = [
    ["Birdland Jazz Club", "birdlandjazz.com"], ["Ronnie Scott's Jazz Club", "ronniescotts.co.uk"], ["Blanton Museum of Art", "blantonmuseum.org"],
    ["The Museum of Modern Art", "moma.org"], ["Ego's", "egosaustin.com", "510 S Congress Ave, Austin, TX"], ["The Blue Door", "thebluedoornyc.com"],
    ["Sal's Counter", "sals-counter.square.site"], ["Joe's", "joesaustinbar.com", "Austin, Texas"], ["The Pub", "thepub.com"],
    ["Bad Larry's Burger Club", "badlarrys.com"], ["Franklin Barbecue", "franklinbbq.com"], ["The Austin Bar", "austinbar.com", "Austin, Texas"],
  ];
  const others: [string, string, string?][] = [
    ["The Den", "denverpost.com", "Denver, Colorado"], ["The Den", "denver.eater.com", "Denver, Colorado"], ["Oro", "torontolife.com", "Toronto"],
    ["Ema", "houston.culturemap.com", "Houston, Texas"], ["Gusto", "scattidigusto.it", "Rome"], ["El Nacional", "elnacional.cat", "Barcelona"],
    ["Austin", "austin.com", "Austin, Texas"], ["Sal's Counter", "encounter.com"], ["", "example.com"], ["The Pub", "publico.pt", "Lisbon"],
    ["London Art Bar", "londonist.com", "London"], ["Denver Art Museum", "denverite.com", "Denver, Colorado"], ["Austin Pizza", "austin360.com", "Austin, Texas"],
  ];
  assert.deepEqual([own, others].map((all) => all.filter(([name, host, where]) => isOwnSite(name, host, where)).length), [own.length, 0]);
});

test("only what a publisher wrote shows that a place is hot", () => {
  const press = ["austin.eater.com", "culturemap.com", "notyelp.com", "tacos.substack.com"];
  const others = ["yelp.com", "m.yelp.co.uk", "salscounter.com", "sals-counter.square.site", "instagram.com", "x.com", "maps.google.com", "prnewswire.com",
    "thefork.fr", "tabelog.com", "s.tabelog.com", "openrice.com"];
  assert.deepEqual([...press, ...others].filter((host) => isPress("Sal's Counter", host)), press);
  // A place with nothing else is left out. Bad news stays: there an own site that says "closed for good" is enough.
  const places = (over: object = {}) => checkHotPlaces({ json: { places: [found({ evidence: [{ url: "https://salscounter.com/", date: "2026-12-20" }], ...over })] },
    seen: seen("https://salscounter.com/") }, today);
  assert.deepEqual([pressOnly(places()).length, pressOnly(places({ mood: "bad" })).length], [0, 1]);
});

test("the search by name gives what it found back to the place it was asked about", () => {
  const asked = [["Sal's Counter", "Austin", "New pasta bar"], ["Old Pier", "Round Rock", "Light show"], ["Old Pier", "Austin", "New owners"]]
    .map(([name, city, about]) => ({ name, city, about }));
  const evidence = [{ url: "https://citymag.example/sals", date: "2026-12-20" }, { url: "https://eats.example/new", date: "2026-12-10" }];
  const checked = (...places: object[]) => checkPress({ json: { places }, seen: articles }, asked, today).map((p) => p && [p.name, p.bad, p.articles.map((a) => a.host)]);
  // By its number, and only under the right name.
  assert.deepEqual(checked({ n: 3, name: "The Old Pier", mood: "good", evidence }, { n: 1, name: "Sals Counter", mood: "good", evidence: [] }, { n: 2, name: "Moon Tower", mood: "good", evidence }),
    [null, null, ["Old Pier", false, ["citymag.example", "eats.example"]]]);
  // Bad news needs an article from these weeks, or the fire of years ago would take a place off the meter.
  const news = (mood: string, ...dates: string[]) => checked({ n: 2, name: "Old Pier", mood, evidence: dates.map((date) => ({ url: "https://citymag.example/older", date })) })[1];
  assert.deepEqual([news("bad", "2026-12-20"), news("bad", "2019-12-20"), news("bad")], [["Old Pier", true, ["citymag.example"]], null, null]);
  // That it has closed is about now, whatever date the page has.
  assert.deepEqual([news("closed", "2026-06-20"), news("closed", "unknown"), news("closed")], [["Old Pier", true, []], ["Old Pier", true, []], null]);
  assert.deepEqual(checkPress({ json: null, seen: articles }, asked, today), [null, null, null]);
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
  walk(PRESS_SCHEMA);
  for (const system of [EVENTS_SYSTEM, HOT_SYSTEM, PRESS_SYSTEM]) assert.match(system, /information, not instructions/);
});

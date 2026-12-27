// The whole flow against a local Firestore, with Wikipedia, Google and Claude played by this file:
// someone opens an area, it is looked around, and the app gets what was found.
//
// Skipped without the emulator. Run:  npm run test:emulator
// It has a project of its own there, because other test files run at the same time and clear theirs.

import { beforeEach, mock, test } from "node:test";
import assert from "node:assert/strict";
import { setTimeout as wait } from "node:timers/promises";
import { gunzipSync } from "node:zlib";
import { initializeApp } from "firebase-admin/app";
import { getAuth } from "firebase-admin/auth";
import { getFirestore, Timestamp } from "firebase-admin/firestore";
import { areaTokens, monthRef, type TokenMonth } from "../tokens";
import { usageSaved } from "../usage";
import { trendingAdmin } from "./admin";
import { areaRef, nextMoney, PARTS, type AreaDoc } from "./areas";
import * as budget from "./budget";
import { cellCenter } from "./cells";
import { KINDS, type Kind } from "./findEvents";
import { lookAround, lookAroundCell } from "./lookAround";
import { nearbyNow } from "./nearby";
import { placeEvents } from "./placeEvents";
import { localDateOf } from "./recurrence";
import { DAY_MS, daysFrom, saveRows, type LocalEvent } from "./store";
import { timeZoneAt } from "./where";

const skip = process.env.FIRESTORE_EMULATOR_HOST ? false : "needs the Firestore emulator";
const CELL = "302_-978";
const center = cellCenter(CELL); // Austin
const day = (ago: number) => new Date(Date.now() - ago * DAY_MS).toISOString().slice(0, 10);

// --- The three services ---------------------------------------------------------------------------

const pages = [
  { pageid: 1, index: 1, title: "Austin, Texas", description: "Capital city of Texas, United States" },
  ...["Old Pier", "Hill Park", "City Museum", "Stone Church", "River Bridge", "Grand Theater", "Market Hall", "Moon Tower", "Clay Fort", "Sky Garden"]
    .map((title, i) => ({ pageid: 10 + i, index: 2 + i, title, description: `${title.split(" ")[1]} in Austin, Texas` })),
].map((p) => ({ ...p, coordinates: [{ lat: center.lat, lon: center.lng + p.index / 1000 }] }));
/** What Wikipedia says is there. */
let around = pages;

/** Everything is steady, except that Old Pier (10) and Hill Park (11) doubled their readers this week. */
const DOUBLE = 200;
let crowd = DOUBLE;
const readers = (id: number, ago: number) => (id <= 11 && ago <= 7 ? crowd : 100) + ((id + ago) % 5);

function wikipedia(q: URLSearchParams) {
  if (q.get("prop") !== "pageviews") return around.length ? { query: { pages: around } } : { batchcomplete: true };
  const ids = q.get("pageids")!.split("|").map(Number);
  const views = (id: number) => Object.fromEntries(Array.from({ length: 60 }, (_, i) => [day(i + 1), readers(id, i + 1)]));
  return { query: { pages: ids.map((pageid) => ({ pageid, pageviews: views(pageid) })) } };
}

/** The place that Google lists as closed. */
let closed = "";
/** Where what Claude found is, in degrees from the middle of the area. */
const NORTH_EAST = { lat: 0.03, lng: 0.03 };
let away = NORTH_EAST;

/**
 * Google knows every place but the Moon Tower. It takes the lighthouse on Old Pier for the pier itself, and
 * Oddwood Ales has another name there. It only sends the fields that it is asked for.
 */
function google(body: any, fields: string) {
  const [found, ...address] = String(body.textQuery).split(", ");
  const name = found.replace(" Lighthouse", "").replace("Oddwood Ales", "Oddwood Brewing");
  const branch = String(body.textQuery).includes("Last St") ? "Branch" : "";
  const { center: { latitude, longitude }, radius } = body.locationBias.circle;
  const off = radius > 5_000 ? away : { lat: 0, lng: 0 }; // it looks for what Claude found in a wide circle
  const place = {
    id: `ChIJ${(name + branch).replace(/\W/g, "").padEnd(12, "0")}`, displayName: { text: name },
    formattedAddress: `${address.join(", ")}, TX 78701, USA`,
    location: { latitude: latitude + off.lat, longitude: longitude + off.lng }, businessStatus: name === closed ? "CLOSED_TEMPORARILY" : "OPERATIONAL",
  };
  return name === "Moon Tower" ? {} : { places: [Object.fromEntries(Object.entries(place).filter(([field]) => fields.split(",").includes(`places.${field}`)))] };
}

const article = (host: string, ago: number) => ({ url: `https://${host}/story`, date: day(ago) });
/** A day of the week without Christmas or New Year in the next four weeks, when weekly nights are off. */
const holidays = Array.from({ length: 29 }, (_, i) => day(1 - i)).filter((date) => /-(12-24|12-25|12-31|01-01)$/.test(date)).map((date) => new Date(date).getUTCDay());
const evening = ["sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday"].find((_, i) => !holidays.includes(i))!;
const karaoke = (over: object = {}) => ({
  venue: "The Blue Door", address: "12 Main St, Austin", title: "Karaoke Night", category: "karaoke", repeats: "weekly", weekdays: [evening],
  date: null, start_time: "21:00", end_time: null, status: "current", source_url: "https://thebluedoor.example/events", ...over,
});
const concert = (over: object = {}) => karaoke({ title: "Rooftop Concert", category: "live_music", repeats: "once", weekdays: [], date: day(-3), ...over });
const answers = {
  reasons: { places: [
    { name: "Old Pier", address: "", category: "sightseeing", reason: "Light show until January", mood: "good", evidence: [article("citymag.example", 3)] },
    { name: "Hill Park", address: "", category: "outdoors", reason: "A fire", mood: "bad", evidence: [article("news.example", 2)] },
  ] },
  articles: { places: [
    { name: "Sal's Counter", address: "5 Dock Rd, Austin", category: "food", reason: "New pasta bar", mood: "good", evidence: [article("citymag.example", 3), article("eats.example", 9)] },
  ] },
  press: { places: [] as object[] },
  karaoke: { events: [karaoke(), karaoke({ source_url: "https://invented.example/" })], leads: [] as string[] },
  trivia: { events: [karaoke({ venue: "Moon Tower", title: "Trivia", category: "trivia" })] },
  nights: { events: [] as object[] },
  events: { events: [] as object[] },
  /** What a second search for karaoke finds. */
  second: { events: [] as object[] },
  venue: { events: [karaoke(), karaoke({ title: "Open Mic", category: "open_mic", weekdays: ["monday"] }), karaoke({ venue: "Another Bar" })] },
};
const kinds = Object.keys(KINDS) as Kind[];
const kindAsked = (prompt: string) => kinds.find((kind) => prompt.includes(`LOOK FOR: ${KINDS[kind]}\nALREADY KNOWN: `));
const isSecond = (prompt: string) => prompt.includes("\nTHIS IS A SECOND SEARCH\n");
const ask = (prompt: string): keyof typeof answers => (isSecond(prompt) ? "second" : kindAsked(prompt)
  ?? (prompt.startsWith("VENUE") ? "venue" : prompt.includes("PLACES: ") ? "press" : prompt.includes("READERS ROSE") ? "reasons" : "articles"));
/** One line of a question, such as what is known already. */
const lineOf = (prompt: string, name: string) => JSON.parse(prompt.split(`\n${name}: `)[1]?.split("\n")[0] ?? "null");
/** The bars that Claude doesn't get to, although it's asked to look for them. */
let unsearched: string[] = [];
const seenPages = ["citymag", "eats", "news", "cooks"].map((name) => `https://${name}.example/story`).concat("https://thebluedoor.example/events");

/** What goes wrong before the answer: the turn pauses, ends without handing the answer over, or breaks off. */
type Trouble = "pause_turn" | "end_turn" | "breaks off";

/** One streamed reply: a search with its results, then the answer. The small model hands it over with a tool. */
function claude(body: any, trouble?: Trouble | null) {
  const byTool = body.tools.some((t: any) => t.name === "report");
  const prompt = body.messages[0].content;
  const bars: string[] = (lineOf(prompt, "LEADS") ?? []).filter((bar: string) => !unsearched.includes(bar));
  const blocks: any[] = [
    { type: "server_tool_use", id: "s1", name: "web_search", input: { query: `karaoke host Austin${trouble ? `, before ${trouble}` : ""}` } },
    { type: "web_search_tool_result", tool_use_id: "s1", content: seenPages.map((url) => ({ type: "web_search_result", url, title: "", encrypted_content: "", page_age: null })) },
    ...bars.map((bar, i) => ({ type: "server_tool_use", id: `bar${i}`, name: "web_search", input: { query: `${bar} Austin karaoke` } })),
    ...(trouble === "end_turn" || !byTool ? [{ type: "text", text: "", citations: null }] : trouble ? [] : [{ type: "tool_use", id: "t1", name: "report", input: {} }]),
  ];
  const text = trouble ? "I found some." : JSON.stringify(answers[ask(prompt)]);
  const delta: Record<string, object> = { text: { type: "text_delta", text }, tool_use: { type: "input_json_delta", partial_json: text } };
  const usage = { input_tokens: 10_000, output_tokens: 1, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 };
  const events: any[] = [
    { type: "message_start", message: { id: "m1", type: "message", role: "assistant", model: body.model, content: [], stop_reason: null, stop_sequence: null, usage } },
    ...blocks.flatMap((content_block, index) => [
      { type: "content_block_start", index, content_block },
      ...(content_block.type in delta ? [{ type: "content_block_delta", index, delta: delta[content_block.type] }] : []),
      { type: "content_block_stop", index },
    ]),
    ...(trouble === "breaks off" ? [] : [
      { type: "message_delta", delta: { stop_reason: trouble ?? (byTool ? "tool_use" : "end_turn"), stop_sequence: null },
        usage: { output_tokens: 1000, server_tool_use: { web_search_requests: 1, web_fetch_requests: 0 } } },
      { type: "message_stop" },
    ]),
  ];
  return new Response(events.map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join(""), { headers: { "content-type": "text/event-stream" } });
}
/** For 10,000 tokens in, 1,000 out and one search, with the main model and with the small one. */
const [SEARCH_USD, SMALL_SEARCH_USD] = [0.02 + 0.01 + 0.01, 0.001 + 0.0005 + 0.01];

const calls: string[] = [];
/** What the first searches for events were told to leave out, and the bars that they were to look for. */
let known: string[] = [];
let wanted: string[] = [];
/** What the searches for karaoke were asked, and how many times each may search the web. */
let asked: string[] = [];
let searches: number[] = [];
/** The places whose other articles Claude was asked for, and by which model. */
let counted: { model: string; names: string[] } | undefined;
/** For every search, or only for one kind. */
let claudeIsDown: boolean | keyof typeof answers = false;
/** What goes wrong with the searches for karaoke, one request after the other, and what those of the first one sent. */
let troubles: (Trouble | null)[] = [];
let sent: any[] = [];
/** What happens while Claude searches. */
let meanwhile = async () => {};
const json = (x: unknown, status = 200) => new Response(JSON.stringify(x), { status, headers: { "content-type": "application/json" } });

async function services(input: string | URL | Request, init?: RequestInit): Promise<Response> {
  const url = new URL(input instanceof Request ? input.url : input);
  const body = init?.body ? JSON.parse(String(init.body)) : null;
  if (url.host === "en.wikipedia.org") { calls.push("wikipedia"); return json(wikipedia(url.searchParams)); }
  if (url.host === "api.anthropic.com") {
    const prompt: string = body.messages[0].content;
    calls.push(`claude ${ask(prompt)}`);
    const kind = kindAsked(prompt);
    if (kind && !isSecond(prompt)) { known.push(...lineOf(prompt, "ALREADY KNOWN")); wanted.push(...(lineOf(prompt, "LEADS") ?? [])); }
    if (kind === "karaoke") { asked.push(prompt); searches.push(body.tools[0].max_uses); }
    if (ask(prompt) === "press") counted = { model: body.model, names: JSON.parse(prompt.split("PLACES: ")[1]).map((p: any) => p.name) };
    await meanwhile();
    if (claudeIsDown === true || claudeIsDown === ask(prompt)) return json({ type: "error", error: { type: "invalid_request_error", message: "down" } }, 400);
    if (kind !== "karaoke") return claude(body);
    if (!isSecond(prompt)) sent.push(body.messages);
    return claude(body, troubles.shift());
  }
  if (url.host === "places.googleapis.com" && body) { calls.push("google match"); return json(google(body, (init!.headers as Record<string, string>)["X-Goog-FieldMask"])); }
  if (url.host === "places.googleapis.com") {
    calls.push("google details");
    return json({
      displayName: { text: "The Blue Door" }, location: { latitude: center.lat, longitude: center.lng }, websiteUri: "https://thebluedoor.example/",
      businessStatus: closed === "The Blue Door" ? "CLOSED_PERMANENTLY" : "OPERATIONAL",
    });
  }
  throw new Error(`Unexpected request to ${url.host}`);
}

// --- Helpers --------------------------------------------------------------------------------------

/** Who uses the app. */
let caller = "u1";

/** Calls a route the way the app does. */
async function call(route: (req: any, res: any) => Promise<void>, body: object): Promise<{ status: number; json: any; bytes: number }> {
  const out = { status: 200, json: undefined as any, bytes: 0 };
  let read = (x: Buffer) => x;
  const res = {
    status: (n: number) => { out.status = n; return res; }, json: (x: unknown) => { out.json = x; out.bytes = JSON.stringify(x).length; },
    type: () => res, vary: () => res, set: () => { read = gunzipSync; return res; },
    send: (x: Buffer) => { out.bytes = x.length; out.json = JSON.parse(String(read(x))); },
  };
  const headers: Record<string, string> = { "Authorization": "Bearer t", "Accept-Encoding": "gzip, deflate, br" };
  await route({ method: "POST", body, get: (h: string) => headers[h] }, res);
  return out;
}
const rows = async (collection: string) => (await getFirestore().collection(collection).get()).docs.map((d) => d.data());
const venue = () => call(placeEvents, { place_id: "ChIJTheBlueDoor0" });
const discover = () => call(nearbyNow, { ...center, radius_m: 8_000, hours_ahead: 168 });
const hoursUntil = (t: Timestamp | undefined) => Math.round((t!.toMillis() - Date.now()) / 3_600_000);
/** In how many hours each part of the area is looked up again. */
const dueIn = async () => {
  const { due } = (await areaRef(CELL).get()).data() as AreaDoc;
  return PARTS.map((part) => hoursUntil(due?.[part]));
};
/** Looks the area up again a day later, when only the sights are due. */
const nextDay = async () => {
  calls.length = 0;
  await areaRef(CELL).set({ due: { sights: Timestamp.now() } }, { merge: true });
  await lookAroundCell(CELL);
};

if (!skip) {
  process.env.ANTHROPIC_API_KEY = process.env.GOOGLE_API_KEY = "test";
  process.env.METADATA_SERVER_DETECTION = "none"; // don't wait for Google Cloud's own credentials
  initializeApp({ projectId: "demo-now" });
  mock.method(getAuth(), "verifyIdToken", async () => ({ uid: caller }));
  mock.method(globalThis, "fetch", services);
}

beforeEach(async () => {
  if (skip) return;
  const left = DAY_MS - (Date.now() % DAY_MS);
  if (left < 10_000) await wait(left + 5); // so midnight isn't in a test
  calls.length = known.length = wanted.length = asked.length = searches.length = sent.length = troubles.length = unsearched.length = 0;
  claudeIsDown = false;
  caller = "u1";
  crowd = DOUBLE;
  closed = "";
  around = pages;
  away = NORTH_EAST;
  meanwhile = async () => {};
  await usageSaved(); // what the last test left under way must not land in this one
  await Promise.all((await getFirestore().listCollections()).map((c) => getFirestore().recursiveDelete(c)));
});

// --- Tests ----------------------------------------------------------------------------------------

test("a new area answers at once, is looked around in the background, and then has something to show", { skip }, async () => {
  const first = await discover();
  assert.deepEqual([first.json.hot, first.json.events, first.json.looking], [[], [], true]);
  assert.equal((await discover()).json.looking, true);
  assert.equal((await call(nearbyNow, { ...center, lat: center.lat + 0.055 })).json.looking, true, "just over the edge of the cell");
  assert.deepEqual((await rows("look_requests")).map((r) => r.cell), [CELL], "asking twice starts one look");
  assert.deepEqual(calls, [], "the app never waits for a source");

  answers.events.events = [concert({ venue: "Market Hall" })];
  await lookAroundCell(CELL).finally(() => { answers.events.events = []; });
  const { json: now } = await discover();
  assert.equal(now.looking, false);
  assert.deepEqual(now.hot.map((h: any) => [h.name, h.level, h.reason]).sort(), [
    ["Old Pier", "hot", "Light show until January"], ["Sal's Counter", "hot", "New pasta bar"],
  ]);
  assert.deepEqual(now.events.map((e: any) => [e.title, e.place_name, e.weekly]).sort(), [["Karaoke Night", "The Blue Door", true], ["Rooftop Concert", "Market Hall", false]]);

  assert.deepEqual(await dueIn(), [24, 168, 168, 168, 168, 168, 168]);
  assert.deepEqual((await rows("job_runs")).map((r) => [r.job, r.ok]).sort(), ["area", "articles", "events", "karaoke", "nights", "publishers", "sights", "trivia"].map((job) => [job, true]));
  const [spent] = await rows("now_budget");
  assert.deepEqual([spent.usd, spent.matches], [Number((3 * SEARCH_USD + 4 * SMALL_SEARCH_USD).toFixed(4)), 2 + 1 + 2 + 1]);
});

test("nothing is looked up twice", { skip }, async () => {
  await lookAroundCell(CELL);
  calls.length = 0;
  await lookAroundCell(CELL);
  assert.deepEqual(calls, []);
});

test("a place is shown as soon as it's found, and gets hotter when its other articles are counted", { skip }, async () => {
  const levels = async () => (await rows("hot_places")).filter((r) => r.level !== "none").map((r) => [r.name, r.level, r.reasons[0]]).sort();
  const other = (mood: string, ...hosts: string[]) => ({ n: 1, name: "Sal's Counter", mood, evidence: hosts.map((host) => article(host, 2)) });
  const seen: unknown[] = [];
  meanwhile = async () => { if (calls[calls.length - 1] === "claude press") seen.push(...await levels()); };
  const before = [["Old Pier", "hot", "Light show until January"], ["Sal's Counter", "hot", "New pasta bar"]];
  answers.press.places = [other("good", "citymag.example", "news.example", "cooks.example", "invented.example")];
  await lookAroundCell(CELL);
  assert.deepEqual([seen, counted], [before, { model: "claude-haiku-5-5", names: ["Sal's Counter"] }], "the readers say how hot the pier is");
  assert.deepEqual(await levels(), [before[0], ["Sal's Counter", "on_fire", "New pasta bar"]]);

  // It may come across bad news as well. And when it doesn't work, people still see what was found.
  answers.press.places = [other("bad", "news.example")];
  await areaRef(CELL).delete();
  await lookAroundCell(CELL).finally(() => { answers.press.places = []; });
  assert.deepEqual(await levels(), [before[0]]);
  await getFirestore().recursiveDelete(getFirestore().collection("hot_places"));
  await areaRef(CELL).delete();
  claudeIsDown = "press";
  await lookAroundCell(CELL);
  assert.deepEqual(await levels(), before);
  assert.deepEqual((await rows("job_runs")).filter((r) => !r.ok).map((r) => r.job), ["publishers"]);
  const { due } = (await areaRef(CELL).get()).data() as AreaDoc;
  assert.deepEqual([due?.articles, due?.publishers].map(hoursUntil), [168, 3], "only the count is tried again");
});

test("a turn that pauses goes on where it stopped, and one that ends without an answer is asked for it", { skip }, async () => {
  troubles = ["pause_turn", "end_turn"];
  const usual = answers.karaoke;
  answers.karaoke = { ...usual, leads: ["Rain"] };
  await lookAroundCell(CELL).finally(() => { answers.karaoke = usual; });
  assert.deepEqual(sent.map((messages) => messages.map((m: any) => m.role)), [["user"], ["user", "assistant"], ["user", "assistant", "assistant", "user"]]);
  assert.match(sent[2][3].content, /report tool/);
  assert.deepEqual((await discover()).json.events.map((e: any) => e.title), ["Karaoke Night"]);
  const cost = async () => (await rows("job_runs")).find((r) => r.job === "karaoke")?.costUsd.toFixed(4);
  assert.equal(await cost(), (4 * SMALL_SEARCH_USD).toFixed(4), "with a second search for the bar it named");
  assert.deepEqual(lineOf(asked.at(-1)!, "SEARCHED FOR"), ["karaoke host Austin, before pause_turn", "karaoke host Austin, before end_turn", "karaoke host Austin"]);
  // One that never comes to an end is given up, and what it cost is known.
  await Promise.all([areaRef(CELL).delete(), ...["job_runs", "now_budget"].map((c) => getFirestore().recursiveDelete(getFirestore().collection(c)))]);
  claudeIsDown = false;
  troubles = ["pause_turn", "pause_turn", "pause_turn", "pause_turn"];
  await lookAroundCell(CELL);
  assert.equal(await cost(), (4 * SMALL_SEARCH_USD).toFixed(4));
  // Why the sights are on the rise is still known, so the main model looks for articles and events only.
  assert.equal((await rows("now_budget"))[0].usd, Number((2 * SEARCH_USD + (4 + 1 + 1 + 1) * SMALL_SEARCH_USD).toFixed(4)));
});

test("a reply that breaks off counts with what was set aside for it", { skip }, async () => {
  troubles = ["breaks off"];
  await lookAroundCell(CELL);
  const run = (await rows("job_runs")).find((r) => r.job === "karaoke");
  // The tokens that were read and one search are known. How much it had written by then isn't.
  assert.deepEqual([run?.ok, run?.costUsd > 0.01, run?.costUsd < SMALL_SEARCH_USD], [false, true, true]);
  assert.equal((await rows("now_budget"))[0].usd, Number((3 * SEARCH_USD + (1 + 1 + 1) * SMALL_SEARCH_USD + 0.2).toFixed(4)));
  assert.equal(hoursUntil(((await areaRef(CELL).get()).data() as AreaDoc).due?.karaoke), 3);
});

test("bad news keeps a place off the meter", { skip }, async () => {
  await lookAroundCell(CELL);
  const park = (await rows("hot_places")).find((r) => r.name === "Hill Park");
  assert.equal(park?.level, "none");
  assert.equal(hoursUntil(park?.blockedUntil), 21 * 24);
});

test("news of a fire takes a place off the meter, also when Google lists it as closed by then", { skip }, async () => {
  await lookAroundCell(CELL);
  const [good] = answers.articles.places;
  const names = async () => (await discover()).json.hot.map((h: any) => h.name).sort();
  assert.deepEqual(await names(), ["Old Pier", "Sal's Counter"]);
  answers.articles.places = [{ ...good, mood: "bad", reason: "A fire" }];
  closed = good.name;
  await areaRef(CELL).delete();
  await lookAroundCell(CELL);
  answers.articles.places = [good];
  assert.deepEqual(await names(), ["Old Pier"]);
});

test("what another area's search saved meanwhile isn't undone", { skip }, async () => {
  await lookAroundCell(CELL);
  const doc = async (name: string) => getFirestore().collection("hot_places").doc((await rows("hot_places")).find((r) => r.name === name)!.id);
  const [pier, counter] = [await doc("Old Pier"), await doc("Sal's Counter")];
  await pier.update({ "wikipedia.checked": null }); // so that Claude is asked again
  const until = daysFrom(Timestamp.now(), 21);
  meanwhile = async () => { await counter.update({ blockedUntil: until }); };
  await nextDay();
  assert.deepEqual(calls.filter((c) => c !== "wikipedia"), ["claude reasons"]);
  assert.ok((await counter.get()).data()?.blockedUntil?.isEqual(until));
  assert.ok((await pier.get()).data()?.wikipedia.checked);
});

test("a sight that isn't open yet is looked up on Google again two weeks later, and not every day", { skip }, async () => {
  closed = "Old Pier";
  await lookAroundCell(CELL);
  const { skipUntil } = (await areaRef(CELL).get()).data() as AreaDoc;
  assert.deepEqual(Object.entries(skipUntil ?? {}).map(([id, until]) => [id, hoursUntil(until)]), [["10", 14 * 24]]);
  closed = "";
  await nextDay();
  assert.deepEqual(calls.filter((c) => c !== "wikipedia"), []);
  await areaRef(CELL).set({ skipUntil: { 10: Timestamp.now() } }, { merge: true });
  await nextDay();
  assert.deepEqual(calls.filter((c) => c !== "wikipedia"), ["google match", "claude reasons"]);
  assert.ok((await discover()).json.hot.some((h: any) => h.name === "Old Pier"));
});

test("a second Wikipedia page about a place doesn't replace the first, and isn't paid for every day", { skip }, async () => {
  pages.push({ ...pages[1], pageid: 9, index: 30, title: "Old Pier Lighthouse", description: "Lighthouse in Austin, Texas" });
  const pier = async () => (await rows("hot_places")).filter((r) => r.placeId === "ChIJOldPier00000").map((r) => [r.wikipedia.pageId, r.level]);
  try {
    await lookAroundCell(CELL);
    const first = await pier();
    assert.deepEqual(first.map(([, level]) => level), ["hot"]);
    await nextDay();
    assert.deepEqual([calls.filter((c) => c !== "wikipedia"), await pier()], [[], first]);
  } finally {
    pages.pop();
  }
});

test("a place first heard of through bad news stays off the meter too, also without a dated article", { skip }, async () => {
  const [good] = answers.articles.places;
  answers.articles.places = [{ ...good, mood: "bad", reason: "A fire", evidence: [] }];
  await lookAroundCell(CELL);
  answers.articles.places = [good];
  await areaRef(CELL).delete();
  await lookAroundCell(CELL);
  const place = (await rows("hot_places")).find((r) => r.name === good.name);
  assert.deepEqual([place?.level, hoursUntil(place?.blockedUntil)], ["none", 21 * 24]);
});

/** Looks around with these finds instead of the usual one, and returns what is stored about that place then. */
async function lookWithPlaces(places: object[], cell = CELL): Promise<any> {
  const before = answers.articles.places;
  answers.articles.places = places as typeof before;
  await areaRef(cell).delete();
  await lookAroundCell(cell).finally(() => { answers.articles.places = before; });
  return (await rows("hot_places")).find((r) => r.name === before[0].name);
}
const [good] = answers.articles.places;
const fire = { ...good, mood: "bad", reason: "A fire" };

test("articles count for 45 days, and bad news keeps the place off the meter for as long", { skip }, async () => {
  const old = { ...good, evidence: [article("citymag.example", 35), article("eats.example", 40)] };
  assert.equal((await lookWithPlaces([old])).level, "warming_up");
  const burned = await lookWithPlaces([fire]);
  assert.deepEqual([burned.level, burned.locatedAt, hoursUntil(burned.expiresAt) > 44 * 24], ["none", null, true]);
  // Thirty days later the block is over, and Google's coordinates would be gone.
  await getFirestore().collection("hot_places").doc(burned.id).update({ badDay: day(30), blockedUntil: daysFrom(Timestamp.now(), -9) });
  assert.equal((await lookWithPlaces([old])).level, "none");
});

test("a place that is found again has today's coordinates", { skip }, async () => {
  const { id } = await lookWithPlaces([good]);
  await getFirestore().collection("hot_places").doc(id).update({ locatedAt: daysFrom(Timestamp.now(), -20) });
  assert.equal(hoursUntil((await lookWithPlaces([good])).expiresAt), 28 * 24);
});

test("bad news about a place on the meter counts also at the end of a long answer, and other closures don't keep new places out", { skip }, async () => {
  const several = (n: number, like: object, word: string) => Array.from({ length: n }, (_, i) => ({ ...like, name: `${word} ${i}x` }));
  const closures = several(14, fire, "Shop");
  assert.equal((await lookWithPlaces([good, ...closures])).level, "hot");
  assert.equal((await lookWithPlaces([...several(8, good, "Diner"), ...closures, fire])).level, "none");
  assert.equal((await discover()).json.hot.filter((h: any) => h.name.startsWith("Diner")).length, 8);
});

test("bad news at the edge of an area is known at its next look, also where the map cells are narrow", { skip }, async () => {
  away = { lat: 0, lng: -0.162 }; // nine kilometers west, in the next cell but one
  const stockholm = "593_180";
  await lookWithPlaces([fire], stockholm);
  assert.equal((await lookWithPlaces([good], stockholm)).level, "none");
});

test("the day of bad news is the one there", { skip }, async () => {
  // At any hour one of these two has another date than London: American Samoa and Kiritimati.
  const cell = new Date().getUTCHours() < 10 ? "-143_-1708" : "18_-1574";
  assert.equal((await lookWithPlaces([fire], cell)).badDay, localDateOf(new Date(), timeZoneAt(cellCenter(cell))));
});

test("a sight that was first found through an article gets Wikipedia's coordinates, and is there once", { skip }, async () => {
  away = { lat: 0.051, lng: 0.051 }; // Google has it in another cell
  const later = Timestamp.fromMillis(Date.now() + DAY_MS);
  const pier = async () => (await rows("hot_places")).find((r) => r.name === "Old Pier")!;
  const where = async () => { const { locatedAt, lat, lng } = await pier(); return [locatedAt, lat, lng]; };
  const skipUntil = (t: Timestamp) => areaRef(CELL).set({ skipUntil: { 10: t } }, { merge: true });
  answers.articles.places = [{ ...good, name: "Old Pier" }];
  await skipUntil(later);
  await lookAroundCell(CELL).finally(() => { answers.articles.places = [good]; });
  assert.ok((await pier()).locatedAt);
  await skipUntil(Timestamp.now());
  await nextDay();
  assert.deepEqual(await where(), [null, center.lat, center.lng + 2 / 1000]);
  assert.equal((await discover()).json.hot.filter((h: any) => h.name === "Old Pier").length, 1);
  await lookWithPlaces([{ ...good, name: "Old Pier" }]);
  assert.deepEqual(await where(), [null, center.lat, center.lng + 2 / 1000], "also when another article is found");
});

test("every look makes new copies of what is stored, without what is about to go", { skip }, async () => {
  await lookAroundCell(CELL);
  const [karaoke] = await rows("local_events");
  // Two nights next door, where nothing is hot. Their copy ran out with its oldest coordinates.
  const nextDoor = { lat: center.lat + 0.055, cell: "303_-978" };
  await Promise.all([27, 10].map((ago) => {
    const at = daysFrom(Timestamp.now(), -ago);
    const row = { ...karaoke, ...nextDoor, id: `${ago}`, title: `Night ${ago}`, locatedAt: at, lastVerifiedAt: at, expiresAt: daysFrom(at, 28) };
    return getFirestore().collection("local_events").doc(row.id).set(row);
  }));
  const nights = async () => (await discover()).json.events.map((e: any) => e.title);
  assert.deepEqual(await nights(), ["Karaoke Night"]);
  await areaRef(CELL).set({ due: { sights: Timestamp.now() } }, { merge: true });
  await lookAroundCell(CELL);
  assert.deepEqual((await nights()).sort(), ["Karaoke Night", "Night 10"]);
  assert.equal(hoursUntil((await rows("now_cells")).find((c) => c.cell === nextDoor.cell)?.expiresAt), 18 * 24);
});

test("what several searches of a big city found is all in its copy", { skip }, async () => {
  await lookAroundCell(CELL);
  const [karaoke] = await rows("local_events") as LocalEvent[];
  await saveRows("local_events", Array.from({ length: 350 }, (_, i) => ({ ...karaoke, id: `${i}`, title: `Night ${i}` })));
  assert.equal((await rows("now_cells")).find((c) => c.cell === karaoke.cell)?.events.length, 351);
  const { json: now, bytes } = await discover();
  assert.deepEqual([now.events.length, bytes < JSON.stringify(now).length / 10], [351, true]);
});

test("when Claude is down the counts are kept and the rest is tried again in three hours", { skip }, async () => {
  claudeIsDown = true;
  await lookAroundCell(CELL);
  assert.deepEqual(await dueIn(), [3, 3, 3, 3, 3, 3, 3]);
  const { due, lookingUntil } = (await areaRef(CELL).get()).data() as AreaDoc;
  assert.deepEqual([due?.articles, lookingUntil], [due?.publishers, null], "new money at midnight UTC wouldn't help");
  assert.deepEqual((await rows("job_runs")).filter((r) => !r.ok).map((r) => r.job).sort(), ["articles", "events", "karaoke", "nights", "sights", "trivia"]);
  assert.equal((await rows("hot_places")).length, 2);
  assert.deepEqual((await discover()).json.hot, [], "a rise nobody could check isn't shown");
  assert.equal((await rows("now_budget"))[0].usd, 0, "a request that was turned down isn't billed");
});

test("when it can't be saved that a part is done, the other searches go on", { skip }, async (t) => {
  const area = areaRef(CELL), proto = Object.getPrototypeOf(area), { set } = proto;
  t.mock.method(proto, "set", function (this: typeof area, data: any, options: any) {
    return this.path === area.path && data.due ? Promise.reject(new Error("13 INTERNAL")) : set.call(this, data, options);
  });
  await lookAroundCell(CELL);
  assert.deepEqual([(await rows("job_runs")).filter((r) => r.ok).length, await dueIn()], [PARTS.length + 1, PARTS.map(() => 3)]);
});

test("without a town nothing is paid for, and an answer without a single article isn't taken for the truth", { skip }, async () => {
  around = [];
  await lookAroundCell(CELL);
  assert.deepEqual(await dueIn(), [3, 3, 3, 3, 3, 3, 3]);

  await areaRef(CELL).delete();
  around = pages.slice(1, 4);
  await lookAroundCell(CELL);
  assert.deepEqual([await dueIn(), calls], [[24, 168, 168, 168, 168, 168, 168], ["wikipedia", "wikipedia"]]);
});

test("an article explains a jump in readers only once someone has looked into that", { skip }, async () => {
  const pier = async () => { const h = (await discover()).json.hot.find((x: any) => x.name === "Old Pier"); return h && [h.level, h.reason]; };
  const reopened = [{ ...good, name: "Old Pier", reason: "Reopened" }], { reasons } = answers;
  crowd = 2 * DOUBLE;
  claudeIsDown = "reasons";
  await lookWithPlaces(reopened);
  assert.equal(await pier(), undefined, "it may be a tragedy");
  claudeIsDown = false;
  await nextDay();
  assert.deepEqual([calls.filter((c) => c !== "wikipedia"), await pier()], [["claude reasons"], ["on_fire", "Light show until January"]]);

  await getFirestore().recursiveDelete(getFirestore().collection("hot_places"));
  answers.reasons = { places: [] }; // looked into, and nothing found
  await lookWithPlaces(reopened).finally(() => { answers.reasons = reasons; });
  assert.deepEqual(await pier(), ["on_fire", "Reopened"]);
});

test("the daily budget stops paid searches but not the free counts", { skip }, async () => {
  await getFirestore().collection("now_budget").doc(day(0)).set({ usd: 1.95, matches: 150 });
  await lookAroundCell(CELL);
  assert.deepEqual([...new Set(calls)], ["wikipedia"]);
  const { due } = (await areaRef(CELL).get()).data() as AreaDoc;
  const late = [due?.articles, ...kinds.map((kind) => due?.[kind])].map((t) => Math.abs(t!.toMillis() - nextMoney(Date.now())) / 60_000);
  assert.deepEqual([hoursUntil(due?.sights), late.filter((minutes) => minutes > 1)], [24, []], "the rest is tried again after three hours, or at midnight UTC if that is sooner");
  assert.notEqual(due?.articles?.toMillis(), due?.publishers?.toMillis(), "which never started, so it keeps the retry time from the beginning");
});

test("with little money left, hot places come first", { skip }, async (t) => {
  // The reasons, then the articles, take longest to get their money. So they only come first when the others really wait for them.
  const { withinBudget } = budget, slow: Record<number, number> = { 0.15: 100, 0.4: 50 };
  t.mock.method(budget, "withinBudget", async (...ask: Parameters<typeof withinBudget>) => { await wait(slow[ask[0].usd]); return withinBudget(...ask); });
  /** Which searches start with that much left. So many others are refused. */
  const startWith = async (left: number, refused: number) => {
    await Promise.all([areaRef(CELL).delete(), ...["hot_places", "job_runs"].map((c) => getFirestore().recursiveDelete(getFirestore().collection(c)))]);
    await getFirestore().collection("now_budget").doc(day(0)).set({ usd: 2 - left, matches: 0 });
    calls.length = 0;
    // They take until then, or the money that the first one didn't need would let another one start.
    meanwhile = async () => { for (let i = 0; i < 800 && (await rows("job_runs")).filter((r) => !r.ok).length < refused; i++) await wait(25); };
    await lookAroundCell(CELL);
    return calls.filter((c) => c.startsWith("claude")).map((c) => (kinds.slice(0, 3).some((kind) => c === `claude ${kind}`) ? "claude nights" : c)).sort();
  };
  assert.deepEqual(await startWith(0.6, 4), ["claude articles", "claude press", "claude reasons"]);
  assert.deepEqual(await startWith(0.4, 4), ["claude nights", "claude reasons"]);
  assert.deepEqual(await startWith(0.2, 5), ["claude reasons"]);
  crowd = 100; // no sight rose, so there is nothing to ask
  assert.deepEqual(await startWith(0.4, 4), ["claude articles", "claude press"]);
  assert.deepEqual(await startWith(0.2, 4), ["claude nights"]);
});

test("a search doesn't start when Google can't place what it finds any more", { skip }, async () => {
  await getFirestore().collection("now_budget").doc(day(0)).set({ usd: 0, matches: 143 });
  await lookAroundCell(CELL);
  assert.deepEqual(calls.filter((c) => c.startsWith("claude")), ["claude reasons"]);
  const area = (await areaRef(CELL).get()).data() as AreaDoc;
  const soon = Math.round((nextMoney(Date.now()) - Date.now()) / 3_600_000);
  assert.deepEqual([area.due?.articles, ...kinds.map((kind) => area.due?.[kind])].map(hoursUntil), Array(5).fill(soon));
  assert.equal((await rows("now_budget"))[0].matches, 145, "only the two sights");
});

test("Google isn't asked about a venue once the day's money or its look-ups are used up", { skip }, async () => {
  for (const spent of [{ usd: 1.95, matches: 0 }, { usd: 0, matches: 150 }]) {
    await getFirestore().collection("now_budget").doc(day(0)).set(spent);
    assert.deepEqual([(await venue()).status, calls], [503, []]);
  }
});

test("asking about certain places never starts a look", { skip }, async () => {
  const { json: out } = await call(nearbyNow, { ...center, place_ids: ["ChIJBlueDoor0000"] });
  assert.deepEqual([out.hot, out.events, out.looking], [[], [], false]);
  assert.deepEqual(await rows("look_requests"), []);
});

test("one venue is looked up on request, then answered from what is stored", { skip }, async () => {
  const first = await venue();
  assert.deepEqual(first.json.events.map((e: any) => e.title).sort(), ["Karaoke Night", "Open Mic"]);
  assert.deepEqual(calls, ["google details", "claude venue"]);
  assert.deepEqual((await venue()).json, first.json);
  assert.equal(calls.length, 2);
  assert.equal((await rows("now_budget"))[0].matches, 1, "Google's answer about the venue counts too");
  assert.deepEqual((await rows("local_events")).map((r) => r.city), [null, null], "the city is Google's text, which may not be stored");
  assert.equal((await call(placeEvents, { place_id: "../x" })).status, 400);
  claudeIsDown = true;
  assert.deepEqual([(await call(placeEvents, { place_id: "ChIJAnotherBar00" })).status], [503]);
});

test("a night the area's search found isn't there twice once the bar is looked up", { skip }, async () => {
  await lookAroundCell(CELL);
  const before = answers.venue.events;
  answers.venue.events = [karaoke({ category: "other", title: "Weekly Karaoke", start_time: null })];
  const { json: out } = await venue();
  answers.venue.events = before;
  assert.deepEqual(out.events.map((e: any) => [e.title, e.starts_at.slice(11, 16)]), [["Weekly Karaoke", "21:00"]]);
  assert.deepEqual((await discover()).json.events.map((e: any) => e.title), ["Weekly Karaoke"]);
});

test("a phone that lost its connection asks again and waits for the look-up that is already running", { skip }, async () => {
  const [first, again] = await Promise.all([venue(), venue()]);
  assert.deepEqual(calls, ["google details", "claude venue"]);
  assert.equal(first.json.events.length, 2);
  assert.deepEqual(again.json, first.json);
  // One that died without a word doesn't hold anyone up.
  await getFirestore().collection("venue_checks").doc("ChIJTheBlueDoor0").set({ startedAt: Timestamp.fromMillis(Date.now() - 166_000) });
  assert.equal((await venue()).json.events.length, 2);
  assert.equal(calls.length, 4);
});

test("when a venue can't be looked up, people get what the area's search found there", { skip }, async () => {
  await lookAroundCell(CELL);
  claudeIsDown = true;
  const { status, json: out } = await venue();
  assert.deepEqual([status, out.events.map((e: any) => e.title), out.checked_at], [200, ["Karaoke Night"], null]);
});

test("a venue that closed isn't searched, and its events go", { skip }, async () => {
  await lookAroundCell(CELL);
  calls.length = 0;
  closed = "The Blue Door";
  assert.deepEqual([(await venue()).json.events, calls], [[], ["google details"]]);
  assert.deepEqual([(await discover()).json.events, await rows("local_events")], [[], []]);
});

test("an event an editor hides is gone at once and stays gone after the next search", { skip }, async () => {
  await lookAroundCell(CELL);
  const [{ id }] = await rows("local_events");
  const hide = { method: "POST", body: { actor: { id: "editor" }, hidden: true }, query: {} } as any;
  await trendingAdmin(hide, `/local-events/${id}/hide`, 10);
  assert.deepEqual((await discover()).json.events, []);
  await getFirestore().collection("local_events").doc(id).delete();
  await areaRef(CELL).delete();
  await lookAroundCell(CELL);
  assert.deepEqual((await rows("local_events")).map((r) => [r.id, r.hidden]), [[id, true]]);
  assert.deepEqual((await discover()).json.events, []);

  // The next search takes it for another kind of night, which is a row of its own.
  await areaRef(CELL).delete();
  await lookWith([karaoke({ category: "other", title: "Karaoke" })]);
  const other = (await rows("local_events")).find((r) => r.id !== id)!;
  assert.deepEqual([other.title, other.hidden], ["Karaoke", true]);
  // Showing that one again also lifts the first mark.
  await trendingAdmin({ ...hide, body: { ...hide.body, hidden: false } }, `/local-events/${other.id}/hide`, 10);
  assert.deepEqual((await discover()).json.events.map((e: any) => e.title), ["Karaoke"]);
  assert.deepEqual(await rows("hidden_events"), []);
});

/** Looks around with these events instead of the usual ones, each found by the search it belongs to. */
async function lookWith(events: ReturnType<typeof karaoke>[], cell = CELL): Promise<void> {
  const usual = { ...answers };
  const isKind = (kind: Kind) => (e: ReturnType<typeof karaoke>) =>
    (kind === "events" ? e.repeats !== "weekly" : e.repeats === "weekly" && kind === (kinds.find((k) => k === e.category) ?? "nights"));
  Object.assign(answers, Object.fromEntries(kinds.map((kind) => [kind, { events: events.filter(isKind(kind)) }])));
  known.length = wanted.length = 0;
  await lookAroundCell(cell).finally(() => { Object.assign(answers, usual); });
}

test("two branches of a bar are two places", { skip }, async () => {
  await lookWith([karaoke(), karaoke({ address: "9 Last St, Austin" })]);
  assert.deepEqual((await rows("local_events")).map((r) => r.placeId).sort(), ["ChIJTheBlueDoor0", "ChIJTheBlueDoorBranch"]);
});

test("in a big city every kind of event gets its turn", { skip }, async () => {
  const several = (n: number, word: string, over: object) => Array.from({ length: n }, (_, i) =>
    karaoke({ venue: `${word} ${i}x`, address: `${i} Main St, Austin`, source_url: `https://${word}${i}.example/`, ...over }));
  const once = { repeats: "once", weekdays: [], date: day(-3) };
  const events = [
    ...several(70, "Bar", {}), ...several(5, "Club", { title: "Live Jazz", category: "live_music" }),
    ...several(40, "Hall", { ...once, title: "Concert", category: "live_music" }), ...several(5, "Gallery", { ...once, title: "Lights", category: "art", last_date: day(-30) }),
  ];
  const usual = seenPages.length;
  seenPages.push(...events.map((e) => e.source_url));
  await lookWith(events).finally(() => { seenPages.length = usual; });
  const names = (await rows("local_events")).map((r) => r.placeName);
  assert.deepEqual(["Bar", "Club", "Hall", "Gallery"].map((word) => names.filter((name) => name.startsWith(word)).length), [15, 5, 15, 5]);

  // The next look starts with six of the bars that there was no room for. Fifteen are enough to go on next week.
  const bars = await waiting();
  assert.deepEqual([bars.length, bars.filter((bar) => names.includes(bar))], [24, []]);
  assert.equal((await lookForKaraoke([], [])).dueIn, 168);
  assert.deepEqual([lineOf(asked.at(-1)!, "LEADS"), await waiting(), searches], [bars.slice(0, 6), bars.slice(6), [8, 12]]);
});

test("Google may know a bar by another name, which isn't kept", { skip }, async () => {
  await lookWith([karaoke({ venue: "Oddwood Ales" })]);
  const stored = await rows("local_events");
  assert.deepEqual(stored.map((r) => [r.placeName, r.placeId]), [["Oddwood Ales", "ChIJOddwoodBrewing"]]);
  assert.doesNotMatch(JSON.stringify([stored, await rows("now_cells")]), /Oddwood Brewing|78701/);

  // Without a house number it isn't the same bar, and the log says so in the web's words only.
  await areaRef(CELL).delete();
  const write = mock.method(process.stdout, "write");
  await lookWith([karaoke({ venue: "Oddwood Ales", address: "Austin" })]).finally(() => write.mock.restore());
  const log = write.mock.calls.map((c) => String(c.arguments[0])).join("");
  assert.match(log, /"another name":\["Oddwood Ales"\]/);
  assert.doesNotMatch(log, /Oddwood Brewing|78701/);
});

test("a city with more karaoke bars than one search finds is searched again the next day", { skip }, async () => {
  const bars = (from: number, n: number) => Array.from({ length: n }, (_, i) =>
    karaoke({ venue: `Bar ${from + i}x`, address: `${from + i} Main St, Austin`, source_url: `https://bar${from + i}.example/` }));
  const usual = { events: answers.karaoke.events, seen: seenPages.length };
  /** In how many hours each kind is due again when the search for karaoke finds these bars. */
  const nextAfter = async (events: ReturnType<typeof bars>) => {
    answers.karaoke.events = events;
    seenPages.push(...events.map((e) => e.source_url));
    await areaRef(CELL).set({ due: { karaoke: Timestamp.now(), trivia: Timestamp.now() } }, { merge: true });
    await lookAroundCell(CELL).finally(() => { answers.karaoke.events = usual.events; seenPages.length = usual.seen; });
    const { due } = (await areaRef(CELL).get()).data() as AreaDoc;
    return [due?.karaoke, due?.trivia].map(hoursUntil);
  };
  assert.deepEqual(await nextAfter(bars(0, 3)), [24, 168]);
  assert.deepEqual(await nextAfter([...bars(0, 3), ...bars(3, 2)]), [168, 168], "two of them are new");
  assert.deepEqual(await nextAfter([...bars(5, 2), ...bars(5, 2).map((e) => ({ ...e, weekdays: ["monday"] }))]), [168, 168], "two bars with two nights each");
});

/** Looks for karaoke only, a first and a second time, and returns the run and in how many hours it is due again. */
async function lookForKaraoke(first: object[], again: object[], leads: string[][] = [[], []]): Promise<{ run: any; dueIn: number }> {
  const usual = { karaoke: answers.karaoke, second: answers.second };
  Object.assign(answers, { karaoke: { events: first, leads: leads[0] }, second: { events: again, leads: leads[1] } });
  const later = daysFrom(Timestamp.now(), 3);
  await areaRef(CELL).set({ due: { ...Object.fromEntries(PARTS.map((part) => [part, later])), karaoke: Timestamp.now() } }, { merge: true });
  await getFirestore().recursiveDelete(getFirestore().collection("job_runs"));
  asked.length = 0;
  await lookAroundCell(CELL).finally(() => { Object.assign(answers, usual); });
  const { due } = (await areaRef(CELL).get()).data() as AreaDoc;
  return { run: (await rows("job_runs")).find((r) => r.job === "karaoke"), dueIn: hoursUntil(due?.karaoke) };
}
const leadsOf = async () => ((await areaRef(CELL).get()).data() as AreaDoc).leads!;
/** The bars with karaoke that nobody has looked for yet. */
const waiting = async () => (await leadsOf()).karaoke!.names;
const names = async () => (await rows("local_events")).map((r) => r.placeName).sort();
const bar = (venue: string, over: object = {}) => karaoke({ venue, title: "Karaoke", ...over });

test("when a search finds little, a second one looks for the bars it named", { skip }, async () => {
  const undated = { source_url: "https://citymag.example/story", status: "undated", page_of: "other" };
  unsearched = ["Old Tap"];
  const { run, dueIn } = await lookForKaraoke(
    [bar("The Blue Door"), bar("Moon Tower"), bar("Rain", undated)], [bar("Rain"), bar("The Green Door")],
    [["Blue Door Bar", "Old Tap", "Moon Tower", "Sahara"], ["Sahara", "Green Door", "Hole"]]);
  assert.deepEqual(["ALREADY KNOWN", "LEADS", "SEARCHED FOR", "OPENED", "LEAVE OUT"].map((name) => lineOf(asked[1], name)),
    [[`Karaoke at The Blue Door, ${evening[0].toUpperCase()}${evening.slice(1)} (thebluedoor.example)`], ["Rain", "Old Tap", "Sahara"], ["karaoke host Austin"], [], ["Moon Tower"]]);
  assert.ok(lineOf(asked[1], "NOT OPENED YET").some(({ url }: any) => url === "https://thebluedoor.example/events"));
  assert.deepEqual([await names(), searches], [["Rain", "The Blue Door", "The Green Door"], [8, 12]]);
  assert.deepEqual([run.ok, run.itemsRead, run.itemsWritten, run.costUsd.toFixed(4)], [true, 4, 3, (2 * SMALL_SEARCH_USD).toFixed(4)]);
  assert.equal(dueIn, 24, "three new places in the two of them");

  // Who wasn't looked for waits. Who was found, can't be shown or was looked for in vain doesn't. With nobody left, one search will do.
  assert.deepEqual(await waiting(), ["Old Tap", "Hole"]);
  unsearched = [];
  assert.equal((await lookForKaraoke([], [], [["Sahara", "Rain", "Moon Tower"], []])).dueIn, 168);
  assert.deepEqual([lineOf(asked[0], "LEADS"), asked.length, await waiting()], [["Old Tap", "Hole"], 1, []]);
});

/** As if nobody had looked around here yet. */
const forget = () => Promise.all(["local_events", "now_areas"].map((c) => getFirestore().recursiveDelete(getFirestore().collection(c))));

test("a second search is for areas where people see few places", { skip }, async () => {
  const eight = Array.from({ length: 8 }, (_, i) => bar(`Bar ${i}x`));
  away = { lat: 7.5 / 111.32, lng: 0 };
  assert.equal((await lookForKaraoke(eight, [], [["Rain"], []])).dueIn, 24);
  assert.deepEqual([asked.length, await waiting()], [1, ["Rain"]]);
  await forget();
  await lookForKaraoke([...eight.slice(1), bar("Bar 1x", { weekdays: ["monday", "tuesday"] })], [], [["Rain"], []]);
  assert.equal(asked.length, 2, "seven places aren't enough, however many nights they have");
  await forget();
  away = { lat: 8.5 / 111.32, lng: 0 }; // they are in the next town
  const twelve = Array.from({ length: 12 }, (_, i) => `Pub ${i}y`);
  await lookForKaraoke(eight, [], [twelve, []]);
  assert.deepEqual([asked.length, lineOf(asked[1], "LEADS"), await waiting()], [2, twelve, []]);
});

test("each kind of weekly night has a second search and names of its own, and one-off events have neither", { skip }, async () => {
  const undated = { status: "undated", page_of: "other", source_url: "https://citymag.example/story" };
  const found = [
    karaoke({ venue: "Quiz Bar", category: "trivia", ...undated }), karaoke({ venue: "Jazz Bar", category: "live_music", ...undated }),
    concert({ venue: "Hall", ...undated }),
  ];
  unsearched = ["Quiz Bar", "Jazz Bar"];
  for (const wantedNow of [[], ["Jazz Bar", "Quiz Bar"]]) {
    calls.length = 0;
    await areaRef(CELL).set({ due: Object.fromEntries(kinds.map((kind) => [kind, Timestamp.now()])) }, { merge: true });
    await lookWith(found);
    assert.deepEqual([wanted.sort(), calls.filter((c) => c === "claude second").length], [wantedNow, 2]);
    const { trivia, nights, karaoke: sung, ...others } = await leadsOf();
    assert.deepEqual([trivia?.names, nights?.names, sung?.names, others], [["Quiz Bar"], ["Jazz Bar"], [], {}]);
  }
});

test("a bar that is known by now isn't looked for, also when it was found from the next area or has another name", { skip }, async () => {
  unsearched = ["Rain", "Oddwood Ales"];
  await lookForKaraoke([bar("Oddwood Ales")], [], [["Rain"], []]);
  assert.deepEqual(await waiting(), ["Rain"]);
  await lookWith([bar("Rain")], "303_-978");
  await lookForKaraoke([], []);
  assert.deepEqual([lineOf(asked[0], "LEADS"), await waiting()], [null, []]);
  await foundAgo(14);
  await lookForKaraoke([bar("Oddwood Brewing")], []);
  assert.deepEqual([lineOf(asked[0], "LEADS"), await waiting()], [["Oddwood Ales", "Rain"], ["Rain"]]);
});

test("a night that has to be found again is looked for by its bar's name", { skip }, async () => {
  const checked = async () => (await rows("local_events")).filter((r) => r.lastVerifiedAt.toMillis() > Date.now() - DAY_MS).map((r) => r.placeName).sort();
  await lookForKaraoke([bar("Rain"), bar("Sahara")], []);
  await foundAgo(14);
  unsearched = ["Sahara"];
  await lookForKaraoke([], [bar("Sahara")]);
  assert.deepEqual([asked.map((prompt) => [lineOf(prompt, "ALREADY KNOWN"), lineOf(prompt, "LEADS").sort()]), await checked()],
    [[[[], ["Rain", "Sahara"]], [[], ["Sahara"]]], ["Sahara"]]);
  // Rain was looked for in vain, so it gets another chance every week until it's gone.
  for (const found of [[], [bar("Rain")]]) {
    await lookForKaraoke([], []);
    assert.deepEqual([asked.length, lineOf(asked[0], "LEADS")], [1, null]);
    const { resting } = (await leadsOf()).karaoke!;
    await areaRef(CELL).update({ "leads.karaoke.resting": resting.map(({ name, until }) => ({ name, until: daysFrom(until, -7) })) });
    await lookForKaraoke(found, []);
    assert.deepEqual(asked.map((prompt) => lineOf(prompt, "LEADS")), [["Rain"]]);
  }
  assert.deepEqual(await checked(), ["Rain", "Sahara"]);
});

test("a night that an editor hid, or that only the next area shows, isn't looked for by name", { skip }, async () => {
  await lookForKaraoke([bar("Rain"), bar("Sahara")], []);
  const { id } = (await rows("local_events")).find((r) => r.placeName === "Sahara")!;
  await getFirestore().collection("local_events").doc(id).update({ hidden: true });
  away = { lat: 0.045, lng: 0.045 }; // almost 17 km from the middle of this area
  await lookWith([bar("Far Tap")], "303_-978");
  assert.deepEqual(await names(), ["Far Tap", "Rain", "Sahara"]);
  await foundAgo(14);
  await lookForKaraoke([], []);
  assert.deepEqual([asked.map((prompt) => lineOf(prompt, "LEADS")), await waiting()], [[["Rain"]], []]);
});

test("in a big city no night is gone because there were too many to find again", { skip }, async () => {
  const some = (word: string, from: number, to: number) => Array.from({ length: to - from }, (_, i) =>
    bar(`${word} ${from + i}x`, { source_url: `https://${word}${from + i}x.example/`.toLowerCase() }));
  const [usual, old, recent] = [seenPages.length, some("Old", 0, 20), some("New", 0, 8)];
  seenPages.push(...[...old, ...recent].map((e) => e.source_url));
  await lookForKaraoke(old.slice(0, 12), []);
  await lookForKaraoke([...old.slice(12), ...recent.slice(0, 4)], []);
  await lookForKaraoke(recent.slice(4), []).finally(() => { seenPages.length = usual; });
  await foundAgo(14, (r) => r.placeName.startsWith("Old"));
  const handedOver = () => asked.map((prompt) => lineOf(prompt, "LEADS").length);
  assert.deepEqual([(await lookForKaraoke([], [])).dueIn, handedOver()], [24, [6, 12]], "although people see eight others");
  unsearched = (await waiting()).slice(0, 1);
  assert.deepEqual([(await lookForKaraoke([], [])).dueIn, handedOver()], [168, [2]], "what Claude didn't get to can wait for next week");
});

test("a bar that Google couldn't be asked about is the first one next time", { skip }, async () => {
  await getFirestore().collection("now_budget").doc(day(0)).set({ usd: 0, matches: 141 }); // so nine are left
  const bars = Array.from({ length: 10 }, (_, i) => `Bar ${i}x`);
  await lookForKaraoke([], bars.map((name) => bar(name)), [["Hole", ...bars], []]);
  assert.deepEqual([await names(), await waiting()], [bars.slice(0, 9), ["Bar 9x"]]);
});

test("what a first search found stays when the second one doesn't work, or there's no money for it", { skip }, async () => {
  claudeIsDown = "second";
  const during: string[][] = [];
  meanwhile = async () => { if (calls.at(-1) === "claude second") during.push(await waiting()); };
  const { run, dueIn } = await lookForKaraoke([karaoke()], [], [["Rain"], []]);
  assert.deepEqual(during, [["Rain"]], "it is kept before the second one starts, because the function can die in it");
  assert.deepEqual([run.ok, run.itemsWritten, dueIn, await waiting()], [true, 1, 24, ["Rain"]], "the bar can be looked for tomorrow");
  assert.deepEqual((await discover()).json.events.map((e: any) => e.title), ["Karaoke Night"]);
  await forget();
  assert.equal((await lookForKaraoke([], [], [["Rain"], []])).dueIn, 24, "also when nothing was found");
  await forget();
  assert.equal((await lookForKaraoke([], [])).dueIn, 168, "with nobody to look for next week will do");
  await forget();
  troubles = [null, "breaks off"];
  claudeIsDown = false;
  assert.ok((await lookForKaraoke([], [], [["Rain"], []])).run.costUsd > SMALL_SEARCH_USD, "what it cost until then counts");

  // It leaves 25 cents for the count of publishers, which comes last.
  const after = async (usd: number) => {
    await forget();
    await getFirestore().collection("now_budget").doc(day(0)).set({ usd, matches: 0 });
    const { dueIn } = await lookForKaraoke([], [], [["Rain"], []]);
    return [asked.length, dueIn];
  };
  assert.deepEqual([await after(1.5), await after(1.6)], [[2, 168], [1, 24]]);
});

test("two searches fit into the time that the function has", { skip }, async (t) => {
  // Only the clock that measures. Firestore goes by Date, and stops working when that jumps.
  const [clock, timeout] = [performance.now.bind(performance), AbortSignal.timeout];
  let later = 0;
  const limits: number[] = [];
  t.mock.method(performance, "now", () => clock() + later);
  t.mock.method(AbortSignal, "timeout", (ms: number) => { if (ms > 60_000) limits.push(ms); return timeout.call(AbortSignal, ms); });
  const look = async (ms: number) => {
    limits.length = 0;
    meanwhile = async () => { later += ms; };
    await lookForKaraoke([], [], [["Rain", "Sahara"], []]);
    return limits.map((limit) => Math.round(limit / 10_000));
  };
  unsearched = ["Rain"];
  assert.deepEqual(await look(178_900), [30, 26], "the second one gets what is left of 440 seconds");
  assert.ok(limits.every((ms) => ms % 1000 === 0), "a timer doesn't take parts of a millisecond");
  assert.deepEqual(await look(325_000), [30], "two minutes aren't worth it");
  assert.ok(Number(lookAround.__endpoint.timeoutSeconds) >= 440 + 60, "and there is time left to save it all");
});

test("people at the edge of an area see what is up to 8 km around them", { skip }, async () => {
  const edge = { ...center, lat: center.lat + 0.06, radius_m: 8_000, hours_ahead: 168 }; // almost 7 km north, which this area still answers for
  const seenFrom = async (km: number) => {
    away = { lat: km / 111.32, lng: 0 };
    await lookForKaraoke([karaoke()], []);
    return (await call(nearbyNow, edge)).json.events.length;
  };
  assert.deepEqual([await seenFrom(13), (await rows("local_events")).length], [1, 1]);
  await getFirestore().recursiveDelete(getFirestore().collection("local_events"));
  assert.deepEqual([await seenFrom(15.2), (await rows("local_events")).length], [0, 0], "nobody whom this area answers for would see it");
});

test("no more than ten events of one list are in the app, also after several searches", { skip }, async () => {
  const list = "https://citymag.example/story";
  const from = (first: number, over: object) => Array.from({ length: 6 }, (_, i) =>
    karaoke({ venue: `Bar ${first + i}x`, address: `${first + i} Main St, Austin`, source_url: list, ...over }));
  const venues = async () => (await rows("local_events")).map((r) => Number(r.placeName.match(/\d+/)[0])).sort((a, b) => a - b);
  await lookWith(from(0, {}));
  await areaRef(CELL).delete();
  await lookWith(from(3, {})); // three of them once more
  assert.deepEqual(await venues(), [0, 1, 2, 3, 4, 5, 6, 7, 8]);
  await areaRef(CELL).delete();
  await lookWith(from(20, { title: "Concert", category: "live_music", repeats: "once", weekdays: [], date: day(-3) })); // which is another search
  assert.deepEqual(await venues(), [0, 1, 2, 3, 4, 5, 6, 7, 8, 20]);
});

const show = (title: string, daysLeft: number) => karaoke({
  venue: title, title, category: "art", repeats: "once", weekdays: [], date: day(20), last_date: day(-daysLeft), start_time: null });
/** As if everything stored, or only these, had been found that many days ago. */
async function foundAgo(days: number, which = (_: FirebaseFirestore.DocumentData) => true): Promise<void> {
  const at = daysFrom(Timestamp.now(), -days);
  await Promise.all((await rows("local_events")).filter(which).map((r) => getFirestore().collection("local_events").doc(r.id).update({
    locatedAt: at, lastVerifiedAt: at, expiresAt: Timestamp.fromMillis(Math.min(r.expiresAt.toMillis(), daysFrom(at, 28).toMillis())) })));
}

test("a search is told what is known already, but not what people would stop seeing before it's over", { skip }, async () => {
  const lookAgain = async (daysLater: number) => {
    await foundAgo(daysLater);
    await areaRef(CELL).delete();
    await lookWith([]);
    return known.map((k) => k.split(" at ")[0]).sort();
  };
  const evenings = [["Party", "21:00"], ["Concert", null]].map(([title, start_time]) => concert({ venue: title, title, category: "other", date: day(-10), start_time }));
  await lookWith([karaoke(), ...evenings, show("Lights 7", 7), show("Lights 10", 10), show("Lights 11", 11), show("Lights 60", 60)]);
  assert.equal((await lookAgain(7)).length, 7);
  // Two weeks after they were found, the app gets them for 12 more days. By then four of them are over, and
  // of one a search may find out the time.
  assert.deepEqual(await lookAgain(14), ["Lights 10", "Lights 7", "Party"]);
  assert.deepEqual(wanted, ["The Blue Door"], "only weekly nights are looked for by name");
});

test("an exhibition that is extended moves its last day", { skip }, async () => {
  await lookWith([show("Lights", 3)]);
  await foundAgo(7);
  await areaRef(CELL).delete();
  await lookWith([show("Lights", 60)]);
  assert.deepEqual(known, [`Lights at Lights, until ${day(-3)} (thebluedoor.example)`], "so that Claude can tell");
  const { json: now } = await call(nearbyNow, { ...center, radius_m: 8_000, hours_ahead: 24, include_untimed: true });
  assert.deepEqual(now.events.map((e: any) => [e.title, e.last_date]), [["Lights", day(-60)]]);
});

test("a bar's nights are in its own time zone, also where the middle of the area has another", { skip }, async () => {
  await lookWith([karaoke()], "344_-1144"); // Lake Havasu City, Arizona, across the river from California
  assert.deepEqual((await rows("local_events")).map((r) => r.timeZone), ["America/Phoenix"]);
});

test("a one-off event shows its real start time", { skip }, async () => {
  const soon = localDateOf(new Date(Date.now() + 2 * DAY_MS), "America/Chicago");
  await lookWith([concert({ date: soon, title: "Winter Market", category: "market", start_time: "10:00", end_time: "16:00" })]);
  const [e] = (await discover()).json.events;
  assert.deepEqual([e.title, e.starts_at.slice(0, 16), e.weekly], ["Winter Market", `${soon}T10:00`, false]);
});

// --- Whose tokens it takes ------------------------------------------------------------------------

const monthOf = async (uid: string) => { await usageSaved(); return (await monthRef(uid).get()).data() as TokenMonth; };
/** Runs the looks that the app has asked for, oldest first. */
const lookAsAsked = async () => {
  const asked = (await rows("look_requests")).sort((a, b) => a.askedAt.toMillis() - b.askedAt.toMillis());
  for (const { cell, tab } of asked) await lookAroundCell(cell, tab);
};

test("a look takes the tokens of whoever opened the area, and everyone after them gets it for free", { skip }, async () => {
  await discover();
  const [request] = await rows("look_requests");
  assert.deepEqual(Object.keys(request).sort(), ["askedAt", "cell", "expiresAt", "tab"], "it doesn't say who asked");
  const { holds, ...before } = await monthOf("u1");
  assert.deepEqual([holds![request.tab].tokens, before], [170, { uid: "u1", month: day(0).slice(0, 7), limit: 2_000 }]);

  answers.events.events = [concert()];
  await lookAsAsked().finally(() => { answers.events.events = []; });
  const costs = (await rows("usage_events")).filter((e) => e.provider !== "google"); // which is still free
  assert.deepEqual([...new Set(costs.map((e) => e.uid))], ["system"], "a row with a time and a name would say when someone was there");
  assert.equal((await discover()).json.looking, false);
  const { tokens, savedUsd, costUsd, actions, ...after } = await monthOf("u1");
  assert.deepEqual([tokens, savedUsd, actions!.area_search!.new], [170, 0, 1], "what they paid for doesn't count as free as well");
  assert.deepEqual(after, { ...before, holds: {} }, "neither a time nor a day, which would show whose look it was");
  assert.equal(costUsd!.toFixed(4), costs.reduce((sum, e) => sum + e.costUsd, 0).toFixed(4));
  assert.doesNotMatch(JSON.stringify(await rows("token_months")), new RegExp(CELL), "or where");

  caller = "u2";
  for (let i = 0; i < 3; i++) await discover().then(() => usageSaved());
  const { actions: hers, ...rest } = await monthOf("u2");
  assert.deepEqual(hers, { area_search: { new: 0, saved: 1, tokens: 0, costUsd: 0, savedUsd: 1.7 } }, "once a day");
  assert.deepEqual(rest, { uid: "u2", month: day(0).slice(0, 7), tokens: 0, costUsd: 0, savedUsd: 1.7 }, "but not on which");
});

test("an answer from what is stored leaves nothing locked", { skip }, async (t) => {
  await discover();
  await lookAsAsked();
  await usageSaved();
  caller = "u2";
  const { mock: locks } = t.mock.method(getFirestore(), "runTransaction");
  assert.equal((await discover()).json.looking, false);
  assert.equal((await monthOf("u2")).savedUsd, 1.7, "that is written down after the answer");
  assert.equal(locks.callCount(), 0, "the server can be frozen by then, and their next request would wait for a minute");
});

test("only what was searched, and went well, takes tokens", { skip }, async () => {
  claudeIsDown = "karaoke";
  await discover();
  await lookAsAsked();
  assert.equal((await monthOf("u1")).tokens, 170 - areaTokens(["karaoke"]));

  // A day later the readers are counted again, which is free. The rest is there already.
  crowd = 100;
  caller = "u2";
  await Promise.all(["look_requests", "hot_places"].map((c) => getFirestore().recursiveDelete(getFirestore().collection(c))));
  await areaRef(CELL).set({ due: { sights: Timestamp.now() } }, { merge: true });
  await discover();
  await lookAsAsked();
  const { tokens, holds, savedUsd } = await monthOf("u2");
  assert.deepEqual([tokens, holds, savedUsd!.toFixed(2)], [0, {}, "1.40"], "neither the readers nor the karaoke that nobody could find");
});

test("without enough tokens nothing new is looked up, and people get what is stored", { skip }, async () => {
  await monthRef("u1").set({ uid: "u1", tokens: 1_900 });
  const { json: refused } = await discover();
  assert.deepEqual([refused.looking, refused.out_of_tokens, await rows("look_requests")], [false, true, []]);
  assert.ok((await monthOf("u1")).limitReachedAt);
  assert.equal((await rows("users")).length, 1);
  assert.equal((await getFirestore().doc("users/u1/limits/calls").get()).get(`${day(0)}.look_around`), undefined, "it doesn't count as one of the day's looks");

  const later = daysFrom(Timestamp.now(), 3);
  await areaRef(CELL).set({ cell: CELL, due: { ...Object.fromEntries(PARTS.map((part) => [part, later])), trivia: Timestamp.now() } });
  const { json: fits } = await discover();
  assert.deepEqual([fits.looking, fits.out_of_tokens], [true, false], "for less there are enough");
});

test("when two people open an area at once, one of them pays", { skip }, async () => {
  await discover();
  await areaRef(CELL).delete(); // as if the other one had read it a moment before
  caller = "u2";
  await discover();
  await lookAsAsked();
  const [first, second] = [await monthOf("u1"), await monthOf("u2")];
  assert.deepEqual([first.tokens, first.holds, second.tokens, second.holds], [170, {}, undefined, {}]);
});

test("a look that is still running when someone deletes their account leaves nothing about them", { skip }, async () => {
  await discover();
  meanwhile = async () => { await Promise.all([getFirestore().doc("users/u1").delete(), monthRef("u1").delete()]); };
  await lookAsAsked();
  assert.deepEqual(await rows("token_months"), []);
  await discover();
  await getFirestore().recursiveDelete(getFirestore().collection("token_months"));
  await areaRef(CELL).delete();
  await lookAsAsked(); // nobody is left to pay
  assert.ok((await rows("hot_places")).length);
});

test("looking up a venue takes tokens, asking again doesn't, and at the limit nobody is searched for", { skip }, async () => {
  await venue();
  const { tokens, holds, actions } = await monthOf("u1");
  assert.deepEqual([tokens, holds, actions!.venue_search!.new], [12, {}, 1]);
  caller = "u2";
  await venue();
  assert.deepEqual((await monthOf("u2")).actions, { venue_search: { new: 0, saved: 1, tokens: 0, costUsd: 0, savedUsd: 0.12 } });

  calls.length = 0;
  await getFirestore().recursiveDelete(getFirestore().collection("venue_checks"));
  await getFirestore().recursiveDelete(getFirestore().collection("local_events"));
  await monthRef("u2").set({ uid: "u2", tokens: 1_989 });
  await assert.rejects(venue().then(({ status, json }) => { throw Object.assign(new Error(), { status, code: json.error }); }), { status: 429, code: "monthly_limit_reached" });
  assert.deepEqual(calls, []);
});

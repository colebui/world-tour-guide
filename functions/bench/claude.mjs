// Compares ways of asking Claude for a guide: how soon it starts, how long it writes, what it costs.
//
//   npm run build && node bench/claude.mjs                    says what it would do and sends nothing
//   bash bench/emulator/run.sh "$PWD" <firebase project> --yes sends every setup the same ten places
//   add --setups live,single  --places colosseum,katz  --rounds 2  --at-once 3  --max-usd 1
//   or --write <file>, which also keeps the guides
//   or --searches small,main, which writes no guides and only looks the places up on the web (popCulture.ts),
//   others too with --also "Louvre Museum, Paris; Barton Springs Pool, Austin"
//
// These are real requests, and they are billed: two to twelve cents for a guide by Sonnet. It stops before it
// can pass --max-usd. run.sh needs a signed-in Firebase CLI: the functions emulator then hands over the
// app's own key, and nobody has to see it. With another key: ANTHROPIC_API_KEY=... node bench/claude.mjs --yes
//
// The prompt, the requests and the reading of the replies are the backend's own code, so a setup only holds
// what it changes. All setups get the same place at about the same time, because Claude's speed changes
// from hour to hour. So compare setups within one run, and not between runs.

import { createRequire } from "node:module";
import { writeFileSync } from "node:fs";

const require = createRequire(import.meta.url);
const { buildClaudeParams, billed, CLAUDE_MODEL, stopProblem } = require("../lib/claude.js");
const { beginningOf, finishGuide, openingLength, readGuide, readSections, toChapter, toGuide } = require("../lib/guideText.js");
const { estimateCostUsd, isPriced } = require("../lib/pricing.js");
const { buildUserPrompt, guideRequest, PROMPT_VERSION, SYSTEM_PROMPT } = require("../lib/prompt.js");
const { checkFinds, popTask, searchPopCulture } = require("../lib/popCulture.js");
const { answerOf, buildSearchParams, collectPages } = require("../lib/trending/claudeSearch.js");
const { OPENING_CHARACTERS } = require("../lib/tts.js");
const { findArticle } = require("../lib/wikipedia.js");

const end = (line) => (params) => ({ ...params, system: [...params.system, { type: "text", text: line }] });
const endOfQuestion = (line) => (params) => ({ ...params, messages: [{ ...params.messages[0], content: `${params.messages[0].content}\n\n${line}` }] });
const inRules = (old, text) => (params) => ({ ...params, system: params.system.map((block) => {
  if (!block.text.includes(old)) throw new Error(`The rules no longer say "${old}".`);
  return { ...block, text: block.text.replace(old, text) };
}) });
const without = (...keys) => (params) => Object.fromEntries(Object.entries(params).filter(([key]) => !keys.includes(key)));
const all = (...changes) => (params) => changes.reduce((p, change) => change(p), params);
/** One effort for everything, and no change on the way. */
const effort = (level) => ({ messages, ...params }) => ({ ...params, messages: messages.filter((m) => m.role !== "system"), output_config: { effort: level } });

/** Anthropic's words for a Sonnet 5.6 that thinks too long, without what a guide has no use for. */
const DONT_THINK = "Use zero thinking. Go on instinct and reply immediately. Even one line of thinking is too slow. If you aren't sure of a fact, leave it out instead of thinking about it. Your reply should still be complete, with every section that fits the place.";

/** Ways of looking a place up on the web, as changes to what the backend does. */
const SEARCHES = {
  small: {},
  /** It thinks before it answers. That takes 2 to 10 seconds more, and it gets fewer years wrong. */
  smallThinks: { thinks: true },
  /** It also writes code that sifts the results before it reads them. */
  smallSifts: { thinks: true, readsAll: false },
  smallTries: { thinks: true, effort: "medium" },
  main: { thinks: true, model: CLAUDE_MODEL },
};
/** How a setup does that while the beginning is being written. The others don't. */
const SEARCH_OF = { live: SEARCHES.small, mainSearch: SEARCHES.main };

/** These ask as the backend does: for the beginning, and then for the rest. */
const IN_TWO = {
  live: (params) => params,
  mainSearch: (params) => params,
  noSearch: (params) => params,
  low: effort("low"),
  high: effort("high"),
};
/** And these ask for the whole guide at once. */
const IN_ONE = {
  single: (params) => params,
  toldStart: all(end(DONT_THINK), endOfQuestion("Start writing right away, with the [tone] line.")),
  /** It doesn't think, but first it writes down what is worth telling. readSections() skips what comes before [tone]. */
  best: all(
    inRules("[tone] playful, neutral or respectful\n", `[best] The three best things to tell about this place, a few words each: true, surprising, with a name or a
number, and not in the reference material. Write "nothing" rather than guess. Nobody else reads this line. The guide is
built around these three.
[tone] playful, neutral or respectful\n`),
    end(DONT_THINK),
    endOfQuestion("Start writing right away, with the [best] line."),
  ),
  sonnet55: (params) => ({ ...params, model: "claude-sonnet-5-5", thinking: { type: "between_tools" } }),
  haiku55: all(without("betas", "fallbacks"), (params) => ({ ...params, model: "claude-haiku-5-5", thinking: { type: "disabled" } })),
};
const SETUPS = { ...IN_TWO, ...IN_ONE };

/** USD per million tokens, for a model that the backend doesn't use. */
const OTHER_PRICES = { "claude-haiku-5-5": { input: 0.1, output: 0.5 } };

/** Famous ones and ordinary ones, with and without an article. The last one doesn't exist, so a good guide says little. */
const ALL_PLACES = [
  { name: "Colosseum", types: ["historical_landmark", "tourist_attraction"], lat: 41.8902, lng: 12.4922, locality: "Rome" },
  { name: "Monmouth Coffee Company", types: ["coffee_shop", "cafe", "store"], lat: 51.5054, lng: -0.0915, locality: "London" },
  { name: "Livraria Lello", types: ["book_store", "tourist_attraction"], lat: 41.1469, lng: -8.6148, locality: "Porto" },
  { name: "Memorial to the Murdered Jews of Europe", types: ["monument", "historical_landmark"], lat: 52.5139, lng: 13.3788, locality: "Berlin" },
  { name: "Miradouro da Graça", types: ["observation_deck", "tourist_attraction"], lat: 38.7164, lng: -9.1315, locality: "Lisbon" },
  { name: "Katz's Delicatessen", types: ["deli", "restaurant"], lat: 40.7223, lng: -73.9874, locality: "New York" },
  { name: "Sensō-ji", types: ["buddhist_temple", "place_of_worship", "tourist_attraction"], lat: 35.7148, lng: 139.7967, locality: "Taito City" },
  { name: "St Dunstan in the East", types: ["garden", "park"], lat: 51.5097, lng: -0.0834, locality: "London" },
  { name: "Golden Gate Bridge", types: ["bridge", "tourist_attraction"], lat: 37.8199, lng: -122.4783, locality: "San Francisco" },
  { name: "Maple Street Laundromat", types: ["laundry", "store"], lat: 46.7867, lng: -92.1005, locality: "Duluth" },
];

const OPTIONS = ["--setups", "--searches", "--also", "--places", "--rounds", "--at-once", "--max-usd", "--max-tokens", "--base-url", "--write"];
const given = {};
for (const words = process.argv.slice(2); words.length;) {
  const name = words.shift();
  if (name === "--yes") given[name] = true;
  else if (OPTIONS.includes(name) && words.length) given[name] = words.shift();
  else throw new Error(`I don't understand "${name}". Write each option as a name, a space and its value: ${OPTIONS.join(", ")}`);
}
const arg = (name, otherwise) => given[name] ?? otherwise;
const onlySearches = arg("--searches")?.split(",");
for (const name of onlySearches ?? []) if (!(name in SEARCHES)) throw new Error(`There is no search called ${name}. There are: ${Object.keys(SEARCHES).join(", ")}`);
const setups = onlySearches ? [] : arg("--setups", Object.keys(SETUPS).join(",")).split(",");
const wanted = arg("--places", "").toLowerCase().split(",");
const PLACES = ALL_PLACES.filter(({ name }) => wanted.some((part) => name.toLowerCase().includes(part)));
if (arg("--also") && !onlySearches) throw new Error("--also is only for --searches: a guide needs to know where the place is.");
for (const place of arg("--also", "").split(";").filter(Boolean)) {
  const [name, locality] = place.split(",").map((part) => part.trim());
  PLACES.push({ name, locality });
}
/** A limit that nobody can read would be no limit at all. */
const amount = (name, otherwise) => {
  const value = Number(arg(name, otherwise));
  if (!(value > 0)) throw new Error(`${name} has to be a number above 0.`);
  return value;
};
const rounds = amount("--rounds", 1), atOnce = amount("--at-once", 3), maxUsd = amount("--max-usd", 1);
/** The backend allows 12,000. Most guides take 3,000 to 6,000, and what is held back for a request depends on it. */
const maxTokens = amount("--max-tokens", 12_000);
const baseURL = arg("--base-url", "https://api.anthropic.com");
for (const setup of setups) if (!(setup in SETUPS)) throw new Error(`There is no setup called ${setup}. There are: ${Object.keys(SETUPS).join(", ")}`);
if (baseURL !== "https://api.anthropic.com" && new URL(baseURL).hostname !== "127.0.0.1") throw new Error("The key only goes to Anthropic, or to a stand-in on this computer.");
process.env.ANTHROPIC_BASE_URL = baseURL; // the search uses the backend's own connection

const cost = (model, tokens) => {
  if (isPriced(model)) return estimateCostUsd(model, tokens);
  const price = OTHER_PRICES[model];
  return (tokens.inputTokens * price.input + tokens.outputTokens * price.output) / 1e6;
};

/** What a setup sends for a place. Some have a second request, once the beginning of the guide is written. */
const requestFor = (setup, place, beginning, finds) => SETUPS[setup](buildClaudeParams({
  model: CLAUDE_MODEL, system: SYSTEM_PROMPT, maxTokens,
  ...(setup in IN_TWO ? guideRequest(place, beginning, finds) : { messages: [{ role: "user", content: buildUserPrompt(place) }], effort: "low" }),
}));

/** Has one guide written and notes when each thing is there, in milliseconds from sending the first request. */
async function time(client, setup, place) {
  const began = performance.now();
  const now = () => Math.round(performance.now() - began);
  const at = { started: null, thinking: null, letter: null, words: null, opening: null, beginning: null, rest: null, most: null, end: null };
  const written = []; // how much text there was, and when
  const replies = [];
  const inTwo = setup in IN_TWO;
  const stop = new AbortController();
  const search = { ms: null, finds: [], usd: 0 };
  const searched = SEARCH_OF[setup] && searchPopCulture(place, undefined, stop.signal, SEARCH_OF[setup])
    .then(({ finds, costUsd }) => Object.assign(search, { ms: now(), finds, usd: costUsd }));
  let beginning, soFar = "";
  const read = (finished) => (!inTwo ? readSections(soFar, finished)
    : beginning === undefined ? readGuide(soFar, null, false) : readGuide(beginning, soFar, finished));
  /** Notes what the text is good for now. */
  const look = () => {
    const sections = read(false);
    if (toGuide(sections).tone === "respectful") stop.abort();
    if (at.words === null && toGuide(sections).summary) at.words = now(); // what the app shows first
    const intro = sections.find((s) => s.label === "intro");
    const spoken = intro && toChapter(intro)?.spoken;
    if (at.opening === null && spoken && openingLength(spoken, OPENING_CHARACTERS, intro.done)) at.opening = now(); // the voice can be asked for
  };
  for (;;) {
    if (beginning !== undefined) await searched;
    const stream = client.beta.messages.stream(requestFor(setup, place, beginning, stop.signal.aborted ? [] : search.finds));
    for await (const event of stream) {
      if (event.type === "message_start") at.started ??= now();
      if (event.type === "content_block_start" && event.content_block.type === "thinking") at.thinking ??= now();
      if (event.type !== "content_block_delta" || event.delta.type !== "text_delta") continue;
      at.letter ??= now();
      if (beginning !== undefined) at.rest ??= now();
      soFar += event.delta.text;
      written.push([now(), (beginning ?? "").length + soFar.length]);
      look();
    }
    replies.push(await stream.finalMessage());
    if (!inTwo || beginning !== undefined || stopProblem(replies[0].stop_reason, true) || !beginningOf(soFar)) break;
    [beginning, soFar] = [beginningOf(soFar), ""];
    at.beginning = now();
    look();
  }
  at.end = now();
  stop.abort();
  await searched;
  const text = beginning === undefined ? soFar : `${beginning}\n${soFar}`;
  at.most = written.find(([, length]) => length >= 0.9 * text.length)?.[0] ?? null;
  const rows = replies.flatMap((message) => billed(message, requestFor(setup, place).model));
  let guide = null, problem = replies.map((message) => stopProblem(message.stop_reason, true)).find(Boolean) ?? null;
  try { guide = finishGuide(read(true)); } catch (err) { problem ??= String(err.message); }
  const sum = (key) => rows.reduce((n, r) => n + r[key], 0);
  return {
    at, text, problem, ...(searched ? { search } : {}),
    model: replies.at(-1).model,
    spoken: guide ? read(true).map((s) => toChapter(s)?.spoken ?? "").join("").length : 0,
    tokens: {
      input: sum("inputTokens"), cached: sum("cachedInputTokens"), output: sum("outputTokens"),
      thinking: replies.reduce((n, m) => n + (m.usage.output_tokens_details?.thinking_tokens ?? 0), 0),
    },
    usd: rows.reduce((total, r) => total + cost(r.model, r), search.usd),
  };
}

/** Looks a place up on the web and notes when each search was asked for and answered. */
async function lookUp(client, name, place) {
  const began = performance.now();
  const now = () => Math.round(performance.now() - began);
  const task = { ...popTask(place), ...SEARCHES[name] };
  const steps = [];
  const stream = client.beta.messages.stream(buildSearchParams(task, [{ role: "user", content: task.prompt }]));
  for await (const event of stream) {
    if (event.type === "content_block_start") steps.push({ ms: now(), what: event.content_block.type, found: event.content_block.content?.length });
  }
  const message = await stream.finalMessage();
  const queries = message.content.filter((b) => b.type === "server_tool_use").map((b) => b.input.query ?? b.input);
  const seen = new Map();
  collectPages(message.content, seen);
  const searches = message.usage.server_tool_use?.web_search_requests ?? 0;
  let json = null, problem = null;
  try { json = answerOf(message); } catch (err) { problem = `${err.message}: ${JSON.stringify(message.content.at(-1)).slice(0, 600)}`; }
  return {
    ms: now(), steps, queries, pages: [...seen.keys()], answer: json?.finds ?? null, finds: checkFinds({ json, seen }), problem, searches,
    usage: message.usage, usd: billed(message, task.model).reduce((total, r) => total + cost(r.model, r), searches * estimateCostUsd("web-search", { requests: 1 })),
  };
}

function median(values) {
  const sorted = values.filter((v) => v !== null).sort((a, b) => a - b);
  if (!sorted.length) return null;
  const half = sorted.length / 2;
  return (sorted[Math.ceil(half) - 1] + sorted[Math.floor(half)]) / 2;
}

function report(runs) {
  const s = (ms) => (ms === null ? "-" : (ms / 1000).toFixed(2)).padStart(6);
  const both = (values) => `${s(median(values))} ${s(values.length ? Math.max(...values) : null)}`;
  console.log(`\nSeconds from sending the request, median and slowest\n${"".padEnd(14)}${["first words", "opening written", "90% of the text", "all of it"].map((h) => h.padStart(17)).join("")}   thought  spoken   cents  unusable`);
  for (const setup of setups) {
    const mine = runs.filter((r) => r.setup === setup), good = mine.filter((r) => !r.problem);
    const column = (key) => both(good.map((r) => r.at[key]));
    const middle = (value) => { const m = median(good.map(value)); return m === null ? "-" : String(Math.round(m)); };
    console.log(`${setup.padEnd(14)}${["words", "opening", "most", "end"].map((key) => column(key).padStart(17)).join("")}${middle((r) => r.tokens.thinking).padStart(10)}${middle((r) => r.spoken).padStart(8)}${((median(good.map((r) => r.usd)) ?? 0) * 100).toFixed(2).padStart(8)}${`${mine.length - good.length} of ${mine.length}`.padStart(10)}`);
  }
}

/** The most a guide can cost: every token it may write. A token has about four characters, so two is on the safe side. */
const worst = (setup, place) => (setup in IN_TWO ? 2 : 1) * cost(requestFor(setup, place).model, {
  inputTokens: (SYSTEM_PROMPT.length + buildUserPrompt(place).length) / 2, outputTokens: maxTokens,
}) + (SEARCH_OF[setup] ? worstSearch(SEARCH_OF[setup]) : 0);
/** Two searches and what they show, read twice, and all the answer it may write. */
const worstSearch = ({ model = popTask({ name: "" }).model }) => 0.02 + cost(model, { inputTokens: 80_000, outputTokens: 32_000 });
const wantedGuides = setups.length * PLACES.length * rounds;
if (onlySearches) console.log(`${onlySearches.length * PLACES.length * rounds} searches: ${onlySearches.join(", ")}, ${PLACES.length} places each, ${rounds} time(s). It stops before $${maxUsd.toFixed(2)}.`);
else console.log(`${wantedGuides} guides: ${setups.join(", ")}, ${PLACES.length} places each, ${rounds} time(s). It stops before $${maxUsd.toFixed(2)}.`);
if (!given["--yes"]) {
  console.log("Nothing was sent. Add --yes to have them written.");
  process.exit(0);
}
if (!process.env.ANTHROPIC_API_KEY) throw new Error("ANTHROPIC_API_KEY isn't set.");

const { default: Anthropic } = await import("@anthropic-ai/sdk");
const client = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY, authToken: null, baseURL, maxRetries: 0, openTelemetry: false });
const save = (results) => {
  if (arg("--write")) writeFileSync(arg("--write"), `${JSON.stringify({ measuredAt: new Date().toISOString(), promptVersion: PROMPT_VERSION, ...results }, null, 1)}\n`);
};

if (onlySearches) {
  const runs = [];
  let spent = 0;
  const jobs = Array.from({ length: rounds }, (_, round) => PLACES.flatMap((place) => onlySearches.map((name) => ({ round, place, name })))).flat();
  for (const { round, place, name } of jobs) {
    if (spent + worstSearch(SEARCHES[name]) > maxUsd) { console.log("It stopped early, because the next search could have passed the limit."); break; }
    const run = await lookUp(client, name, place).catch((err) => ({ problem: String(err.message ?? err).slice(0, 300), usd: typeof err.status === "number" ? 0 : worstSearch(SEARCHES[name]) }));
    spent += run.usd;
    runs.push({ search: name, place: place.name, round, ...run });
    console.log(`\n${name}, ${place.name}: ${run.ms} ms, ${(run.usd * 100).toFixed(2)} cents, ${run.searches} searches, ${run.pages?.length} pages${run.problem ? `, PROBLEM: ${run.problem}` : ""}`);
    for (const query of run.queries ?? []) console.log(`  ? ${typeof query === "string" ? query : JSON.stringify(query).slice(0, 200)}`);
    for (const find of run.finds ?? []) console.log(`  - ${find.what} (${find.url})`);
  }
  console.log(`\nSpent $${spent.toFixed(3)} on ${runs.length} of ${jobs.length} searches.`);
  save({ spent, searches: Object.fromEntries(onlySearches.map((name) => [name, buildSearchParams({ ...popTask({ name: "…" }), ...SEARCHES[name] }, [])])), runs });
  process.exit(0);
}

const places = [];
for (const place of PLACES) {
  const asked = performance.now();
  const article = await findArticle(place);
  const text = await article?.text;
  const took = `${Math.round(performance.now() - asked)} ms`; // someone waits for this too, before Claude starts
  places.push({ ...place, wikipediaExtract: text });
  console.log(`${place.name}: ${article ? `"${article.title}", ${text.length} characters` : "no article"}, ${took}`);
}
// Free, and leaves open connections, so that no setup has to wait for one.
const connecting = performance.now();
await Promise.all(Array.from({ length: atOnce }, () => client.models.retrieve(CLAUDE_MODEL)));
console.log(`Connected in ${Math.round(performance.now() - connecting)} ms\n`);

const runs = [];
let spent = 0, reserved = 0, stopped = false;
// A place gets all setups one after the other, and each place starts with another one.
const jobs = Array.from({ length: rounds }, (_, round) => places.map((_, place) => ({ round, place }))).flat();
await Promise.all(Array.from({ length: atOnce }, async () => {
  for (let job; (job = jobs.shift()) && !stopped;) {
    const place = places[job.place];
    const turn = (job.place + job.round) % setups.length;
    for (const setup of [...setups.slice(turn), ...setups.slice(0, turn)]) {
      const atMost = worst(setup, place);
      if (spent + reserved + atMost > maxUsd) { stopped = true; break; }
      reserved += atMost;
      let run;
      try {
        run = await time(client, setup, place);
      } catch (err) {
        // What a broken reply used isn't known, so it counts as the most it can be. An only request that was
        // answered with an error wrote nothing.
        const refused = setup in IN_ONE && typeof err.status === "number";
        run = { problem: String(err.message ?? err).slice(0, 300), usd: refused ? 0 : atMost };
      }
      reserved -= atMost;
      spent += run.usd;
      runs.push({ setup, place: place.name, round: job.round, ...run });
      console.log(`${setup.padEnd(13)} ${place.name.slice(0, 24).padEnd(25)} ${run.at ? `started ${run.at.started}  first words ${run.at.words}  opening ${run.at.opening}${run.search ? `  search ${run.search.ms} (${run.search.finds.length} finds, ${(run.search.usd * 100).toFixed(2)} cents)` : ""}${run.at.rest ? `  intro ${run.at.beginning}  rest from ${run.at.rest}` : ""}  all ${run.at.end} ms  thought ${run.tokens.thinking} of ${run.tokens.output}` : ""}${run.problem ? `  PROBLEM: ${run.problem}` : ""}  $${spent.toFixed(3)}`);
    }
  }
}));

report(runs);
if (stopped) console.log("\nIt stopped early, because the next request could have passed the limit.");
console.log(`\nSpent $${spent.toFixed(3)} on ${runs.length} of ${wantedGuides} guides.`);
save({ spent, stopped, setups: Object.fromEntries(setups.map((s) => [s, requestFor(s, { name: "…" })])), prompts: places.map(buildUserPrompt), runs });

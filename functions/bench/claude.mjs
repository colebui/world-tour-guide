// Compares ways of asking Claude for a guide: how soon it starts, how long it writes, what it costs.
//
//   npm run build && node bench/claude.mjs                    says what it would do and sends nothing
//   bash bench/emulator/run.sh "$PWD" <firebase project> --yes sends every setup the same ten places
//   add --setups live,single  --places colosseum,katz  --rounds 2  --at-once 3  --max-usd 1
//   or --write <file>, which also keeps the guides
//
// These are real requests, and they are billed: one to six cents for a guide by Sonnet. It stops before it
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

/** These ask as the backend does: for the beginning, and then for the rest. */
const IN_TWO = {
  live: (params) => params,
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

const OPTIONS = ["--setups", "--places", "--rounds", "--at-once", "--max-usd", "--max-tokens", "--base-url", "--write"];
const given = {};
for (const words = process.argv.slice(2); words.length;) {
  const name = words.shift();
  if (name === "--yes") given[name] = true;
  else if (OPTIONS.includes(name) && words.length) given[name] = words.shift();
  else throw new Error(`I don't understand "${name}". Write each option as a name, a space and its value: ${OPTIONS.join(", ")}`);
}
const arg = (name, otherwise) => given[name] ?? otherwise;
const setups = arg("--setups", Object.keys(SETUPS).join(",")).split(",");
const wanted = arg("--places", "").toLowerCase().split(",");
const PLACES = ALL_PLACES.filter(({ name }) => wanted.some((part) => name.toLowerCase().includes(part)));
/** A limit that nobody can read would be no limit at all. */
const amount = (name, otherwise) => {
  const value = Number(arg(name, otherwise));
  if (!(value > 0)) throw new Error(`${name} has to be a number above 0.`);
  return value;
};
const rounds = amount("--rounds", 1), atOnce = amount("--at-once", 3), maxUsd = amount("--max-usd", 1);
/** The backend allows 20,000. No guide has needed 2,000, and what is held back for a request depends on it. */
const maxTokens = amount("--max-tokens", 6_000);
const baseURL = arg("--base-url", "https://api.anthropic.com");
for (const setup of setups) if (!(setup in SETUPS)) throw new Error(`There is no setup called ${setup}. There are: ${Object.keys(SETUPS).join(", ")}`);
if (baseURL !== "https://api.anthropic.com" && new URL(baseURL).hostname !== "127.0.0.1") throw new Error("The key only goes to Anthropic, or to a stand-in on this computer.");

const cost = (model, tokens) => {
  if (isPriced(model)) return estimateCostUsd(model, tokens);
  const price = OTHER_PRICES[model];
  return (tokens.inputTokens * price.input + tokens.outputTokens * price.output) / 1e6;
};

/** What a setup sends for a place. Some have a second request, once the beginning of the guide is written. */
const requestFor = (setup, place, beginning) => SETUPS[setup](buildClaudeParams({
  model: CLAUDE_MODEL, system: SYSTEM_PROMPT, maxTokens,
  ...(setup in IN_TWO ? guideRequest(place, beginning) : { messages: [{ role: "user", content: buildUserPrompt(place) }], effort: "low" }),
}));

/** Has one guide written and notes when each thing is there, in milliseconds from sending the first request. */
async function time(client, setup, place) {
  const began = performance.now();
  const now = () => Math.round(performance.now() - began);
  const at = { started: null, thinking: null, letter: null, words: null, opening: null, beginning: null, rest: null, most: null, end: null };
  const written = []; // how much text there was, and when
  const replies = [];
  const inTwo = setup in IN_TWO;
  let beginning, soFar = "";
  const read = (finished) => (!inTwo ? readSections(soFar, finished)
    : beginning === undefined ? readGuide(soFar, null, false) : readGuide(beginning, soFar, finished));
  /** Notes what the text is good for now. */
  const look = () => {
    const sections = read(false);
    if (at.words === null && toGuide(sections).summary) at.words = now(); // what the app shows first
    const intro = sections.find((s) => s.label === "intro");
    const spoken = intro && toChapter(intro)?.spoken;
    if (at.opening === null && spoken && openingLength(spoken, OPENING_CHARACTERS, intro.done)) at.opening = now(); // the voice can be asked for
  };
  for (;;) {
    const stream = client.beta.messages.stream(requestFor(setup, place, beginning));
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
  const text = beginning === undefined ? soFar : `${beginning}\n${soFar}`;
  at.most = written.find(([, length]) => length >= 0.9 * text.length)?.[0] ?? null;
  const rows = replies.flatMap((message) => billed(message, requestFor(setup, place).model));
  let guide = null, problem = replies.map((message) => stopProblem(message.stop_reason, true)).find(Boolean) ?? null;
  try { guide = finishGuide(read(true)); } catch (err) { problem ??= String(err.message); }
  const sum = (key) => rows.reduce((n, r) => n + r[key], 0);
  return {
    at, text, problem,
    model: replies.at(-1).model,
    spoken: guide ? read(true).map((s) => toChapter(s)?.spoken ?? "").join("").length : 0,
    tokens: {
      input: sum("inputTokens"), cached: sum("cachedInputTokens"), output: sum("outputTokens"),
      thinking: replies.reduce((n, m) => n + (m.usage.output_tokens_details?.thinking_tokens ?? 0), 0),
    },
    usd: rows.reduce((total, r) => total + cost(r.model, r), 0),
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
});
const wantedGuides = setups.length * PLACES.length * rounds;
console.log(`${wantedGuides} guides: ${setups.join(", ")}, ${PLACES.length} places each, ${rounds} time(s). It stops before $${maxUsd.toFixed(2)}.`);
if (!given["--yes"]) {
  console.log("Nothing was sent. Add --yes to have them written.");
  process.exit(0);
}
if (!process.env.ANTHROPIC_API_KEY) throw new Error("ANTHROPIC_API_KEY isn't set.");

const { default: Anthropic } = await import("@anthropic-ai/sdk");
const client = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY, authToken: null, baseURL, maxRetries: 0, openTelemetry: false });
const places = [];
for (const place of PLACES) {
  const asked = performance.now();
  const article = await findArticle(place);
  const took = `${Math.round(performance.now() - asked)} ms`; // someone waits for this too, before Claude starts
  places.push({ ...place, wikipediaExtract: article?.extract });
  console.log(`${place.name}: ${article ? `"${article.title}", ${article.extract.length} characters` : "no article"}, ${took}`);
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
      console.log(`${setup.padEnd(13)} ${place.name.slice(0, 24).padEnd(25)} ${run.at ? `started ${run.at.started}  first words ${run.at.words}  opening ${run.at.opening}${run.at.rest ? `  intro ${run.at.beginning}  rest from ${run.at.rest}` : ""}  all ${run.at.end} ms  thought ${run.tokens.thinking} of ${run.tokens.output}` : ""}${run.problem ? `  PROBLEM: ${run.problem}` : ""}  $${spent.toFixed(3)}`);
    }
  }
}));

report(runs);
if (stopped) console.log("\nIt stopped early, because the next request could have passed the limit.");
console.log(`\nSpent $${spent.toFixed(3)} on ${runs.length} of ${wantedGuides} guides.`);
const file = arg("--write");
if (file) writeFileSync(file, `${JSON.stringify({ measuredAt: new Date().toISOString(), promptVersion: PROMPT_VERSION, spent, stopped, setups: Object.fromEntries(setups.map((s) => [s, requestFor(s, { name: "…" })])), prompts: places.map(buildUserPrompt), runs }, null, 1)}\n`);

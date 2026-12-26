// How does Claude use the new [say] line, and how does the standard voice say the names? Real requests: about 9 cents
// for the beginnings of 10 guides, 3 cents for 1,000 characters of speech. It stops before it can pass --max-usd.
//   node bench/say-test.mjs --to <folder> [--lines <file.json: [{ "id", "text" }]>] [--places gruene,katz | none] [--max-usd 0.15] [--yes]
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
const require = createRequire(import.meta.url);
const { billed, buildClaudeParams, CLAUDE_MODEL, stopProblem } = require("../lib/claude.js");
const { beginningOf, forVoice, readGuide, toAnnouncements, toChapter, toPronunciations } = require("../lib/guideText.js");
const { estimateCostUsd } = require("../lib/pricing.js");
const { guideRequest, PROMPT_VERSION, SYSTEM_PROMPT } = require("../lib/prompt.js");
const { findArticle } = require("../lib/wikipedia.js");

const PLACES = [
  // A name in them, or their street, is said in a way nobody would guess.
  { name: "Gruene Hall", types: ["live_music_venue", "historical_landmark"], lat: 29.7383, lng: -98.1036, locality: "New Braunfels" },
  { name: "Katz's Delicatessen", types: ["deli", "restaurant"], lat: 40.7223, lng: -73.9874, locality: "New York" },
  { name: "Bexar County Courthouse", types: ["courthouse", "historical_landmark"], lat: 29.4234, lng: -98.4937, locality: "San Antonio" },
  { name: "Mueller Lake Park", types: ["park"], lat: 30.2966, lng: -97.7043, locality: "Austin" },
  { name: "Napoleon House", types: ["restaurant", "bar", "historical_landmark"], lat: 29.9559, lng: -90.0651, locality: "New Orleans" },
  { name: "Southwark Cathedral", types: ["church", "tourist_attraction"], lat: 51.5061, lng: -0.0897, locality: "London" },
  // And these need none: the voice knows famous names, and names in other languages.
  { name: "Colosseum", types: ["historical_landmark", "tourist_attraction"], lat: 41.8902, lng: 12.4922, locality: "Rome" },
  { name: "Sagrada Família", types: ["church", "tourist_attraction"], lat: 41.4036, lng: 2.1744, locality: "Barcelona" },
  { name: "Barton Springs Pool", types: ["swimming_pool", "tourist_attraction"], lat: 30.264, lng: -97.771, locality: "Austin" },
  { name: "Maple Street Laundromat", types: ["laundry", "store"], lat: 46.7867, lng: -92.1005, locality: "Duluth" },
];

const given = { "--to": null, "--lines": "", "--places": "", "--max-usd": "0.15", "--yes": false };
for (const words = process.argv.slice(2); words.length;) {
  const name = words.shift();
  if (!(name in given)) throw new Error(`I don't understand ${name}`);
  given[name] = name === "--yes" ? true : words.shift();
}
const to = given["--to"], maxUsd = Number(given["--max-usd"]);
if (!to || !(maxUsd > 0)) throw new Error("--to needs a folder, and --max-usd a number above 0.");
const wanted = given["--places"].toLowerCase().split(",");
const places = PLACES.filter(({ name }) => wanted.some((part) => name.toLowerCase().includes(part)));
const lines = given["--lines"] ? JSON.parse(readFileSync(given["--lines"], "utf8")) : [];
const PER_CHARACTER = 30e-6; // tts-1-hd
const speech = lines.reduce((sum, line) => sum + line.text.length, 0) * PER_CHARACTER;
console.log(`Prompt ${PROMPT_VERSION}. ${places.length} beginnings (about $${(places.length * 0.009).toFixed(2)}), ${lines.length} recordings ($${speech.toFixed(3)}). Limit $${maxUsd}.`);
if (!given["--yes"]) { console.log("Nothing was sent. Add --yes to send it."); process.exit(0); }
mkdirSync(to, { recursive: true });

let spent = 0;
const WORST = 0.03; // articles are cut, so one beginning can't cost more
const { default: Anthropic } = await import("@anthropic-ai/sdk");
const client = new Anthropic(process.env.TEST_URL ? { baseURL: process.env.TEST_URL } : {});
const results = [];
async function begin(place) {
  if (spent + WORST > maxUsd) return void results.push({ place: place.name, problem: "not asked, because of the limit" });
  spent += WORST;
  const article = await findArticle(place).catch(() => null);
  const params = buildClaudeParams({
    model: CLAUDE_MODEL, system: SYSTEM_PROMPT, maxTokens: 2_000,
    ...guideRequest({ ...place, wikipediaExtract: article?.extract?.slice(0, 6_000) }),
  });
  params.system[0].cache_control = { type: "ephemeral" }; // the rules are the same for all of them
  delete params.messages[0].content[0].cache_control;
  const reply = await client.beta.messages.stream(params).finalMessage();
  const usd = billed(reply, CLAUDE_MODEL).reduce((sum, row) => sum + estimateCostUsd(row.model, row), 0);
  spent += usd - WORST;
  const text = reply.content.filter((b) => b.type === "text").map((b) => b.text).join("");
  const sections = readGuide(beginningOf(text) ?? text, "", true);
  const names = sections.filter((s) => s.label === "say").flatMap(toPronunciations);
  const line = sections.find((s) => s.label === "say");
  results.push({
    place: place.name, article: article?.title ?? null, problem: stopProblem(reply.stop_reason, true), usd, text, names,
    say: line ? `${line.heading} ${line.body}`.trim() : null,
    voice: [...sections.flatMap((s) => toChapter(s)?.spoken ?? []), toAnnouncements(sections, place.name).nearby].map((t) => forVoice(t, names)),
  });
}
const tryIt = (place) => begin(place).catch((err) => results.push({ place: place.name, problem: String(err.message ?? err).slice(0, 300) }));
const [first, ...others] = places;
if (first) await tryIt(first); // so that the rules are kept before the others ask
await Promise.all([0, 1].map(async () => {
  for (let place = others.shift(); place; place = others.shift()) await tryIt(place);
}));
for (const r of results) {
  console.log(`\n### ${r.place} (${r.article ?? "no article"}) $${r.usd?.toFixed(4)} ${r.problem ?? ""}\nsay: ${r.say ?? "-"}\n${r.text ?? ""}\nvoice: ${r.voice?.join(" | ")}`);
}
if (results.length) writeFileSync(join(to, "beginnings.json"), JSON.stringify(results, null, 1));

for (const { id, text } of lines) {
  const usd = text.length * PER_CHARACTER;
  if (spent + usd > maxUsd) { console.log("It stopped early, because the next recording could have passed the limit."); break; }
  const res = await fetch(`${process.env.TEST_URL ?? "https://api.openai.com"}/v1/audio/speech`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${process.env.OPENAI_API_KEY}` },
    body: JSON.stringify({ model: "tts-1-hd", voice: "nova", input: text, response_format: "mp3" }),
  });
  if (!res.ok) { console.log(`${id}: ${res.status} ${(await res.text()).slice(0, 200)}`); continue; }
  spent += usd;
  writeFileSync(join(to, `${id}.mp3`), Buffer.from(await res.arrayBuffer()));
  console.log(`${id}.mp3: ${text}`);
}
console.log(`\nSpent $${spent.toFixed(4)}`);

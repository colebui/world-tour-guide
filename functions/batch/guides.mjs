// Writes many guides in one go and saves each one as a file. Nothing goes into the live app.
//
//   node batch/guides.mjs --dir ~/world-guide-batch                      shows the plan, sends nothing
//   node batch/guides.mjs --dir ~/world-guide-batch --max-usd 180 --yes  writes until 180 dollars are used
//
// It needs places.json from places.mjs. Every part can be turned off or changed: see `opt` below.
// Anthropic's batches cost half, but may take an hour or longer. So many small ones are sent, and with
// "--via both" whatever isn't back near the end is canceled (that isn't billed) and written directly.
//
// Run it again to go on where it stopped. Guides that are there aren't written again, and batches that
// were sent are collected. The money used is counted from what Anthropic says each reply used.

import Anthropic from "@anthropic-ai/sdk";
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync } from "node:fs";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";
import { options, save } from "./shared.mjs";

const opt = options({
  dir: null,
  lib: "",               // another build of the backend, to use its prompt
  model: "claude-sonnet-5-6",
  effort: "high",
  text: "on",
  search: "on",          // look places up on the web first, for pop culture (a small model, 2 to 3 cents)
  "search-min": "3000",  // but only if the article has this many characters: hardly any small place has pop culture
  "search-minutes": "6", // how long before the end to stop looking places up, and write without that
  via: "both",           // batch (half price), live (full price, at once), or both
  "max-usd": "180",
  until: "",             // when the key ends, such as 2026-12-25T23:59:00Z
  "live-minutes": "14",  // with "both": how long before the end to switch from batches to direct requests
  limit: "100000",       // how many guides at most
  "batch-size": "50",
  "at-once": "60",       // direct requests at the same time, and searches
  follow: "off",         // "on": wait for more places while places.mjs still adds some
});
const maxUsd = Number(opt["max-usd"]), limit = Number(opt.limit), batchSize = Number(opt["batch-size"]), atOnce = Number(opt["at-once"]);
const end = opt.until ? Date.parse(opt.until) : Infinity;
if (![maxUsd, limit, batchSize, atOnce].every((n) => n > 0) || Number.isNaN(end)) throw new Error("A number or the time is wrong.");
if (!["batch", "live", "both"].includes(opt.via)) throw new Error("--via is batch, live or both.");
if (opt.text !== "on") { console.log("Text is off, so there is nothing to do here."); process.exit(0); }
const switchAt = opt.via === "live" ? 0 : end - (opt.via === "both" ? Number(opt["live-minutes"]) : 4) * 60_000;

const searchUntil = end - Number(opt["search-minutes"]) * 60_000;

const require = createRequire(import.meta.url);
const lib = opt.lib ? resolve(opt.lib) : join(import.meta.dirname, "../lib");
const { SYSTEM_PROMPT, PROMPT_VERSION, buildUserPrompt, withFinds } = require(join(lib, "prompt.js"));
const { readSections, finishGuide, toAnnouncements, popSources } = require(join(lib, "guideText.js"));
const { searchPopCulture } = require(join(lib, "popCulture.js"));
const { estimateCostUsd, isPriced } = require(join(lib, "pricing.js"));
if (!isPriced(opt.model)) throw new Error(`I don't know what ${opt.model} costs.`);

/** Room for the thinking and the guide. A guide that hits this can't be used, but is paid for. */
const MAX_TOKENS = 30_000;
/** What looking up a place costs, a little on the high side. */
const USD_PER_LOOKUP = 0.03;
const POLL_MS = Number(process.env.BATCH_POLL_MS ?? 15_000);

/** The app asks in two steps, because someone is waiting for the first words. Here one is enough. */
const TASK = "Write the whole guide now, from [tone] to [confidence]. Nobody is waiting, so think first about which surprising, true things and which stories are worth telling here. Then go through TikTok, memes, songs, games, shows and movies: what do young people know this place from?";

const dir = resolve(opt.dir), guides = join(dir, "guides"), finds = join(dir, "finds"), spentFile = join(dir, "spent.jsonl"), batchFile = join(dir, "batches.json");
for (const folder of [guides, finds]) mkdirSync(folder, { recursive: true });
const readJson = (file) => JSON.parse(readFileSync(file, "utf8"));
const time = () => new Date().toISOString().slice(11, 19);
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));

/** One line for everything that was paid for: a search or a guide. */
const paid = existsSync(spentFile) ? readFileSync(spentFile, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line)) : [];
let spent = paid.reduce((sum, line) => sum + line.usd, 0);
function pay(line) {
  spent += line.usd;
  paid.push(line);
  appendFileSync(spentFile, `${JSON.stringify(line)}\n`);
}

/** Batches that were sent and not read yet: { id, ids }. */
let batches = existsSync(batchFile) ? readJson(batchFile) : [];
const saveBatches = () => save(batchFile, batches);

const byId = new Map(), toSearch = [], queue = [];
const done = new Set([...paid.filter((l) => !l.search).map((l) => l.id), ...batches.flatMap((b) => b.ids), ...readdirSync(guides).map((f) => f.replace(".json", ""))]);
const findsFile = (id) => join(finds, `${id}.json`);
const findsFor = (id) => (existsSync(findsFile(id)) ? readJson(findsFile(id)).finds : []);
let chosen = 0;
/** Takes in the places that are new in places.json, which may still be growing. */
function readPlaces() {
  for (const place of readJson(join(dir, "places.json"))) {
    const id = String(place.id);
    if (byId.has(id)) continue;
    byId.set(id, place);
    if (done.has(id) || chosen >= limit) continue;
    chosen++;
    const search = opt.search === "on" && place.characters >= Number(opt["search-min"]) && !existsSync(findsFile(id));
    (search ? toSearch : queue).push(id);
  }
}
readPlaces();

let stopped = "", searching = 0;
const count = { written: 0, failed: 0, searched: 0, found: 0 };
const measured = { n: 0, output: 0 };
const reserved = new Map(); // what is under way: a name -> dollars
const underWay = () => [...reserved.values()].reduce((a, b) => a + b, 0);
const fits = (usd) => spent + underWay() + usd <= maxUsd;
const report = (what) => console.log(`${time()} ${what}: ${count.written} written, ${count.failed} failed, ${count.searched} looked up (${count.found} with finds), ${batches.length} batches open, $${spent.toFixed(2)} used, $${underWay().toFixed(2)} under way, ${toSearch.length + queue.length} waiting`);

const about = (id) => { const p = byId.get(id); return { name: p.name, types: p.category ? [p.category] : [], lat: p.lat, lng: p.lng, locality: p.city }; };

function params(id) {
  const question = buildUserPrompt({ ...about(id), wikipediaExtract: readFileSync(join(dir, "articles", `${id}.txt`), "utf8") });
  return {
    model: opt.model,
    max_tokens: MAX_TOKENS,
    output_config: { effort: opt.effort },
    system: [{ type: "text", text: SYSTEM_PROMPT, cache_control: { type: "ephemeral", ttl: "1h" } }],
    messages: [{ role: "user", content: `${question}\n\n${withFinds(TASK, findsFor(id))}` }],
  };
}

/** What a guide will probably cost, a little on the high side, so that what is under way can't go over the limit. */
function expected(id, batch) {
  const inputTokens = (SYSTEM_PROMPT.length + byId.get(id).characters) / 3 + 1_200;
  const outputTokens = measured.n >= 20 ? (measured.output / measured.n) * 1.15 : 8_000;
  return estimateCostUsd(opt.model, { inputTokens, outputTokens }) * (batch ? 0.5 : 1);
}

function cost(usage, batch) {
  const cached = usage.cache_read_input_tokens ?? 0, written = usage.cache_creation_input_tokens ?? 0;
  const forAnHour = usage.cache_creation?.ephemeral_1h_input_tokens ?? 0;
  // Keeping something for an hour costs 100% extra, for five minutes 25%, which is what the price list has.
  const tokens = { inputTokens: usage.input_tokens + cached + written, cachedInputTokens: cached, cacheWriteTokens: written + 3 * forAnHour, outputTokens: usage.output_tokens };
  return estimateCostUsd(opt.model, tokens) * (batch ? 0.5 : 1);
}

/** Saves a guide. What it cost is counted in any case, also when it can't be used. */
function keep(id, message, batch) {
  const usd = cost(message.usage, batch), place = byId.get(id);
  measured.n++;
  measured.output += message.usage.output_tokens;
  let problem = message.stop_reason === "end_turn" ? undefined : `stopped: ${message.stop_reason}`;
  if (!problem) {
    try {
      const reply = message.content.filter((b) => b.type === "text").map((b) => b.text).join("");
      const sections = readSections(reply, true), guide = finishGuide(sections);
      const sources = popSources(sections, findsFor(id).map((find) => find.url));
      save(join(guides, `${id}.json`), {
        place,
        guide: { ...guide, ...(sources ? { pop_culture_sources: sources } : {}) },
        announcements: toAnnouncements(sections, place.name),
        meta: {
          prompt_version: PROMPT_VERSION, model: message.model, effort: opt.effort, searched: existsSync(findsFile(id)),
          generated_at: new Date().toISOString(), sources: [place.url], cost_usd: usd,
        },
        reply,
      });
    } catch (err) { problem = err.message; }
  }
  pay({ id, usd, batch, output: message.usage.output_tokens, problem });
  count[problem ? "failed" : "written"]++;
  if (problem) console.log(`(${place.name}: ${problem})`);
  if (count.failed >= 10 && count.failed > count.written / 3) stopped ||= "too many replies can't be used";
}

/** When the key is used up, wrong or expired, nothing more will work. A busy moment passes. */
function look(err) {
  const details = err?.error?.error?.details?.error_code;
  if ([400, 401, 402, 403].includes(err?.status) || details === "enforced_spend_limit_reached") stopped ||= `Anthropic says no: ${err.message}`;
  else console.log(`(${err?.status ?? "no answer"}: ${String(err?.message).slice(0, 160)})`);
}

const tries = new Map();
/** Looks places up on the web, one after the other, and hands them on. Many of these run at the same time. */
async function lookUp(_, i = 0) {
  await sleep(i * 200); // not all at the same moment, because then some are refused
  while (!stopped && toSearch.length && Date.now() < searchUntil) {
    // There has to be money left for writing the guide too.
    const usd = USD_PER_LOOKUP + expected(toSearch[0], true);
    if (!fits(usd)) return;
    const id = toSearch.shift(), name = `search ${id}`;
    reserved.set(name, usd);
    searching++;
    const { lat, lng, ...place } = about(id);
    const answer = await searchPopCulture(place, undefined, new AbortController().signal, { maxSeconds: 60, thinks: true });
    searching--;
    reserved.delete(name);
    // It never says that it failed. But one search alone costs a cent, so for less than that none ran.
    if (answer.costUsd < 0.01 && !answer.finds.length && (tries.get(id) ?? 0) < 3) {
      tries.set(id, (tries.get(id) ?? 0) + 1);
      spent += answer.costUsd;
      toSearch.push(id);
      await sleep(8_000);
      continue;
    }
    pay({ id, usd: answer.costUsd, search: true });
    save(findsFile(id), answer);
    count.searched++;
    count.found += answer.finds.length > 0;
    queue.push(id);
  }
}

/** The next places that fit the money that is left. */
function take(batch, most) {
  const ids = [];
  let usd = 0;
  while (queue.length && ids.length < most && fits(usd + expected(queue[0], batch))) {
    usd += expected(queue[0], batch);
    ids.push(queue.shift());
  }
  return { ids, usd };
}

async function sendBatches() {
  while (!stopped && Date.now() < switchAt) {
    if (searching && queue.length < batchSize) return; // a full one is on its way
    const { ids, usd } = take(true, batchSize);
    if (!ids.length) return;
    const name = `sending ${ids[0]}`;
    reserved.set(name, usd);
    try {
      // Not tried again by itself: if the answer gets lost, the batch may still be running.
      const batch = await client.messages.batches.create({ requests: ids.map((id) => ({ custom_id: id, params: params(id) })) }, { maxRetries: 0 });
      batches.push({ id: batch.id, ids });
      saveBatches();
      reserved.set(batch.id, usd);
    } catch (err) {
      look(err);
      if (err?.status) queue.unshift(...ids);
      // Without an answer it may be running, so its money counts as used, and its places aren't tried again.
      else for (const id of ids) pay({ id, usd: usd / ids.length, batch: true, problem: "no answer when it was sent" });
      await sleep(5_000);
    } finally { reserved.delete(name); }
  }
}

/** Saves a batch's guides if it has ended. */
async function collect(batch) {
  const { processing_status } = await client.messages.batches.retrieve(batch.id);
  if (processing_status !== "ended") return false;
  const results = [];
  for await (const result of await client.messages.batches.results(batch.id)) results.push(result);
  const before = new Set(paid.filter((l) => !l.search).map((l) => l.id));
  for (const { custom_id: id, result } of results) {
    if (before.has(id)) continue;
    if (result.type === "succeeded") { keep(id, result.message, true); continue; }
    if (result.type === "errored") console.log(`(${byId.get(id)?.name}: ${JSON.stringify(result.error).slice(0, 200)})`);
    // A request that is wrong would be wrong again. The others weren't written and weren't billed.
    if (result.type === "errored" && result.error?.error?.type === "invalid_request_error") { count.failed++; pay({ id, usd: 0, batch: true, problem: "invalid" }); }
    else queue.unshift(id);
  }
  batches = batches.filter((b) => b.id !== batch.id);
  saveBatches();
  reserved.delete(batch.id);
  return true;
}

async function runBatches() {
  for (const b of batches) reserved.set(b.id, b.ids.reduce((sum, id) => sum + expected(id, true), 0));
  const lookingUp = new Set();
  let canceled = false;
  while (Date.now() < end) {
    if (!canceled) {
      readPlaces();
      while (lookingUp.size < Math.min(atOnce, toSearch.length)) {
        const one = lookUp(null, lookingUp.size).catch(look).finally(() => lookingUp.delete(one));
        lookingUp.add(one);
      }
      await Promise.all([1, 2, 3, 4].map(sendBatches));
    }
    if ((Date.now() >= switchAt || stopped) && !canceled) {
      canceled = true;
      console.log(`${time()} Canceling ${batches.length} batches that aren't done.`);
      await Promise.all(batches.map((b) => client.messages.batches.cancel(b.id).catch(() => {})));
    }
    let ended = 0;
    for (const b of [...batches]) await collect(b).then((yes) => { ended += yes; }, look);
    report("batches");
    if (!batches.length && !searching) {
      const next = queue[0] ?? toSearch[0];
      const over = next ? !fits(expected(next, true) + (queue.length ? 0 : USD_PER_LOOKUP)) : opt.follow !== "on";
      if (canceled || over) return;
    }
    if (!ended) await sleep(canceled ? Math.min(POLL_MS, 5_000) : POLL_MS);
  }
}

/** Writes guides with direct requests, which cost twice as much and take about a minute. */
async function runLive() {
  const lookingUp = Array.from({ length: Math.min(atOnce, toSearch.length) }, (_, i) => lookUp(_, i).catch(look));
  await Promise.all(Array.from({ length: atOnce }, async (_, i) => {
    await sleep(i * 200);
    while (!stopped && Date.now() < end - 150_000) {
      if (Date.now() >= searchUntil) queue.push(...toSearch.splice(0));
      const { ids: [id], usd } = take(false, 1);
      if (!id) {
        if (!searching && !reserved.size) return;
        await sleep(1_000);
        continue;
      }
      reserved.set(id, usd);
      try { keep(id, await client.messages.create(params(id)), false); } catch (err) {
        look(err);
        if (!err?.status) pay({ id, usd, batch: false, problem: "no answer" }); // may have been written and billed
        else if (err.status === 429 || err.status >= 500) { queue.push(id); await sleep(10_000); }
      }
      reserved.delete(id);
      if ((count.written + count.failed) % 25 === 0) report("direct");
    }
  }));
  await Promise.all(lookingUp);
}

console.log(`Prompt ${PROMPT_VERSION}, ${opt.model}, effort ${opt.effort}, web search ${opt.search}. Off: audio, pictures.`);
console.log(`${byId.size} places, ${readdirSync(guides).length} guides are there, ${queue.length + toSearch.length} to write (${toSearch.length} of them looked up first), $${spent.toFixed(2)} of $${maxUsd} used, ${batches.length} batches to collect.`);
for (const batch of [true, false]) {
  let usd = 0, n = 0;
  for (const id of byId.keys()) {
    if (done.has(id)) continue;
    const one = expected(id, batch) + (toSearch.includes(id) ? USD_PER_LOOKUP : 0);
    if (n >= limit || spent + usd + one > maxUsd) break;
    usd += one;
    n++;
  }
  console.log(`${batch ? "In batches" : "Directly"}: at least ${n} guides for about $${usd.toFixed(0)}, a careful guess before anything is measured.`);
}
if (end !== Infinity) console.log(`Ends ${new Date(end).toISOString()}${opt.via === "both" ? `, and switches to direct requests at ${new Date(switchAt).toISOString()}` : ""}.`);
if (!opt.yes) { console.log("Nothing was sent. Add --yes to start."); process.exit(0); }

const client = new Anthropic({ maxRetries: 3, timeout: 6 * 60_000 });
// Nothing goes on after the end, whatever is still open then.
if (end !== Infinity) setTimeout(() => { report("The time is up"); process.exit(0); }, Math.max(0, end - Date.now()));

if (opt.via !== "live" || batches.length) await runBatches();
if (opt.via !== "batch" && !stopped) await runLive();
report(stopped ? `Stopped, ${stopped}` : "Done");
if (batches.length) console.log(`${batches.length} batches weren't collected. Run this again: Anthropic keeps their results for 29 days.`);
process.exit(0);

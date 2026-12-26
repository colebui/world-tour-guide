// Replays real guide requests through the backend and times what a person waits for.
//
//   npm run build && node bench/replay.mjs                     this version
//   node bench/replay.mjs --before /path/to/old/functions      compared with an older build
//   add --steps to see every step of every request, or --write <file> to save the comparison
//
// The handlers are the real ones. The services around them (Firestore, Google, Wikipedia, the
// model, narration, storage) are stand-ins that take exactly as long as they took in 11 requests
// recorded from the live backend (recorded.json). So it costs nothing, gives the same answer every
// time, and shows what a change in OUR code does while everything else stays equal.
//
// The AI and the voices didn't stay equal: GPT-4o wrote those 11 guides, and Claude writes today's. So
// new guides are also replayed with what Claude and the voices take now, which was measured with real
// requests (claude.mjs) and in live traces (also in recorded.json). When the prompt, the model or a
// voice changes, those have to be measured again.
//
// Every request gets a server process of its own, as on the live backend, where nobody else was
// asking at that moment.

import { fork } from "node:child_process";
import { createRequire } from "node:module";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const recorded = JSON.parse(readFileSync(join(here, "recorded.json"), "utf8"));
const request = (kind) => (profile, i) => ({ kind, i, profile });
/** A new guide as it's made now: what Claude and the voices took lately, and everything else as recorded. */
const today = recorded.claude.replies.map((reply, n) => {
  const profile = recorded.new[n % recorded.new.length];
  return {
    ...profile, voice: recorded.voices[profile.tier],
    speech: { characters: reply.spoken, summary: reply.summary, first: reply.first ?? reply.opening, opening: reply.opening, intro: reply.intro },
    llm: {
      beginning: { firstText: reply.firstTextMs, words: reply.wordsMs, opening: reply.openingMs, total: reply.beginningMs },
      outputTokens: reply.outputTokens,
      rest: { firstText: reply.restFirstTextMs - reply.beginningMs, total: reply.totalMs - reply.beginningMs },
    },
  };
});
/** In two of the four, the old server also searched for missing photos. It did that once per guide, so
 *  that's not what opening one usually took. */
const saved = recorded.saved.map((profile) => ({ ...profile, missingPhotos: false }));
const SETS = {
  /** All 11 as they were. The old code has to take as long as it did in production, or the replay is wrong. */
  asRecorded: [...recorded.saved.map(request("saved")), ...recorded.new.map(request("new"))],
  /** Saved guides, when the server is awake: connected to the database, and it knows Google's sign-in keys. */
  awake: saved.map((p) => ({ ...p, auth: 1.5, db: { ...p.db, firstRead: null } })).map(request("saved")),
  /** Saved guides, when the server has only just started and connects first. */
  justStarted: saved.filter((p) => p.db.firstRead).map(request("saved")),
  /** New guides with today's AI and voices. */
  today: today.map(request("new")),
  /** The same, as if the database, Google, Wikipedia and storage answered in no time. What's left is the
   *  AI's time and about 0.15 s of our own. */
  onlyAI: today.map((p) => ({
    ...p, auth: 0, db: { firstRead: 0, read: 0, commit: 0, write: 0 }, places: 0, wikiApi: 0, wikiSummary: 0,
    commons: [0], upload: { ...p.upload, ms: 0 },
  })).map(request("new")),
};

// ---- One request to one version of the backend, in its own process ----------------------------------

async function serveOne(dir, { kind, i, profile }) {
  const require = createRequire(join(dir, "package.json"));
  const { requests, guideText } = createRequire(import.meta.url)("./services.cjs");
  const backend = require(join(dir, "lib/index.js"));
  const express = require("express");

  const state = { docs: new Map(), spoken: 0, modelCalls: 0, commonsCalls: 0 };
  state.articleHasItsName = i % 5 !== 4; // true for 36 of 45 real places with an article (articles.mjs)
  state.docs.set("users/bench-user", { usedDays: [new Date().toISOString().slice(0, 10)] });
  if (kind === "saved") {
    const photos = profile.missingPhotos ? [] : [{ url: "https://example.org/p.jpg" }];
    state.docs.set(`places/${PLACE_ID}`, { ...guideText({ characters: 1665 }), photos, audio_url: "https://example.org/a.mp3", meta: { sources: ["https://en.wikipedia.org/wiki/The_Clock_Tower"] } });
  }
  let closed;
  const finished = new Promise((r) => { closed = r; });
  const app = express();
  app.use(express.json());
  app.post("/", (req, res) => requests.run({ profile, state }, () => {
    res.on("close", closed);
    return backend.streamPlaceContent(req, res);
  }));
  const server = app.listen(0, "127.0.0.1");
  await new Promise((r) => server.once("listening", r));

  // Wait until every process has loaded, so none is timed while others keep the computer busy.
  await new Promise((go) => { process.once("message", go); process.send({ ready: true }); });
  const seen = await watch(`http://127.0.0.1:${server.address().port}/`);
  await finished;
  const trace = [...state.docs.entries()].find(([k]) => k.startsWith("traces/"))?.[1];
  return {
    kind, i, tier: profile.tier ?? null, production: profile.production, seen,
    spoken: state.spoken, modelCalls: state.modelCalls, commonsCalls: state.commonsCalls,
    savedGuide: state.docs.has(`places/${PLACE_ID}`),
    steps: trace?.spans.map((s) => [s.name, Math.round(s.startOffsetMs), Math.round(s.durationMs)]),
    milestones: trace?.milestones ?? null,
  };
}

const PLACE_ID = "ChIJ_bench_place_000000000";

/** Reads the reply the way the phone does and notes when each thing first arrives. */
async function watch(url) {
  const { request } = await import("node:http"); // not fetch: that one is replaced
  const body = JSON.stringify({ place_id: PLACE_ID, name: "The Clock Tower", lat: 51.5, lng: -0.12, types: ["tourist_attraction"], locality: "", tz_offset_minutes: 0 });
  const began = performance.now();
  const seen = { firstWords: null, photos: null, audio: null, openings: [], text: null, whole: null, closed: null };
  const mark = (key) => { seen[key] ??= performance.now() - began; };
  const readable = []; // how much of the guide could be read, and when
  await new Promise((resolveAll, reject) => {
    const req = request(url, { method: "POST", headers: { "content-type": "application/json", authorization: "Bearer bench" } }, (res) => {
      if (res.statusCode !== 200) reject(new Error(`HTTP ${res.statusCode}`));
      let buffer = "";
      res.setEncoding("utf8");
      res.on("data", (chunk) => {
        buffer += chunk;
        for (let end; (end = buffer.indexOf("\n\n")) >= 0; buffer = buffer.slice(end + 2)) {
          if (!buffer.startsWith("data:")) continue; // a comment: the reply has begun
          const event = JSON.parse(buffer.slice(5, end));
          const c = event.content ?? {};
          if (event.type === "error") reject(new Error("the backend sent an error event"));
          if (c.summary || c.tour_guide_intro) mark("firstWords");
          if (event.photos?.length || c.photos?.length) mark("photos");
          if (event.type === "audio" || c.audio_url) mark("audio");
          if (event.type === "audio") seen.openings.push({ at: performance.now() - began, ms: event.audio_intro_ms });
          if (event.content) readable.push({ at: performance.now() - began, letters: letters(c) });
          if (event.type === "complete") seen.whole = performance.now() - began;
        }
      });
      res.on("end", () => { mark("closed"); resolveAll(); });
      res.on("error", reject);
    });
    req.on("error", reject);
    req.end(body);
  });
  // Both versions send the text while it's being written. The old one often kept the last sentence
  // for its final message, which waits for the narration, so what counts is when 90% was there.
  const all = Math.max(...readable.map((r) => r.letters));
  seen.text = readable.find((r) => r.letters >= 0.9 * all)?.at ?? null;
  return seen;
}

const SECTIONS = ["summary", "tour_guide_intro", "history", "significance", "stories", "pop_culture", "fun_facts", "details", "visiting_tips"];
/** Letters in the parts of a guide that people read. */
function letters(content) {
  const count = (v) => (typeof v === "string" ? v.length : v && typeof v === "object" ? Object.values(v).reduce((n, x) => n + count(x), 0) : 0);
  return SECTIONS.reduce((n, section) => n + count(content[section]), 0);
}

if (process.argv[2] === "--serve") {
  // firebase-functions logs to the console; keep the report readable.
  process.stdout.write = process.stderr.write = () => true;
  serveOne(process.argv[3], SETS[process.argv[4]][Number(process.argv[5])]).then(
    (result) => process.send({ result }, () => process.exit(0)),
    (err) => process.send({ error: String(err?.stack ?? err) }, () => process.exit(1)),
  );
} else {
  await main();
}

// ---- The comparison ------------------------------------------------------------------------------

/** Starts a process for each request, and resolves when all have loaded, to a function that runs them. */
async function prepare(dir, set) {
  const children = await Promise.all(SETS[set].map((_, n) => new Promise((ready, reject) => {
    const child = fork(fileURLToPath(import.meta.url), ["--serve", resolve(dir), set, String(n)], { execArgv: ["--require", join(here, "services.cjs")], silent: true });
    child.once("message", (m) => (m.ready ? ready(child) : reject(new Error(m.error))));
    child.once("exit", (code) => reject(new Error(`a replay of ${dir} exited with ${code}`)));
  })));
  // Two tenths of a second apart, so they don't get in each other's way while they start.
  return () => Promise.all(children.map((child, n) => new Promise((done, reject) => {
    child.once("message", (m) => (m.error ? reject(new Error(m.error)) : done(m.result)));
    setTimeout(() => child.send("go"), n * 200);
  })));
}

/** Runs a set through this version and, a moment apart, through the old one if there is one. */
async function replay(set, beforeDir) {
  const runAfter = await prepare(join(here, ".."), set);
  const runBefore = beforeDir ? await prepare(beforeDir, set) : async () => null;
  const [after, before] = await Promise.all([runAfter(), new Promise((r) => setTimeout(r, 100)).then(runBefore)]);
  return { after, before };
}

/** How long the app has nothing to play, for someone who taps Listen before the opening is there. */
function silence({ openings, whole }) {
  const parts = [...openings, { at: whole, ms: Infinity }];
  let at = openings[0].at, heard = 0, silent = 0;
  while (heard < Infinity) {
    const longer = parts.filter((part) => part.ms > heard);
    const next = longer.findLast((part) => part.at <= at) ?? longer[0];
    silent += Math.max(0, next.at - at);
    at = Math.max(at, next.at) + next.ms - heard;
    heard = next.ms;
  }
  return silent;
}

/** The middle value (halfway between the two in the middle, if there are two) and the slowest. */
function summarize(values) {
  if (values.includes(null)) throw new Error("Something never arrived, so there is no time for it.");
  const sorted = [...values].sort((a, b) => a - b);
  const half = sorted.length / 2;
  return { median: (sorted[Math.ceil(half) - 1] + sorted[Math.floor(half)]) / 2, slowest: sorted.at(-1) };
}

async function main() {
  const arg = (name) => { const i = process.argv.indexOf(name); return i > 0 ? process.argv[i + 1] : null; };
  const beforeDir = arg("--before");
  const { after, before } = await replay("asRecorded", beforeDir);
  const awake = await replay("awake", beforeDir), justStarted = await replay("justStarted", beforeDir);
  const now = await replay("today", null), onlyAI = await replay("onlyAI", null);
  const ms = (v) => (v == null ? "-" : `${(v / 1000).toFixed(2)}s`).padStart(8);

  if (before) {
    console.log("\nDoes the replay match production? (old code, total time)");
    for (const r of before) {
      const off = (r.seen.closed / r.production.totalMs - 1) * 100;
      console.log(`  ${r.kind.padEnd(5)} ${String(r.i + 1).padStart(2)}  production ${ms(r.production.totalMs)}  replay ${ms(r.seen.closed)}  ${off >= 0 ? "+" : ""}${off.toFixed(1)}%`);
    }
  }
  // Today's ten guides are made from the seven recorded requests, three of them used twice. The old times are
  // counted the same way, so both sides have the same places.
  const sameTen = (runs) => runs && now.after.map(({ i }) => runs.find((r) => r.kind === "new" && r.i === i % recorded.new.length));
  const written = { after: now.after, before: sameTen(before), limit: onlyAI.after, sameAI: sameTen(after) };
  /** Famous places have ElevenLabs' voice and all others OpenAI's, which needs longer. */
  const spokenBy = (tier) => Object.fromEntries(Object.entries(written).map(([version, runs]) => [version, runs?.filter((r) => r.tier === tier)]));
  const lines = [
    // A saved guide is on screen at the first "complete"; a later one only adds photos.
    ["saved_guide", awake, (seen) => seen.text, "Open a saved guide"],
    ["saved_guide_new_server", justStarted, (seen) => seen.text, "Open a saved guide, server just started"],
    ["new_guide_first_words", written, (seen) => seen.firstWords, "New guide: first words"],
    // The old code sent the photos with its last message. Six of the seven recorded guides have none, because
    // of a bug that was fixed on December 4, so for those that message counts.
    ["new_guide_photos", written, (seen) => seen.photos ?? seen.whole, "New guide: photos"],
    ["new_guide_listen_famous", spokenBy("premium"), (seen) => seen.audio, "New guide: narration can start, famous"],
    ["new_guide_listen_other", spokenBy("standard"), (seen) => seen.audio, "New guide: narration can start, others"],
    ["new_guide_text", written, (seen) => seen.text, "New guide: nearly all the text (90%)"],
    ["new_guide_everything", written, (seen) => seen.whole, "New guide: everything, narration included"],
  ];
  console.log("\nWhat a person waits for (median / slowest, server time without the phone's own network)");
  const actions = [];
  for (const [id, runs, when, label] of lines) {
    const [a, b, l, s] = [runs.after, runs.before, runs.limit, runs.sameAI].map((version) => version && { ...summarize(version.map((r) => when(r.seen))), n: version.length });
    const stat = (v) => (v ? { p50Ms: Math.round(v.median), p95Ms: Math.round(v.slowest), n: v.n } : undefined);
    const times = (v) => (b && v ? `${(b.median / v.median).toFixed(1)}x` : "").padStart(6);
    console.log(`  ${label.padEnd(44)} before ${ms(b?.median)} / ${ms(b?.slowest)}   after ${ms(a.median)} / ${ms(a.slowest)} ${times(a)}   only the AI ${ms(l?.median)} / ${ms(l?.slowest)} ${times(l)}   with the old AI ${ms(s?.median)} ${times(s)}`);
    actions.push({ id, label, before: stat(b), after: stat(a), limit: stat(l), sameAI: stat(s), target: 10 });
  }

  // The app plays the opening first and goes on in a longer one, so the next has to be there before that is over.
  console.log("\nHow long is it silent for someone who listens from the first moment, until the whole narration is there?");
  for (const { i, tier, seen } of written.after) {
    const openings = seen.openings.map(({ at, ms: length }) => `${ms(length).trim()} at ${ms(at).trim()}`).join(", ");
    console.log(`  new ${i + 1} (${tier})  silent for ${ms(silence(seen))}   openings: ${openings}. The whole narration is there at ${ms(seen.whole).trim()}`);
  }
  if (process.argv.includes("--steps")) {
    const runs = [...after.map((r) => ["as recorded", r]), ...now.after.map((r) => ["with today's AI and voices", r])];
    for (const [which, r] of runs) {
      console.log(`\n${r.kind} ${r.i + 1}, ${which}: ${JSON.stringify(r.seen, (k, v) => (typeof v === "number" ? Math.round(v) : v))} spoken=${r.spoken} model=${r.modelCalls} commons=${r.commonsCalls} saved=${r.savedGuide} milestones=${JSON.stringify(r.milestones)}`);
      for (const [name, start, duration] of r.steps ?? []) console.log(`   ${String(start).padStart(6)} +${String(duration).padEnd(6)} ${name}`);
    }
  }
  const file = arg("--write");
  if (file) {
    mkdirSync(dirname(resolve(file)), { recursive: true });
    writeFileSync(file, `${JSON.stringify({
      measuredAt: new Date().toISOString().slice(0, 10),
      method: "11 requests recorded from the live backend between December 4 and 13, 2026, replayed through the old and the new code (functions/bench/replay.mjs). Server time, without the phone's own network. Saved guides: without the search for missing photos that two of them came with, and without connecting to the database unless the server has just started. New guides, before: as recorded, written by GPT-4o. The old code found no photos in six of the seven, because of a bug that was fixed on December 4, so for those the photos' time is when its last message came, the one that brings them. New guides, after: with the times that Claude and the voices took on December 25, 2026 (claude and voices in recorded.json), 5 s for the web search, 0.1 s for a Wikipedia article with all of its text, and everything else as recorded. The ten guides come from the seven recorded requests, three of them used twice, and before counts the same ten. Eight of the ten have an article under their own name, like 36 of 45 real places that we looked up (functions/bench/articles.mjs). The other two need the search. limit: the same, as if the database, Google, Wikipedia and storage answered in no time, so what's left is the AI's time and about 0.15 s of our own. sameAI: the new code, but with GPT-4o and the voices at their recorded speed.",
      actions,
    }, null, 2)}\n`);
  }
}

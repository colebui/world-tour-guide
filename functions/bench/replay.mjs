// Replays real guide requests through the backend and times what a person waits for.
//
//   npm run build && node bench/replay.mjs                     this version
//   node bench/replay.mjs --before /path/to/old/functions      compared with an older build
//   add --steps to see every step of every request, or --write <file> to save the comparison
//
// The handlers are the real ones. The services around them (Firestore, Google, Wikipedia, the
// model, narration, storage) are stand-ins that take exactly as long as they took in 11 requests
// recorded from the live backend (recorded.json). So it costs nothing, gives the same answer every
// time, and shows what a change in OUR code does while everything else stays equal. It can't show
// a service getting faster or slower: that takes production traces. In particular, GPT-4o wrote the
// recorded guides, so the model here writes at GPT-4o's speed. Claude's shows after a deploy.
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
const cases = [
  ...recorded.saved.map((profile, i) => ({ kind: "saved", i, profile })),
  ...recorded.new.map((profile, i) => ({ kind: "new", i, profile })),
];

// ---- One request to one version of the backend, in its own process ----------------------------------

async function serveOne(dir, { kind, i, profile }) {
  const require = createRequire(join(dir, "package.json"));
  const { requests, guideText } = createRequire(import.meta.url)("./services.cjs");
  const backend = require(join(dir, "lib/index.js"));
  const express = require("express");

  const state = { docs: new Map(), spoken: 0, modelCalls: 0, commonsCalls: 0 };
  state.docs.set("users/bench-user", { usedDays: [new Date().toISOString().slice(0, 10)] });
  if (kind === "saved") {
    const photos = profile.missingPhotos ? [] : [{ url: "https://example.org/p.jpg" }];
    state.docs.set(`places/${PLACE_ID}`, { ...guideText(1665), photos, audio_url: "https://example.org/a.mp3", meta: { sources: ["https://en.wikipedia.org/wiki/The_Clock_Tower"] } });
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
  const seen = { firstWords: null, photos: null, audio: null, openingMs: null, text: null, whole: null, closed: null };
  const mark = (key) => { seen[key] ??= performance.now() - began; };
  await new Promise((resolveAll, reject) => {
    const req = request(url, { method: "POST", headers: { "content-type": "application/json", authorization: "Bearer bench" } }, (res) => {
      if (res.statusCode !== 200) reject(new Error(`HTTP ${res.statusCode}`));
      let buffer = "";
      res.setEncoding("utf8");
      res.on("data", (chunk) => {
        buffer += chunk;
        for (let end; (end = buffer.indexOf("\n\n")) >= 0; buffer = buffer.slice(end + 2)) {
          const event = JSON.parse(buffer.slice(5, end));
          const c = event.content ?? {};
          if (event.type === "error") reject(new Error("the backend sent an error event"));
          if (c.summary || c.tour_guide_intro) mark("firstWords");
          if (event.photos?.length || c.photos?.length) mark("photos");
          if (event.type === "audio" || c.audio_url) mark("audio");
          if (event.type === "audio") seen.openingMs = event.audio_intro_ms;
          if (event.type === "complete") { mark("text"); seen.whole = performance.now() - began; }
        }
      });
      res.on("end", () => { mark("closed"); resolveAll(); });
      res.on("error", reject);
    });
    req.on("error", reject);
    req.end(body);
  });
  return seen;
}

if (process.argv[2] === "--serve") {
  // firebase-functions logs to the console; keep the report readable.
  process.stdout.write = process.stderr.write = () => true;
  serveOne(process.argv[3], cases[Number(process.argv[4])]).then(
    (result) => process.send({ result }, () => process.exit(0)),
    (err) => process.send({ error: String(err?.stack ?? err) }, () => process.exit(1)),
  );
} else {
  await main();
}

// ---- The comparison ------------------------------------------------------------------------------

/** Starts a process for each request, and resolves when all have loaded, to a function that runs them. */
async function prepare(dir) {
  const children = await Promise.all(cases.map((_, n) => new Promise((ready, reject) => {
    const child = fork(fileURLToPath(import.meta.url), ["--serve", resolve(dir), String(n)], { execArgv: ["--require", join(here, "services.cjs")], silent: true });
    child.once("message", (m) => (m.ready ? ready(child) : reject(new Error(m.error))));
    child.once("exit", (code) => reject(new Error(`a replay of ${dir} exited with ${code}`)));
  })));
  // Two tenths of a second apart, so they don't get in each other's way while they start.
  return () => Promise.all(children.map((child, n) => new Promise((done, reject) => {
    child.once("message", (m) => (m.error ? reject(new Error(m.error)) : done(m.result)));
    setTimeout(() => child.send("go"), n * 200);
  })));
}

/** Nearest-rank percentile: always one of the measured values, which suits a handful of samples. */
function percentile(values, p) {
  const sorted = values.filter((v) => v != null).sort((a, b) => a - b);
  return sorted.length ? sorted[Math.max(0, Math.ceil((p / 100) * sorted.length) - 1)] : null;
}

async function main() {
  const arg = (name) => { const i = process.argv.indexOf(name); return i > 0 ? process.argv[i + 1] : null; };
  const beforeDir = arg("--before");
  const runAfter = await prepare(join(here, ".."));
  const runBefore = beforeDir ? await prepare(beforeDir) : async () => null;
  const [after, before] = await Promise.all([runAfter(), new Promise((r) => setTimeout(r, 100)).then(runBefore)]);
  const ms = (v) => (v == null ? "-" : `${(v / 1000).toFixed(2)}s`).padStart(8);

  if (before) {
    console.log("\nDoes the replay match production? (old code, total time)");
    for (const r of before) {
      const off = (r.seen.closed / r.production.totalMs - 1) * 100;
      console.log(`  ${r.kind.padEnd(5)} ${String(r.i + 1).padStart(2)}  production ${ms(r.production.totalMs)}  replay ${ms(r.seen.closed)}  ${off >= 0 ? "+" : ""}${off.toFixed(1)}%`);
    }
  }
  const lines = [
    // A saved guide is on screen at the first "complete"; a later one only adds photos.
    ["saved_guide_open", "saved", (seen) => seen.text, "Open a saved guide"],
    ["new_guide_first_words", "new", (seen) => seen.firstWords, "New guide: first words"],
    // When there are none, people know that once everything else is there.
    ["new_guide_photos", "new", (seen) => seen.photos ?? seen.whole, "New guide: photos"],
    ["new_guide_listen", "new", (seen) => seen.audio, "New guide: narration can start"],
    ["new_guide_text", "new", (seen) => seen.text, "New guide: all the text"],
    ["new_guide_everything", "new", (seen) => seen.whole, "New guide: everything, narration included"],
  ];
  console.log("\nWhat a person waits for (median / slowest, server time without the phone's own network)");
  const actions = [];
  for (const [id, kind, when, label] of lines) {
    const pick = (runs) => runs?.filter((r) => r.kind === kind).map((r) => when(r.seen));
    const a = pick(after), b = pick(before);
    const stat = (v) => v && { p50Ms: Math.round(percentile(v, 50)), p95Ms: Math.round(percentile(v, 95)), n: v.length };
    const speedup = b && percentile(b, 50) / percentile(a, 50);
    console.log(`  ${label.padEnd(44)} before ${ms(b && percentile(b, 50))} / ${ms(b && percentile(b, 95))}   after ${ms(percentile(a, 50))} / ${ms(percentile(a, 95))}   ${speedup ? `${speedup.toFixed(1)}x` : ""}`);
    actions.push({ id, label, before: stat(b), after: stat(a), target: 10 });
  }

  // The app plays the opening first, so the rest has to be there before the opening is over.
  console.log("\nIs the whole narration ready before the opening has been played?");
  for (const { i, tier, seen } of after.filter((r) => r.kind === "new")) {
    const spare = seen.audio + seen.openingMs - seen.whole;
    console.log(`  new ${i + 1} (${tier})  opening plays from ${ms(seen.audio)} to ${ms(seen.audio + seen.openingMs)}, the rest is there at ${ms(seen.whole)}  ${spare > 0 ? "yes" : "NO"}`);
  }
  if (process.argv.includes("--steps")) {
    for (const r of after) {
      console.log(`\n${r.kind} ${r.i + 1}: ${JSON.stringify(r.seen, (k, v) => (typeof v === "number" ? Math.round(v) : v))} spoken=${r.spoken} model=${r.modelCalls} commons=${r.commonsCalls} saved=${r.savedGuide} milestones=${JSON.stringify(r.milestones)}`);
      for (const [name, start, duration] of r.steps ?? []) console.log(`   ${String(start).padStart(6)} +${String(duration).padEnd(6)} ${name}`);
    }
  }
  const file = arg("--write");
  if (file) {
    mkdirSync(dirname(resolve(file)), { recursive: true });
    writeFileSync(file, `${JSON.stringify({
      measuredAt: new Date().toISOString().slice(0, 10),
      method: "11 requests recorded from the live backend between December 4 and 13, 2026, replayed through the old and the new code (functions/bench/replay.mjs). Server time, without the phone's own network. The model writes at the speed of the recorded GPT-4o.",
      actions,
    }, null, 2)}\n`);
  }
}

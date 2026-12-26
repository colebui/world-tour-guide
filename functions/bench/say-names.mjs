// Adds a line with the names that locals say differently to guides that were written ahead (the [say] section, see
// functions/src/guideText.ts). Only the voice gets it. Asks nobody anything and costs nothing.
//
//   node say-names.mjs <functions folder, built> <list of names.json> <where the changed copies go, or "-" to only look> <folder with guides/> [<another one>]
//
// Never changes the folders it reads, and writes only the guides that get such a line. The list:
//   { "names": [{ "city": "Austin", "name": "Guadalupe", "said": "Gwada-loop", "not": [<page ids>] }], "guides": { "<page id>": "Gruene = Green" } }
// The line goes right after [tone]. A server from before December 26, 2026 doesn't know it, and takes it for a part of
// the tone there, which does no harm. Every changed guide is read again and has to be the same as before on the screen.
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";

const [functions, listFile, to, ...from] = process.argv.slice(2);
if (!from.length) throw new Error("say-names.mjs <functions folder> <names.json> <new folder or -> <folder with guides/> [...]");
const require = createRequire(import.meta.url);
const { finishGuide, forVoice, readSections, toAnnouncements, toChapter, toPronunciations } = require(resolve(functions, "lib/guideText.js"));
const { parsePrepared } = require(resolve(functions, "lib/prepared.js"));
const list = JSON.parse(readFileSync(listFile, "utf8"));
if (to !== "-" && existsSync(to)) throw new Error(`${to} is there already`);

const spokenIn = (sections, name) => [...sections.flatMap((s) => toChapter(s)?.spoken ?? []), toAnnouncements(sections, name).nearby];
const count = { read: 0, changed: 0 }, perName = new Map(), used = new Set();
for (const dir of from) {
  const skip = existsSync(join(dir, "not-places.json")) ? JSON.parse(readFileSync(join(dir, "not-places.json"), "utf8")) : {};
  for (const file of readdirSync(join(dir, "guides")).filter((f) => f.endsWith(".json"))) {
    const row = JSON.parse(readFileSync(join(dir, "guides", file), "utf8")), { place, reply } = row, id = String(place.id);
    if (id in skip) continue;
    count.read++;
    const before = readSections(reply, true);
    if (before.some((s) => s.label === "say")) throw new Error(`${id} ${place.name} has such a line already`);
    const texts = spokenIn(before, place.name);
    const own = toPronunciations({ label: "say", heading: list.guides[id] ?? "", body: "", done: true });
    if (id in list.guides) { used.add(id); if (!own.length) throw new Error(`${id}: can't read "${list.guides[id]}"`); }
    const byCity = list.names.filter((n) => place.city.startsWith(n.city) && !n.not?.includes(place.id) && !own.some((o) => o.name === n.name));
    // Only what changes something in this guide. A longer name comes first, as in "Houston Street" and "Houston".
    const pairs = [...own, ...byCity].filter((pair) => texts.some((text) => forVoice(text, [pair]) !== text));
    for (const pair of own) {
      if (!pairs.includes(pair)) console.log(`\n${id} ${place.name}: "${pair.name}" isn't in it. It has: ${texts.flatMap((t) => t.split(/(?<=[.!?…]["'”’)]*\s)/)).filter((t) => t.includes(pair.name.split(" ").at(-1))).join(" / ")}`);
    }
    if (!pairs.length) continue;
    const line = `[say] ${pairs.map(({ name, said }) => `${name} = ${said}`).join("; ")}`;
    const tone = /^([\s\S]*?\[tone\][^\n]*\n)/i.exec(reply);
    if (!tone) throw new Error(`${id} ${place.name} doesn't begin with a tone`);
    const next = reply.replace(tone[1], () => `${tone[1]}${line}\n`), after = readSections(next, true);
    if (!isDeepStrictEqual(finishGuide(after), finishGuide(before))) throw new Error(`${id} ${place.name} isn't the same on the screen`);
    parsePrepared({ guides: [{ title: place.title, reply: next, pages: [], model: row.meta.model, promptVersion: row.meta.prompt_version }] });
    const names = after.filter((s) => s.label === "say").flatMap(toPronunciations);
    if (names.length !== pairs.length) throw new Error(`${id} ${place.name}: "${line}" is read as ${JSON.stringify(names)}`);
    count.changed++;
    for (const { name } of pairs) perName.set(name, (perName.get(name) ?? 0) + 1);
    console.log(`\n${id} ${place.name} (${place.city.split(",")[0]}) ${line}`);
    for (const text of texts) {
      const spoken = forVoice(text, names);
      if (spoken === text) continue;
      const [was, is] = [text, spoken].map((t) => t.split(/(?<=[.!?…]["'”’)]*\s)/));
      was.forEach((sentence, i) => { if (sentence !== is[i]) console.log(`   ${is[i].trim()}`); });
    }
    if (to === "-") continue;
    for (const sub of ["guides", "finds"]) mkdirSync(join(to, sub), { recursive: true });
    writeFileSync(join(to, "guides", file), JSON.stringify({ ...row, reply: next }, null, 1));
    if (existsSync(join(dir, "finds", file))) cpSync(join(dir, "finds", file), join(to, "finds", file));
  }
}
const missing = Object.keys(list.guides).filter((id) => !used.has(id));
console.log(`\n${JSON.stringify(count)} ${JSON.stringify(Object.fromEntries([...perName].sort((a, b) => b[1] - a[1])))}`);
if (missing.length) console.log(`Not found: ${missing.join(", ")}`);

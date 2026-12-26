// Hands guides from guides.mjs to the live backend, which uses each one when somebody is the first to
// open its place (src/prepared.ts), and then what the batch made and cost, for the admin console. Costs nothing by itself.
//
//   ADMIN_API_URL=... ADMIN_API_KEY=... node batch/import.mjs --dir ~/world-guide-batch --actor cole [--texts off] [--yes]
//
// Without --yes it only says what it would send. If <dir>/not-places.json has { "<page id>": "why" },
// those are left out. Sending a guide again replaces it. With "--texts off" it doesn't send the guides,
// only what the batch made and cost. That is kept by the folder's name, so sending it again replaces it too.

import { existsSync, readFileSync, readdirSync } from "node:fs";
import { createRequire } from "node:module";
import { basename, join, resolve } from "node:path";
import { options } from "./shared.mjs";

const { parsePrepared, parseBatch } = createRequire(import.meta.url)("../lib/prepared.js");
const { dir, actor, texts, yes } = options({ dir: null, actor: null, texts: "on" });
const AT_ONCE = 100;
const readJson = (file) => JSON.parse(readFileSync(file, "utf8"));

const skip = existsSync(join(dir, "not-places.json")) ? readJson(join(dir, "not-places.json")) : {};
const guides = [], wrong = [], times = [], cities = {}, files = readdirSync(join(dir, "guides")).filter((f) => f.endsWith(".json"));
let costUsd = 0;
for (const name of files) {
  const { place, reply, meta } = readJson(join(dir, "guides", name));
  const file = join(dir, "finds", name), looked = existsSync(file) ? readJson(file) : { finds: [] };
  costUsd += (meta.cost_usd ?? 0) + (looked.costUsd ?? 0);
  times.push(meta.generated_at);
  if (name.replace(".json", "") in skip) continue;
  const guide = { title: place.title, reply, pages: looked.finds.map((find) => find.url), model: meta.model, promptVersion: meta.prompt_version };
  try {
    guides.push(...parsePrepared({ guides: [guide] }));
    cities[place.city] = (cities[place.city] ?? 0) + 1;
  } catch (err) { wrong.push(`${place.name}: ${err.message}`); }
}
if (!guides.length) throw new Error("There are no guides to send.");

// The list of everything that was paid for also has the replies that can't be used, and look-ups without a guide.
const paid = existsSync(join(dir, "spent.jsonl")) ? readFileSync(join(dir, "spent.jsonl"), "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line)) : null;
times.sort();
const batch = {
  id: basename(resolve(dir)), startedAt: times[0], endedAt: times.at(-1),
  guides: guides.length, leftOut: files.length - guides.length, failed: paid?.filter((line) => line.problem).length ?? 0,
  costUsd: Number((paid ? paid.reduce((sum, line) => sum + line.usd, 0) : costUsd).toFixed(4)),
  model: guides.at(-1).model, promptVersion: guides.at(-1).promptVersion,
  cities: Object.entries(cities).map(([city, n]) => ({ city, guides: n })).sort((a, b) => b.guides - a.guides),
};
parseBatch({ batch }); // better now than after sending everything

console.log(`${guides.length} guides${texts === "on" ? " to send" : ", which aren't sent"}, ${files.length - guides.length - wrong.length} left out, ${wrong.length} that can't be used.`, wrong.slice(0, 20).join("\n"));
console.log(`"${batch.id}": ${batch.cities.length} cities, $${batch.costUsd.toFixed(2)}${paid ? "" : " (spent.jsonl isn't there, so without what couldn't be used)"}, ${batch.failed} replies that couldn't be used.`);
if (!yes) { console.log("Nothing was sent. Add --yes to send them."); process.exit(0); }

async function send(path, body) {
  const res = await fetch(`${process.env.ADMIN_API_URL}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${process.env.ADMIN_API_KEY}` },
    body: JSON.stringify({ actor: { id: actor }, ...body }),
  });
  if (!res.ok) throw new Error(`${path} said ${res.status}: ${(await res.text()).slice(0, 300)}`);
}
for (let i = 0; i < guides.length && texts === "on"; i += AT_ONCE) {
  await send("/guides/prepare", { guides: guides.slice(i, i + AT_ONCE) });
  console.log(`${Math.min(i + AT_ONCE, guides.length)} of ${guides.length} sent`);
}
await send("/guides/batches", { batch });
console.log("The admin console shows the batch after its next sync.");

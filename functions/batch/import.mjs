// Hands guides from guides.mjs to the live backend, which uses each one when somebody is the first to
// open its place (src/prepared.ts). Costs nothing by itself.
//
//   ADMIN_API_URL=... ADMIN_API_KEY=... node batch/import.mjs --dir ~/world-guide-batch --actor cole [--yes]
//
// Without --yes it only says what it would send. If <dir>/not-places.json has { "<page id>": "why" },
// those are left out. Sending a guide again replaces it.

import { existsSync, readFileSync, readdirSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { options } from "./shared.mjs";

const { parsePrepared } = createRequire(import.meta.url)("../lib/prepared.js");
const { dir, actor, yes } = options({ dir: null, actor: null });
const AT_ONCE = 100;
const readJson = (file) => JSON.parse(readFileSync(file, "utf8"));

const skip = existsSync(join(dir, "not-places.json")) ? readJson(join(dir, "not-places.json")) : {};
const guides = [], wrong = [];
for (const name of readdirSync(join(dir, "guides")).filter((f) => f.endsWith(".json"))) {
  const id = name.replace(".json", "");
  if (id in skip) continue;
  const { place, reply, meta } = readJson(join(dir, "guides", name));
  const file = join(dir, "finds", name);
  const pages = existsSync(file) ? readJson(file).finds.map((find) => find.url) : [];
  const guide = { title: place.title, reply, pages, model: meta.model, promptVersion: meta.prompt_version };
  try { guides.push(...parsePrepared({ guides: [guide] })); } catch (err) { wrong.push(`${place.name}: ${err.message}`); }
}
console.log(`${guides.length} guides to send, ${Object.keys(skip).length} left out, ${wrong.length} that can't be used.`, wrong.slice(0, 20).join("\n"));
if (!yes) { console.log("Nothing was sent. Add --yes to send them."); process.exit(0); }

for (let i = 0; i < guides.length; i += AT_ONCE) {
  const res = await fetch(`${process.env.ADMIN_API_URL}/guides/prepare`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${process.env.ADMIN_API_KEY}` },
    body: JSON.stringify({ actor: { id: actor }, guides: guides.slice(i, i + AT_ONCE) }),
  });
  if (!res.ok) throw new Error(`Stopped at ${i}: ${res.status} ${(await res.text()).slice(0, 300)}`);
  console.log(`${Math.min(i + AT_ONCE, guides.length)} of ${guides.length} sent`);
}

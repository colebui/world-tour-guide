// Adds photos to guides that were written with guides.mjs. Free: they come from Wikimedia Commons.
//
//   node batch/pictures.mjs --dir ~/world-guide-batch
//
// The app chooses photos the same way (src/photos.ts), but asks several times for every place. This
// asks about 50 at once. Run it again to go on where it stopped.

import { readFileSync, readdirSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { options, save } from "./shared.mjs";
import { PER_REQUEST, sources, wikipedia } from "./wikipedia.mjs";

const require = createRequire(import.meta.url);
const { pickCandidates, rank, IMAGE_INFO, PHOTOS_VERSION } = require("../lib/photos.js");
const { keyWords } = require("../lib/wikipedia.js");

const { dir } = options({ dir: null });
const folder = join(dir, "guides");
const file = (id) => join(folder, `${id}.json`);
const read = (id) => JSON.parse(readFileSync(file(id), "utf8"));
const ids = readdirSync(folder).filter((f) => f.endsWith(".json")).map((f) => Number(f.replace(".json", ""))).filter((id) => !read(id).photos);
const parts = (items) => Array.from({ length: Math.ceil(items.length / PER_REQUEST) }, (_, i) => items.slice(i * PER_REQUEST, (i + 1) * PER_REQUEST));
const titleOf = (name) => `File:${name.replace(/_/g, " ").trim().replace(/^./, (c) => c.toUpperCase())}`;

console.log(`${ids.length} guides without photos`);
let done = 0, found = 0;
for (const some of parts(ids)) {
  const texts = await sources(some);
  // Which picture is an article's main one.
  const main = new Map();
  const { query } = await wikipedia({ prop: "pageimages", piprop: "name", pilimit: "50", pageids: some.join("|") });
  for (const page of query?.pages ?? []) if (page.pageimage) main.set(page.pageid, titleOf(page.pageimage));

  const chosen = new Map();
  for (const id of some) {
    const { place } = read(id), lead = main.get(id), names = [...keyWords(place.name), ...keyWords(place.title)];
    const inText = [...(texts.get(id) ?? "").matchAll(/(?:\b(?:File|Image)\s*:|=|^)\s*([^[\]|=\n{}<>:]+\.jpe?g)/gim)].map(([, name]) => titleOf(name));
    const titles = [...new Set([...(lead ? [lead] : []), ...inText])];
    chosen.set(id, { names, candidates: pickCandidates(titles.map((title) => ({ title, type: "image", leadImage: title === lead })), names) });
  }

  const files = new Map();
  for (const titles of parts([...new Set([...chosen.values()].flatMap((c) => c.candidates.map((p) => p.title)))])) {
    for (let more = {}; more;) {
      const json = await wikipedia({ titles: titles.join("|"), ...IMAGE_INFO, ...more });
      for (const page of json.query?.pages ?? []) if (page.imageinfo) files.set(page.title, page);
      more = json.continue ?? null;
    }
  }
  for (const [id, { names, candidates }] of chosen) {
    if (!texts.has(id)) continue; // no answer about this one, so it's asked about again next time
    const guide = read(id);
    const photos = rank(candidates.flatMap(({ title, leadImage }) => (files.has(title) ? [{ ...files.get(title), isLead: leadImage }] : [])), names);
    save(file(id), { ...guide, photos, meta: { ...guide.meta, photos_check_version: PHOTOS_VERSION } });
    done++;
    found += photos.length > 0;
  }
  console.log(`${new Date().toISOString().slice(11, 19)} ${done} of ${ids.length} done, ${found} with photos`);
}

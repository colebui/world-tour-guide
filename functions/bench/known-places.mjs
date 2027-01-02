// Shows which place at Google each known place got (src/knownPlaces.ts). Read through it after changing how the two are
// matched: with the wrong ID, a tap on the Eiffel Tower would open the guide of a souvenir shop.
//
//   npm run build && SCRIPT=bench/known-places.mjs bash bench/emulator/run.sh "$PWD" <firebase project>
//   add --cities austin,lisbon  --most 30
//
// run.sh needs a signed-in Firebase CLI: the functions emulator then hands over the app's own key, and nobody has to see it.
// Wikipedia and finding the IDs are free. Asking Google what is behind an ID costs 1.7 cents, after 5,000 free ones a month.

import { createRequire } from "node:module";
import { CITIES } from "../batch/cities.mjs";
import { options } from "../batch/shared.mjs";

const require = createRequire(import.meta.url);
const { goneAmong } = require("../lib/gonePlaces.js");
const { askWikipedia, idAtGoogle, isThisPlace } = require("../lib/knownPlaces.js");
const { toPlaceFacts } = require("../lib/placeDetails.js");
const { cellOf, distanceMeters } = require("../lib/trending/cells.js");
const { articleName } = require("../lib/trending/wikipediaViews.js");

const { cities, most } = options({ cities: "austin,new york,paris,lisbon,kyoto", most: "30" });
const wanted = cities.toLowerCase().split(",").map((name) => name.trim()).filter(Boolean);
const chosen = CITIES.filter(({ name }) => wanted.some((part) => name.toLowerCase().includes(part)));
if (!chosen.length) throw new Error(`None of these is in batch/cities.mjs: ${cities}`);

async function atGoogle(id) {
  const reply = await fetch(`https://places.googleapis.com/v1/places/${id}`, {
    headers: { "X-Goog-Api-Key": process.env.GOOGLE_API_KEY, "X-Goog-FieldMask": "displayName,location,types,addressComponents,businessStatus" },
  });
  if (!reply.ok) throw new Error(`Google answered ${reply.status}`);
  const { businessStatus = "OPERATIONAL", ...json } = await reply.json();
  return { ...(toPlaceFacts(json) ?? { name: "", lat: null, lng: null, types: [] }), businessStatus };
}

let all = 0, found = 0, wrong = 0, leftOut = 0, unsure = 0;
for (const city of chosen) {
  const { places, city: inWikipedia } = await askWikipedia(cellOf(city));
  const first = places.slice(0, Number(most)), gone = new Map();
  console.log(`\n${city.name}: ${places.length} places in the middle square, the first ${first.length} of them`);
  for (let i = 0; i < first.length; i += 20) {
    const answers = await goneAmong(first.slice(i, i + 20)).catch((err) => console.log(`  Wikipedia didn't say which are gone: ${err.message}`));
    for (const [page, isGone] of answers ?? []) gone.set(page, isGone);
  }
  for (const place of first) {
    const name = articleName(place.title);
    if (gone.get(place.page)) { leftOut++; console.log(`  gone  ${name}: Wikipedia says so, and nobody will see it`); continue; }
    if (!gone.has(place.page)) unsure++;
    all++;
    const id = await idAtGoogle(place, inWikipedia); // as the server asks
    if (!id) { console.log(`  -     ${name}: Google has no place that fits`); continue; }
    found++;
    const facts = await atGoogle(id), isFine = await isThisPlace(place, facts); // null when Wikipedia doesn't say what else it's called
    if (isFine === false) wrong++;
    const away = facts.lat === null ? "?" : Math.round(distanceMeters(place, facts));
    const status = facts.businessStatus === "OPERATIONAL" ? "" : `, ${facts.businessStatus}`;
    console.log(`  ${isFine ? "ok   " : isFine === null ? "?    " : "WRONG"} ${name} = ${facts.name} (${facts.types.slice(0, 3).join(", ")}), ${away} m away${status}`);
  }
}
console.log(`\n${found} of ${all} have a place at Google. Of those, ${wrong} look like another place, and no guide would be written for them.`);
console.log(`Left out, because they're gone: ${leftOut}.${unsure ? ` Wikipedia didn't say whether ${unsure} of the others are.` : ""}`);

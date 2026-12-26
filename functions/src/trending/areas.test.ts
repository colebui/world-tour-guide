import { test } from "node:test";
import assert from "node:assert/strict";
import { Timestamp } from "firebase-admin/firestore";
import { areaFor, dueParts, isLooking, nextMoney } from "./areas";
import { cellCenter } from "./cells";
import { areaText, whereIs } from "./where";

const now = Date.parse("2026-12-24T18:00:00Z");
const at = (hours: number) => Timestamp.fromMillis(now + hours * 3_600_000);

test("a new area needs everything, a known one only what has run out", () => {
  assert.deepEqual(dueParts({}, now), ["sights", "articles", "publishers", "karaoke", "trivia", "nights", "events"]);
  const rest = { publishers: at(5), karaoke: at(90), trivia: at(90), nights: at(90) };
  assert.deepEqual(dueParts({ due: { sights: at(-1), articles: at(5), ...rest } }, now), ["sights", "events"]);
  assert.deepEqual(dueParts({ due: { sights: at(1), articles: at(5), ...rest, events: at(90) } }, now), []);
  assert.deepEqual(dueParts({ due: { sights: at(1), articles: at(5), events: at(90) } }, now), Object.keys(rest), "known from before there were such searches");
  assert.deepEqual(dueParts({ due: { sights: at(1), articles: at(-1), ...rest, events: at(90) } }, now), ["articles", "publishers"], "who else wrote about the new ones");
  assert.deepEqual([{ cell: "c" }, { cell: "c", lookingUntil: at(-1) }, { cell: "c", lookingUntil: at(1) }].map((a) => isLooking(a, now)),
    [false, false, true]);
});

test("what there was no money for is tried again after three hours, or as soon as a new day brings more", () => {
  const next = (time: string) => new Date(nextMoney(Date.parse(`2026-12-26T${time}Z`))).toISOString().slice(0, 16);
  assert.deepEqual(["18:12:00", "21:12:00", "23:59:59", "00:00:00"].map(next), ["2026-12-26T21:12", "2026-12-27T00:00", "2026-12-27T00:00", "2026-12-26T03:00"]);
});

test("a step over the edge of a cell stays in the same area, a trip across town doesn't", () => {
  const known = { cell: "302_-978", lookingUntil: at(1) }; // lat 30.2 to 30.3, middle at 30.25
  const point = (lat: number) => ({ ...cellCenter(known.cell), lat });
  assert.equal(areaFor(point(30.31), [known]), known);
  assert.deepEqual(areaFor(point(30.35), [known]), { cell: "303_-978" });
  assert.deepEqual(areaFor(point(30.25), []), { cell: "302_-978" });
  assert.equal(areaFor(point(30.302), [known, { cell: "303_-978" }]).cell, "303_-978", "the nearest middle wins");
});

test("a point in the corner of a cell, 7,085 m from its middle, still has its own area", () => {
  const known = { cell: "378_-1224", lookingUntil: at(1) }; // downtown San Francisco
  assert.equal(areaFor({ lat: 37.8, lng: -122.4 }, [known]), known);
});

test("Claude is told where the area is and which day it is there", () => {
  const w = whereIs("407_-740", { city: "New York City", areas: ["SoHo, Manhattan (Neighborhood in New York City)"] }, new Date("2026-12-25T03:00:00Z"));
  assert.equal(w.timeZone, "America/New_York");
  assert.equal(areaText(w), "AREA: within 8 km of 40.75, -73.95, which includes [\"SoHo, Manhattan (Neighborhood in New York City)\"]\n" +
    "TODAY: Thursday 2026-12-24, time zone America/New_York");
  assert.match(areaText(w, true), /^AREA: \["SoHo, Manhattan \(Neighborhood in New York City\)"\]\nTODAY/);
  assert.match(areaText({ ...w, areas: [] }, true), /^AREA: within 8 km of 40.75, -73.95, /);
});

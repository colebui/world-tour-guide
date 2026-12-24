// What the phone may fetch ahead, and how phones report their timings. The routes themselves are
// tested in backend.emulator.test.ts. Run: npm test

import { test } from "node:test";
import assert from "node:assert/strict";
import { forApp } from "./guide";
import { packGuides, type SavedGuide } from "./nearbyGuides";
import { PHOTOS_VERSION } from "./photos";
import { parseTimings } from "./timings";

const PHOTO = { url: "https://example.org/a.jpg", source: "wikimedia" };
const saved = (n: number, extra: object = {}): SavedGuide =>
  ({ place_id: `place${n}`, summary: `Summary ${n}`, history: "Long ago.", photos: [PHOTO, PHOTO], meta: { sources: [] }, ...extra });
const tonight = new Date("2026-12-25T06:00:00Z");

test("whole guides go to people who can open them today, previews to everyone else", () => {
  const open = packGuides([saved(1), saved(2)], tonight);
  assert.deepEqual(open.guides[0], { place_id: "place1", summary: "Summary 1", history: "Long ago.", photos: [PHOTO, PHOTO] });
  assert.deepEqual([open.guides.length, open.previews.length, open.included_until], [2, 0, "2026-12-25T06:00:00.000Z"]);

  const closed = packGuides([saved(1), saved(2, { photos: [] })], null);
  assert.deepEqual(closed, {
    guides: [],
    previews: [{ place_id: "place1", summary: "Summary 1", photo: PHOTO }, { place_id: "place2", summary: "Summary 2", photo: null }],
    included_until: null,
  });
});

test("the likeliest twenty come whole, the rest as previews", () => {
  const { guides, previews } = packGuides(Array.from({ length: 25 }, (_, i) => saved(i)), tonight);
  assert.equal(guides.length, 20);
  assert.deepEqual(previews.map((p: any) => p.place_id), ["place20", "place21", "place22", "place23", "place24"]);
});

test("a guide that still needs photos is a preview, so that opening it looks for them", () => {
  const without = saved(1, { name: "Old mill", photos: [] });
  assert.equal(packGuides([without], tonight).previews.length, 1);
  const lookedUp = { ...without, meta: { photos_check_version: PHOTOS_VERSION } };
  assert.equal(packGuides([lookedUp], tonight).guides.length, 1);
  assert.deepEqual([without, lookedUp].map((g) => "needs_photos" in forApp(g)), [true, false], "the phone keeps the second one longer");
});

test("a report of timings keeps what makes sense and nothing else", () => {
  const { release, timings } = parseTimings({
    app_version: "1.2.0 (14)", uid: "abc",
    timings: [
      { action: "tap_to_guide", ms: 12.6, cache: "hit", network: "wifi", place_id: "ChIJsecret" },
      { action: "listen_to_sound", ms: 900, cache: "maybe", network: 5 },
      { action: "tap_to_guide", ms: -1 }, { action: "tap_to_guide", ms: "12" }, { action: "battery", ms: 5 }, null,
    ],
  });
  assert.equal(release, "1.2.0 (14)");
  assert.deepEqual(timings, [
    { action: "tap_to_guide", durationMs: 13, cache: "hit", network: "wifi" },
    { action: "listen_to_sound", durationMs: 900, cache: null, network: null },
  ]);
  assert.equal(parseTimings({ app_version: "1.0", timings: Array(200).fill({ action: "tap_to_guide", ms: 1 }) }).timings.length, 50);
  assert.throws(() => parseTimings({ timings: [] }), /app_version/);
  assert.throws(() => parseTimings({ app_version: "<b>", timings: [] }), /app_version/);
  assert.throws(() => parseTimings({ app_version: "1.0" }), /timings/);
});

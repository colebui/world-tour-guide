// What's kept of a report about someone's steps in the app. The route itself is tested in backend.emulator.test.ts.
// Run: npm test

import { test } from "node:test";
import assert from "node:assert/strict";
import { parseJourney } from "./journeys";

const journey = "3f0c1d5e-8a51-4c1a-9a57-0f6f2f1f7a10";
const step = { n: 4, at: 95, visit: 1, day: 0, used: 1, screen: "search", step: "place.opened", detail: "result" };
const report = { app_version: "2.3", journey, began: "new", age: 120, steps: [step] };
const noon = Date.parse("2026-12-29T12:00:00Z");

test("a report of steps keeps what makes sense and nothing else", () => {
  const { steps, ...rest } = parseJourney({ ...report, uid: "abc", steps: [
    { ...step, place_id: "ChIJsecret", name: "Belém Tower" },
    { ...step, n: 5, used: null, screen: null, detail: undefined }, { ...step, n: 6, used: "2", screen: "The map", detail: "Belém Tower" },
    { ...step, n: 0 }, { ...step, n: 1.5 }, { ...step, at: -1 }, { ...step, visit: 0 }, { ...step, day: "1" },
    { ...step, step: "place" }, { ...step, step: "Belém Tower" }, { ...step, step: undefined }, null,
  ] }, noon);
  assert.deepEqual(rest, { release: "2.3", journey, began: "new", startedOn: "2026-12-29" });
  const bare = { ...step, used: null, screen: null, detail: null };
  assert.deepEqual(steps, [step, { ...bare, n: 5 }, { ...bare, n: 6 }]);
  assert.equal(parseJourney({ ...report, steps: Array(300).fill(step) }).steps.length, 100);
});

test("a step nobody here has heard of is kept, so a new button in the app needs no deploy", () => {
  const { steps } = parseJourney({ ...report, steps: [{ ...step, step: "jetpack.taken_off", detail: "left_2" }] });
  assert.deepEqual([steps[0].step, steps[0].detail], ["jetpack.taken_off", "left_2"]);
});

test("the day a journey began comes from how long ago the phone says that was", () => {
  const startedOn = (age: number) => parseJourney({ ...report, age }, noon).startedOn;
  assert.deepEqual([0, 12 * 3600, 12 * 3600 + 1, 40 * 86_400].map(startedOn), ["2026-12-29", "2026-12-29", "2026-12-28", "2026-11-19"]);
});

test("something that isn't a report is refused", () => {
  const refused: [object, RegExp][] = [
    [{ app_version: "<b>" }, /app_version/], [{ journey: "abc" }, /journey/], [{ journey: journey.toUpperCase() }, /journey/],
    [{ began: "yesterday" }, /began/], [{ age: -1 }, /age/], [{ age: "9" }, /age/], [{ steps: undefined }, /steps/],
  ];
  for (const [change, about] of refused) assert.throws(() => parseJourney({ ...report, ...change }), about);
  assert.throws(() => parseJourney(undefined), /app_version/);
});

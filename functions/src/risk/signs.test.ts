// Tests for what the risk score goes by (signs.ts).
// Run: npm test

import { test } from "node:test";
import assert from "node:assert/strict";
import { addNotes, evenness, type Signs } from "./signs";

type Note = Parameters<typeof addNotes>[1][number];
const MINUTE = 60_000, HOUR = 60 * MINUTE, DAY = 24 * HOUR;
const noon = Date.parse("2026-12-26T12:00:00Z");
const note = (at: number, more: Partial<Note> = {}): Note =>
  ({ at, localDay: new Date(at).toISOString().slice(0, 10), isNew: false, refused: null, copy: null, isHosted: false, network: "net", ...more });
const add = (notes: Note[], saved: Partial<Signs> = {}, { madeAt = noon - 90 * DAY as number | null, hasOwnCalls = true } = {}) =>
  addNotes(saved, notes, { madeAt, hasOwnCalls });

test("requests are added up by day", () => {
  const { days, lately, limitDays } = add([
    note(noon - DAY, { isNew: true, copy: "phone" }),
    note(noon, { isNew: true, copy: "phone" }),
    note(noon + 1, { refused: "rate_limited", isHosted: true }),
    note(noon + HOUR, { refused: "daily_cap_reached", localDay: "2026-12-27", copy: "tablet" }),
    note(noon + 2 * HOUR, { refused: "daily_chat_cap_reached", localDay: "2026-12-27" }),
  ]);
  const usual = { rushed: 0, hosted: 0, even: 0, hasOwnCalls: true };
  assert.deepEqual(days, {
    "2026-12-25": { ...usual, asked: 1, proven: 1, burst: 1, hours: [12], copies: ["phone"] },
    "2026-12-26": { ...usual, asked: 4, proven: 2, burst: 1, rushed: 1, hosted: 1, hours: [12, 13, 14], copies: ["phone", "tablet"] },
  });
  assert.equal(lately.length, 5);
  assert.deepEqual(limitDays, ["2026-12-27"]); // that's the date where they are
});

test("it goes on from what is saved, and forgets what is older than four weeks", () => {
  const first = add([note(noon - 28 * DAY, { refused: "daily_cap_reached" }), note(noon - 27 * DAY, { refused: "daily_cap_reached" })]);
  const then = add([note(noon)], first);
  assert.deepEqual([Object.keys(then.days), then.limitDays], [["2026-11-29", "2026-12-26"], ["2026-11-29"]]);
  assert.equal(then.expiresAt.toMillis(), noon + 28 * DAY);
  assert.equal(add([note(noon + 1)], then).days["2026-12-26"].asked, 2);
});

test("the most new guides within an hour count, however the day went on", () => {
  const every = (minutes: number, times: number, from: number) => Array.from({ length: times }, (_, i) => note(from + i * minutes * MINUTE, { isNew: true }));
  assert.equal(add([...every(1, 20, noon), ...every(30, 6, noon + 2 * HOUR)]).days["2026-12-26"].burst, 20);
  assert.equal(add(every(6, 30, noon)).days["2026-12-26"].burst, 10);
  assert.equal(add([...every(1, 9, noon)].map((n) => ({ ...n, isNew: false }))).days["2026-12-26"].burst, 0);
});

test("pauses are even for a bot and uneven for a person", () => {
  const after = (pauses: number[]) => pauses.reduce((times, pause) => [...times, times[times.length - 1] + pause * 1_000], [noon]);
  assert.equal(evenness(after(Array(12).fill(60))), 100);
  assert.equal(evenness(after([60, 61, 63, 60, 62, 95, 60, 61, 60, 64, 60, 180, 60, 61, 60, 62])), 88); // two waited for a new guide
  assert.ok(evenness(after([45, 210, 12, 95, 60, 340, 33, 150, 75, 20, 410, 55])) < 30);
  assert.equal(evenness(after(Array(11).fill(60))), 0); // too few to tell
  assert.equal(evenness(after(Array(12).fill(0))), 0); // all at once has no rhythm
  // Someone who has a rhythm now had one that day, also when it's over.
  const bot = add(after(Array(12).fill(60)).map((at) => note(at)));
  assert.equal(add([note(noon + HOUR), note(noon + 3 * HOUR)], bot).days["2026-12-26"].even, 100);
});

test("the network is only kept for a new account, and never longer than four weeks", () => {
  const networkOf = (madeAt: number | null, at = noon, saved: Partial<Signs> = {}) => {
    const { network, expiresAt } = add([note(at)], saved, { madeAt });
    return [network, (expiresAt.toMillis() - (madeAt ?? at)) / DAY];
  };
  assert.deepEqual(networkOf(noon - HOUR), ["net", 28]);
  assert.deepEqual(networkOf(noon - DAY)[0], null); // it was made yesterday, and yesterday's stand-in was another one
  assert.deepEqual(networkOf(null)[0], null);
  const saved = add([note(noon)], {}, { madeAt: noon - HOUR });
  assert.deepEqual(networkOf(noon - HOUR, noon + 6 * DAY, saved), ["net", 28]); // counted from the day it was made
  assert.deepEqual(networkOf(noon - HOUR, noon + 7 * DAY, saved)[0], null);
  assert.equal(add([note(noon + 1, { network: "another" })], saved, { madeAt: noon - HOUR }).network, "net");
});

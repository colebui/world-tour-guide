import { test } from "node:test";
import assert from "node:assert/strict";
import { areaRatios, combineScores, levelFor, scoreForRatio, scoreTrend, type DailyCounts } from "./score";

/** 60 days: `n` days at the end averaging `recent`, the rest averaging `base`, with ordinary wobble. */
function series(base: number, recent: number, n: number): number[] {
  const wobble = [1, 0.92, 1.06, 0.97, 1.1, 0.9, 1.05];
  return Array.from({ length: 60 }, (_, i) => Math.round((i >= 60 - n ? recent : base) * wobble[i % 7]));
}

test("levels start at 40, 60 and 80", () => {
  assert.deepEqual([0, 39, 40, 59, 60, 79, 80, 100].map(levelFor),
    ["none", "none", "warming_up", "warming_up", "hot", "hot", "on_fire", "on_fire"]);
});

test("growth ratios map to scores", () => {
  assert.deepEqual([0.5, 1, 1.25, 1.6, 2.5, 6, 50].map(scoreForRatio), [0, 0, 40, 60, 80, 100, 100]);
});

test("a famous but steady place is not hot", () => {
  const t = scoreTrend(series(9000, 9000, 7));
  assert.equal(levelFor(t.score), "none");
  assert.ok(Math.abs(t.weekPct!) <= 3);
});

test("a place that doubled this week is hot, and a falling one is not", () => {
  const up = scoreTrend(series(300, 620, 7));
  assert.equal(levelFor(up.score), "hot");
  assert.ok(up.weekPct! > 80 && up.weekPct! < 120, String(up.weekPct));
  assert.equal(scoreTrend(series(600, 300, 7)).score, 0);
});

test("a month of steady growth counts even when this week is flat", () => {
  const t = scoreTrend(series(300, 480, 28));
  assert.ok(t.monthPct! > 45, String(t.monthPct));
  assert.notEqual(levelFor(t.score), "none");
});

test("tiny numbers and single-day spikes don't count", () => {
  assert.equal(levelFor(scoreTrend(series(1, 3, 7)).score), "none");
  const spike = series(300, 300, 7);
  spike[56] = 9000;
  assert.equal(levelFor(scoreTrend(spike).score), "none");
});

test("missing days are allowed, missing weeks are not", () => {
  const some: DailyCounts = series(300, 620, 7).map((v, i) => (i === 57 ? null : v));
  assert.equal(levelFor(scoreTrend(some).score), "hot");
  const most: DailyCounts = series(300, 620, 7).map((v, i) => (i >= 54 ? null : v));
  assert.equal(scoreTrend(most).weekPct, null);
  assert.deepEqual(scoreTrend([]), { score: 0, weekPct: null, monthPct: null });
});

test("a rise shared by the whole area is taken out", () => {
  const area = areaRatios(Array.from({ length: 10 }, () => series(300, 420, 7)));
  assert.ok(area.week > 1.3 && area.week < 1.5, String(area.week));
  assert.equal(levelFor(scoreTrend(series(300, 420, 7), area).score), "none");
  assert.equal(levelFor(scoreTrend(series(300, 900, 7), area).score), "hot");
  assert.deepEqual(areaRatios([series(300, 900, 7)]), { week: 1, month: 1 }); // too few to judge the area
});

test("sources that agree add up, and none can lower another", () => {
  assert.equal(combineScores([]), 0);
  assert.equal(combineScores([60]), 60);
  assert.equal(combineScores([60, 0]), 60);
  assert.equal(combineScores([50, 50]), 75);
  assert.equal(combineScores([100, 40]), 100);
});

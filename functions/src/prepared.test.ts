// Tests for texts that were written ahead. Run: npm test

import { test } from "node:test";
import assert from "node:assert/strict";
import { parseBatch, parsePrepared } from "./prepared";

const reply = "[tone] neutral\n[summary]\nA tower.\n[intro]\nLook up.\n[name] is the Tower\n[history]\nIt was built twice.\n[score] 80\n[confidence] high";
const good = { title: "Clock Tower", reply, pages: ["https://news.example/clock"], model: "claude-sonnet-5-6", promptVersion: "4.4.1" };

test("only whole guides with real addresses are taken in", () => {
  assert.deepEqual(parsePrepared({ guides: [{ ...good, extra: 1 }] }), [good]);
  for (const guides of [undefined, [], Array(101).fill(good), [null], [{ ...good, title: "" }], [{ ...good, pages: ["javascript:alert(1)"] }], [{ ...good, reply: "[summary]\nA tower." }]]) {
    assert.throws(() => parsePrepared({ guides }), { status: 400 });
  }
});

test("what a batch says about itself is checked", () => {
  const batch = {
    id: "world-guide-batch", startedAt: "2026-12-25T23:00:12.000Z", endedAt: "2026-12-25T23:44:51.000Z", guides: 3, leftOut: 1, failed: 0,
    costUsd: 0.31, model: "claude-sonnet-5-6", promptVersion: "4.4.1", cities: [{ city: "Paris, France", guides: 2 }, { city: "Singapore", guides: 1 }],
  };
  const { startedAt, endedAt, ...rest } = parseBatch({ batch: { ...batch, extra: 1 } });
  assert.deepEqual({ ...rest, startedAt: startedAt.toDate().toISOString(), endedAt: endedAt.toDate().toISOString() }, batch);
  for (const wrong of [
    { id: "" }, { id: "../places" }, { id: "a b" }, { startedAt: "yesterday" }, { startedAt: "2026-12-26T00:00:00Z" }, { guides: -1 }, { leftOut: 1.5 }, { failed: "2" },
    { costUsd: -1 }, { costUsd: Infinity }, { model: undefined }, { promptVersion: 4 }, { cities: {} }, { cities: [{ city: "Paris" }] }, { cities: [null] },
  ]) assert.throws(() => parseBatch({ batch: { ...batch, ...wrong } }), { status: 400 }, JSON.stringify(wrong));
  assert.throws(() => parseBatch({}), { status: 400 });
});

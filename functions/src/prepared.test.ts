// Tests for texts that were written ahead. Run: npm test

import { test } from "node:test";
import assert from "node:assert/strict";
import { parsePrepared } from "./prepared";

const reply = "[tone] neutral\n[summary]\nA tower.\n[intro]\nLook up.\n[name] is the Tower\n[history]\nIt was built twice.\n[score] 80\n[confidence] high";
const good = { title: "Clock Tower", reply, pages: ["https://news.example/clock"], model: "claude-sonnet-5-6", promptVersion: "4.4.1" };

test("only whole guides with real addresses are taken in", () => {
  assert.deepEqual(parsePrepared({ guides: [{ ...good, extra: 1 }] }), [good]);
  for (const guides of [undefined, [], Array(101).fill(good), [null], [{ ...good, title: "" }], [{ ...good, pages: ["javascript:alert(1)"] }], [{ ...good, reply: "[summary]\nA tower." }]]) {
    assert.throws(() => parsePrepared({ guides }), { status: 400 });
  }
});

// Tests for reading a guide while it's being written (readAlong.ts). backend.emulator.test.ts has the ones with real requests.
// Run: npm test

import { test } from "node:test";
import assert from "node:assert/strict";
import { beingWritten, Writing, type GuideEvent } from "./readAlong";
import type { Guide } from "./writeGuide";

const guide = { summary: "A tower.", audio_url: "https://b/a.mp3" } as Guide;

/** A guide that is written when the test says so. */
function start(place: string) {
  let finish!: (made: Guide) => void, fail!: (err: Error) => void;
  const writing = new Writing(place, () => new Promise((resolve, reject) => { finish = resolve; fail = reject; }));
  writing.guide.catch(() => undefined);
  return { writing, finish, fail };
}

/** Someone's reply, as a list of what came. */
function reader() {
  const got: string[] = [];
  return { got, begin: () => void got.push("begin"), send: ({ type, content }: GuideEvent) => void got.push([type, content].filter(Boolean).join(" ")) };
}

test("whoever comes later gets what's there so far once, and then everything as it comes", async () => {
  const { writing, finish } = start("tower");
  const [first, second, third] = [reader(), reader(), reader()];
  writing.join(first);
  assert.deepEqual(first.got, []);
  writing.begin(true);
  writing.tell({ type: "photos" });
  writing.tell({ type: "partial", content: "A" });
  writing.tell({ type: "partial", content: "A tower" });
  writing.join(second);
  assert.deepEqual(second.got, ["begin", "photos", "partial A tower"]);
  writing.tell({ type: "audio", content: "short" });
  writing.tell({ type: "audio", content: "longer" });
  writing.tell({ type: "complete", content: "A tower." });
  writing.join(third);
  assert.deepEqual(third.got, ["begin", "photos", "complete A tower.", "audio longer"]);
  writing.tell({ type: "complete", content: "A tower. With its recording" });
  assert.deepEqual([first, second, third].map(({ got }) => got.at(-1)), Array(3).fill("complete A tower. With its recording"));
  assert.deepEqual(first.got.slice(0, 4), ["begin", "photos", "partial A", "partial A tower"]);
  assert.equal(second.got.length, 7);
  finish(guide);
  assert.equal(await writing.guide, guide);
});

test("a guide can be found from the first moment until it's done, and at a place with a saved one once all its text is there", async () => {
  assert.equal(beingWritten("bridge", false), undefined);
  const { writing, finish } = start("bridge");
  assert.equal(beingWritten("bridge", false), writing);
  assert.equal(beingWritten("tower", false), undefined);
  writing.begin(true);
  writing.tell({ type: "partial" });
  assert.deepEqual([beingWritten("bridge", false), beingWritten("bridge", true)], [writing, undefined]); // another server has saved one
  writing.tell({ type: "complete" });
  assert.equal(beingWritten("bridge", true), writing);
  finish(guide);
  await writing.guide;
  assert.equal(beingWritten("bridge", false), undefined);
  assert.equal(await writing.isForAll, true);
});

test("nobody reads along when a guide comes to nothing, or when it's only for the one who asked", async () => {
  const failed = start("mill"), asked = reader();
  failed.writing.join(asked);
  failed.fail(new Error("no such place"));
  assert.equal(await failed.writing.isForAll, false);
  assert.equal(beingWritten("mill", false), undefined);
  failed.writing.tell({ type: "photos" }); // they come too late
  assert.deepEqual(asked.got, []);

  const brokenOff = start("mill");
  brokenOff.writing.begin(true);
  brokenOff.writing.hide(); // its last recordings aren't done yet
  assert.equal(beingWritten("mill", false), undefined);

  const theirs = start("mill"), first = reader();
  theirs.writing.join(first);
  theirs.writing.begin(false); // Google didn't answer
  assert.deepEqual([first.got, await theirs.writing.isForAll, beingWritten("mill", false)], [["begin"], false, undefined]);
  const { writing } = start("mill");
  theirs.finish(guide);
  await theirs.writing.guide;
  assert.equal(beingWritten("mill", false), writing); // the end of the other one doesn't change that
});

test("a guide that has got stuck is left alone, and another one takes its place", async (t) => {
  t.mock.timers.enable({ apis: ["Date"] });
  const stuck = start("well");
  stuck.writing.begin(true);
  t.mock.timers.tick(45_000); // Claude is thinking
  assert.equal(beingWritten("well", false), stuck.writing);
  stuck.writing.tell({ type: "partial", content: "A" });
  t.mock.timers.tick(60_000);
  assert.equal(beingWritten("well", false), stuck.writing);
  stuck.writing.tell({ type: "audio" }); // the voice can still be there when Claude is gone
  t.mock.timers.tick(1);
  assert.equal(beingWritten("well", false), undefined);

  const { writing } = start("well");
  stuck.fail(new Error("the connection to Claude is gone"));
  await assert.rejects(stuck.writing.guide);
  assert.equal(beingWritten("well", false), writing);
});

// Tests for keeping a server awake: the timer calls the app's function, and that call costs next to nothing.
// Run: npm test

import { mock, test } from "node:test";
import assert from "node:assert/strict";
import * as firestore from "firebase-admin/firestore";
import { ROUTES } from "./api";
import { awake, keepAwake } from "./keepAwake";
import { RateWindow } from "./limits";
import { isDataCenter } from "./risk/dataCenters";

let reads: string[] = [];
let database: () => Promise<unknown>;
let fetched: string[] = [];
globalThis.fetch = (async (url: string) => { fetched.push(url); return new Response("3.5.140.0/22"); }) as typeof fetch;
(firestore as any).getFirestore = () => ({ doc: (path: string) => ({ get: () => { reads.push(path); return database(); } }) });

/** Calls GET /awake, without signing in. */
async function call() {
  const sent: { status?: number; ended?: boolean } = {};
  const res: any = { status: (code: number) => { sent.status = code; return res; }, end: () => { sent.ended = true; } };
  await awake({ method: "GET", headers: {} } as any, res);
  return sent;
}

test("a call to /awake uses the database, but not more than once a minute, however many come", async () => {
  mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-12-25T10:00:00Z") });
  database = async () => ({ exists: false });
  const answers = await Promise.all(Array.from({ length: 50 }, call));
  assert.ok(answers.every((a) => a.status === 204 && a.ended));
  assert.equal(reads.length, 1);
  assert.match(reads[0], /^places\//); // only a place that doesn't exist: nothing about anybody
  assert.deepEqual([fetched.length, isDataCenter("3.5.140.1")], [4, true]); // the lists for the risk score, once a week

  mock.timers.tick(59_000);
  await call();
  assert.equal(reads.length, 1);

  mock.timers.tick(1_000);
  database = async () => { throw new Error("database down"); };
  assert.equal((await call()).status, 204); // the server is awake all the same
  assert.deepEqual([reads.length, fetched.length], [2, 4]);
  mock.timers.reset();
});

test("a server that is kept awake still forgets a network after a day", async () => {
  mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-12-25T10:00:00Z") });
  const looked = mock.method(RateWindow.prototype, "forgetOld");
  await call();
  const shares = looked.mock.calls.map(({ this: share }) => share as RateWindow); // of the money for AI, and for Google
  assert.equal(shares.length, 2);
  const known = () => shares.map((share) => (share as unknown as { windows: Map<string, unknown> }).windows.size);

  for (const share of shares) share.allow("a network");
  mock.timers.tick(24 * 3_600_000 - 1);
  await call();
  assert.deepEqual(known(), [1, 1]);
  mock.timers.tick(1);
  await call(); // nobody else has asked for anything
  assert.deepEqual(known(), [0, 0]);
  looked.mock.restore();
  mock.timers.reset();
});

test("the timer calls the app's own function every ten minutes", async () => {
  const { scheduleTrigger, maxInstances } = (keepAwake as any).__endpoint;
  assert.equal(scheduleTrigger.schedule, "every 10 minutes");
  assert.equal(maxInstances, 1);

  process.env.FIREBASE_CONFIG = JSON.stringify({ projectId: "demo-world-guide" });
  fetched = [];
  await keepAwake.run({ scheduleTime: "2026-12-25T10:00:00Z" });
  const app = "https://us-central1-demo-world-guide.cloudfunctions.net/api";
  assert.deepEqual(fetched, [`${app}/awake`]);
  assert.equal(ROUTES[fetched[0].slice(app.length)], awake); // the app's function knows that address
});

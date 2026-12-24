// Tests of the spending ceilings against the Firestore emulator: what counts, when it's saved, and what
// a server knows about the others. backend.emulator.test.ts has what the app sees of them. Skipped when
// the emulator isn't running. Run:  npm run test:emulator

import { after, afterEach, before, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { deleteApp, initializeApp, type App } from "firebase-admin/app";
import { DocumentReference, getFirestore, type Firestore } from "firebase-admin/firestore";
import * as budget from "./budget";
import { maySpend } from "./gate";
import { newUsageContext, recordUsage, usageSaved } from "./usage";

const host = process.env.FIRESTORE_EMULATOR_HOST;
const options = { skip: host ? false : "needs the Firestore emulator" };
const project = "demo-budget"; // its own, because every test starts by clearing the database

let app: App;
let db: Firestore;
let today: string;

before(() => {
  if (!host) return;
  app = initializeApp({ projectId: project });
  db = getFirestore();
});
after(() => host && deleteApp(app));

beforeEach(async () => {
  if (!host) return;
  today = await sameDayForAWhile();
  process.env.AI_DAILY_USD = "2"; // half of it is four guides at $0.25
  await startOver();
});
afterEach(() => {
  delete process.env.AI_DAILY_USD;
  delete process.env.GOOGLE_DAILY_USD;
});

/** Today in UTC, after waiting for midnight when that is close. */
async function sameDayForAWhile(): Promise<string> {
  const left = 86_400_000 - (Date.now() % 86_400_000);
  if (left < 3_000) await new Promise((resolve) => setTimeout(resolve, left + 5));
  return new Date().toISOString().slice(0, 10);
}

async function startOver(): Promise<void> {
  await budget.forgetTotals();
  await fetch(`http://${host}/emulator/v1/projects/${project}/databases/(default)/documents`, { method: "DELETE" });
}

/** A request without App Check, which may only use half of the money. */
const from = (address?: string) =>
  ({ get: (name: string) => (name === "X-Forwarded-For" ? address : undefined) }) as unknown as Parameters<typeof maySpend>[0];
const cents = (usd: number) => Math.round(usd * 100) / 100;
/** This month's document, as other servers see it. */
const totals = () => db.collection("spend").doc(today.slice(0, 7));
const savedToday = async () => cents((await totals().get()).get(`days.${today.slice(8)}.ai`));
/** The same with what this server knows on top. */
const spentToday = async (purse: budget.Purse = "ai") => cents((await budget.budgetStatus())[purse].day.spentUsd);
/** What someone who asks for a guide is told. */
const ask = (address?: string, usd = 0.25) => maySpend(from(address), usd).then(() => "fine", (err) => err.code);
/** $0.03 for every 1,000 characters. */
const speak = (usage: ReturnType<typeof newUsageContext>, characters: number) =>
  void recordUsage(usage, { provider: "openai", model: "tts-1-hd", operation: "tts", characters });

async function eventually(check: () => Promise<void>): Promise<void> {
  for (let tries = 0; ; tries++) {
    try { return await check(); } catch (err) { if (tries === 50) throw err; }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

test("guides that start at the same moment don't all fit under the same last dollar", options, async () => {
  const asked = await Promise.allSettled(Array.from({ length: 50 }, () => maySpend(from(), 0.25)));
  const started = asked.flatMap((r) => (r.status === "fulfilled" ? [r.value] : []));
  assert.equal(started.length, 4);
  assert.equal(await spentToday(), 1);

  // The first one really costs 0.1, and what the others would have cost is given back.
  assert.equal(started[0].cover(0.1), 0);
  await Promise.all(started.map((money) => money.release()));
  await started[0].release();
  assert.equal(await spentToday(), 0.1);
  assert.equal(started[0].cover(0.1), 0.1); // nothing left in it
});

test("what a guide costs takes the place of the money set aside for it, and is saved when it's done", options, async () => {
  const guide = async (characters: number) => {
    const usage = newUsageContext("someone");
    usage.setAside = await maySpend(from(), 0.25);
    speak(usage, characters);
    await usageSaved(usage);
  };
  await guide(2_000);
  assert.equal(await savedToday(), 0.06);
  await guide(10_000); // more than was set aside
  assert.equal(await savedToday(), 0.36);
});

test("while other work goes on, small amounts are saved together", options, async () => {
  const other = await maySpend(from(), 0.01);
  const usage = newUsageContext("someone");
  speak(usage, 1_000);
  await usageSaved(usage);
  assert.equal((await totals().get()).exists, false);
  other.cover(0.01);
  await usageSaved({ ...newUsageContext("someone else"), setAside: other });
  assert.equal(await savedToday(), 0.04);
});

test("a read that overlaps with a save counts nothing twice, and leaves nothing out", options, async () => {
  for (let round = 0; round < 10; round++) {
    await startOver();
    const saving = budget.addSpend("ai", 0.2);
    const reading = budget.budgetStatus();
    await Promise.all([saving, reading]);
    await budget.assertWithinBudget("ai", { share: 0.15 }); // 0.3: goes ahead, because it's 0.2 and not 0.4
    await assert.rejects(budget.assertWithinBudget("ai", { share: 0.1 }), { status: 503 }); // and not 0 either
  }
});

test("a save that Firestore has done but not confirmed yet doesn't count twice", options, async (t) => {
  const set = DocumentReference.prototype.set as (this: DocumentReference, data: object, options: object) => Promise<unknown>;
  t.mock.method(DocumentReference.prototype, "set", async function (this: DocumentReference, data: object) {
    const result = await set.call(this, data, { merge: true });
    await new Promise((resolve) => setTimeout(resolve, 100));
    return result;
  });
  const saving = budget.addSpend("ai", 0.2);
  await eventually(async () => assert.equal(await savedToday(), 0.2));
  assert.equal(await spentToday(), 0.2);
  await saving;
});

test("one network can't use up the day's money for AI, and gets back what its guides didn't need", options, async () => {
  const hotel = "203.0.113.71";
  const asked = await Promise.allSettled(Array.from({ length: 5 }, () => maySpend(from(hotel), 0.25)));
  assert.deepEqual(asked.map((r) => (r.status === "fulfilled" ? "fine" : r.reason.code)), [...Array(4).fill("fine"), "network_limit"]);
  await Promise.all(asked.map((r) => r.status === "fulfilled" && r.value.release()));
  assert.equal(await ask(hotel), "fine");
});

test("being refused at a ceiling doesn't count against the network", options, async () => {
  await totals().set({ days: { [today.slice(8)]: { ai: 1 } } });
  for (let i = 0; i < 6; i++) assert.equal(await ask("203.0.113.72"), "budget_reached");
});

test("requests that can't show they come from the real app get half of the month's money too", options, async () => {
  process.env.AI_DAILY_USD = "100"; // so it's the month that runs out
  await totals().set({ total: { ai: 99 } });
  assert.equal(await ask(undefined, 1), "fine");
  assert.equal(await ask(), "budget_reached");
});

test("in a flood, a server looks at what the others have spent after every 25 cents", options, async (t) => {
  process.env.AI_DAILY_USD = "100";
  const reads = t.mock.method(DocumentReference.prototype, "get").mock;
  await Promise.all(Array.from({ length: 16 }, () => maySpend(from(), 0.125)));
  assert.equal(reads.callCount(), 8);

  // The month's free calls to Google are shared, so the others hear about those as quickly.
  const search = { usd: 0.032, google: { model: "places-nearby-pro", requests: 1 } };
  await Promise.all(Array.from({ length: 28 }, () => budget.assertWithinBudget("google", search)));
  await eventually(async () => assert.deepEqual((await totals().get()).get("calls"), { "places-nearby-pro": 28 }));
});

test("without a flood it looks every 15 seconds, and half and most of a ceiling are written down", options, async (t) => {
  await totals().set({ days: { [today.slice(8)]: { ai: 0.5 } } });
  assert.equal(await ask(undefined, 0.01), "fine");
  await usageSaved();
  await totals().set({ days: { [today.slice(8)]: { ai: 1.7 } } }); // another server
  assert.equal(await ask(undefined, 0.01), "fine"); // not seen yet

  const now = Date.now();
  t.mock.method(Date, "now", () => now + 16_000);
  assert.equal(await ask(undefined, 0), "fine"); // nobody waits for it
  await eventually(async () => assert.equal(await ask(undefined, 0), "budget_reached"));
  await eventually(async () => {
    const entries = (await db.collection("audit_log").where("details.percent", "==", 80).get()).docs;
    assert.deepEqual(entries.map((d) => [d.get("action"), d.get("details.purse")]), [["budget.warning", "ai"]]);
  });
});

test("money whose save failed goes along with the next one", options, async (t) => {
  const set = t.mock.method(DocumentReference.prototype, "set");
  set.mock.mockImplementationOnce(async () => { throw new Error("down"); });
  await budget.addSpend("ai", 0.3);
  assert.equal((await totals().get()).exists, false);
  await budget.addSpend("ai", 0.3);
  assert.deepEqual([await savedToday(), await spentToday()], [0.6, 0.6]);
});

test("free calls to Google that were made here since the last read count too", options, async () => {
  await totals().set({ calls: { "places-nearby-pro": 4_999 } });
  await budget.assertWithinBudget("google"); // reads the totals
  for (let i = 0; i < 3; i++) await budget.addSpend("google", 0.032, { model: "places-nearby-pro", requests: 1 });
  assert.equal(((await budget.budgetStatus()).google.day.spentUsd).toFixed(3), "0.064"); // one was free
});

test("when the totals can't be read the work goes ahead", options, async (t) => {
  t.mock.method(DocumentReference.prototype, "get", async () => { throw new Error("down"); });
  assert.equal(await ask(), "fine");
});

test("money set aside before midnight isn't given back to the new day", options, async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-12-30T23:59:50Z") });
  const money = await maySpend(from(), 0.25);
  t.mock.timers.setTime(Date.parse("2026-12-31T00:00:20Z"));
  money.cover(0.1);
  await usageSaved({ ...newUsageContext("someone"), setAside: money });
  const { days } = (await db.collection("spend").doc("2026-12").get()).data()!;
  assert.deepEqual([days["30"].ai, days["31"]], [0.25, undefined]);
});

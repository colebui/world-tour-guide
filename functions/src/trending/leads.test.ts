import { test } from "node:test";
import assert from "node:assert/strict";
import { Timestamp } from "firebase-admin/firestore";
import { leadsAfter, type Leads, type Outcome } from "./leads";
import { daysFrom } from "./store";

const now = Timestamp.now();
const after = (before: Leads | undefined, outcome: Partial<Outcome>, days = 0) => leadsAfter(before, { known: [], ...outcome }, "Austin", daysFrom(now, days));
const waiting = (...names: string[]): Leads => ({ names, resting: [] });
const resting = (leads: Leads) => leads.resting.map(({ name }) => name);

test("every bar waits once, and not when its night is known", () => {
  const left = after(waiting("Rain on 4th"), {
    known: ["The Low Down", "Jazz Cafe", "Showpony Lounge", "Ego's"],
    named: ["The Highball", "Highball", "Rain on 4th", "Lowdown Lounge", "Showpony Austin", "Ego's Karaoke Bar", "Vortex Jazz Club", "Little Woodrow's", "Little Woodrow's Heights", "The Pub", "The Bar", "The Pub"],
  });
  assert.deepEqual(left, waiting("Rain on 4th", "The Highball", "Vortex Jazz Club", "Little Woodrow's", "Little Woodrow's Heights", "The Pub", "The Bar"));
});

test("a bar that was looked for in vain gets another chance a week later, and then rests for four weeks", () => {
  const first = after(waiting("Rain on 4th", "Outer Heaven Disco Club", "The Austin Eagle", "Sahara", "Moon Tower", "East Side Tavern"), {
    queries: ["gay bar Austin weekly karaoke", "karaoke bar East Austin weekly", "Rain on 4th Austin karaoke", "Outer Heaven karaoke Austin", "Sahara Lounge karaoke", "Moon Tower karaoke"],
    known: ["Sahara"], unplaced: ["Moon Tower"], named: ["Outer Heaven"],
  });
  assert.deepEqual([first.names, resting(first)], [["The Austin Eagle", "East Side Tavern"], ["Moon Tower", "Rain on 4th", "Outer Heaven Disco Club", "Outer Heaven"]]);
  const named = ["Moon Tower", "Rain on 4th", "Hole in the Wall"];
  assert.deepEqual([5, 7].map((days) => after(first, { named }, days).names),
    [["The Austin Eagle", "East Side Tavern", "Hole in the Wall"], ["The Austin Eagle", "East Side Tavern", "Moon Tower", "Rain on 4th", "Hole in the Wall"]]);

  const second = after(first, { named, queries: ["Rain on 4th karaoke"] }, 7);
  assert.deepEqual([second.names, resting(second)],
    [["The Austin Eagle", "East Side Tavern", "Moon Tower", "Hole in the Wall"], ["Rain on 4th", "Moon Tower", "Outer Heaven Disco Club", "Outer Heaven"]]);
  assert.deepEqual([34, 36].map((days) => after(second, { named: ["Rain on 4th"] }, days).names.at(-1)), ["Hole in the Wall", "Rain on 4th"]);
  // Once its night is found, or after a long time, it starts from the beginning.
  assert.deepEqual(resting(after(second, { known: ["Rain on 4th St"] }, 8)), ["Moon Tower", "Outer Heaven Disco Club", "Outer Heaven"]);
  assert.deepEqual([62, 64].map((days) => resting(after(second, {}, days))), [["Rain on 4th"], []]);
});

test("a night that has to be found again goes first, with a chance every week", () => {
  const old = ["Rain", "Sahara"];
  const before = after({ names: ["Hole"], resting: [{ name: "Sahara", until: daysFrom(now, 1) }] }, { old });
  assert.deepEqual(before.names, ["Rain", "Hole"], "the other one was looked for some days ago");
  const queries = ["Rain karaoke", "Hole karaoke"];
  const [first, second] = [0, 7].reduce((all, days) => [...all, after(all.at(-1), { old, queries, named: ["Hole"] }, days)], [before]).slice(1);
  assert.deepEqual([first.names, second.names, after(second, { old, named: ["Hole"] }, 14).names], [[], ["Sahara"], ["Rain", "Sahara"]]);
});

test("a bar that has such a night, and only has to be found on the map, goes before all others", () => {
  const before: Leads = { names: ["Hole", "Rain"], resting: [{ name: "Sahara", until: daysFrom(now, 9) }] };
  const left = after(before, { old: ["Low Down"], proven: ["Rain", "Sahara", "Blue Door"], known: ["The Blue Door"], queries: ["Rain karaoke", "Hole karaoke"] });
  assert.deepEqual([left.names, resting(left)], [["Rain", "Sahara", "Low Down"], ["Hole", "Sahara"]]);
});

test("the list stays short", () => {
  const many = Array.from({ length: 80 }, (_, i) => `Bar ${i}x`);
  const left = after(waiting(...many), { unplaced: many.map((_, i) => `Pub ${i}y`) });
  assert.deepEqual([left.names, left.resting.length], [many.slice(0, 24), 60]);
});

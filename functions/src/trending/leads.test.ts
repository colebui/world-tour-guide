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
    known: ["The Low Down", "Jazz Cafe", "Showpony Lounge", "Ego's", "Rose & Crown"],
    named: ["The Highball", "Highball", "Rain on 4th", "Lowdown Lounge", "Showpony Austin", "Ego's Karaoke Bar", "Vortex Jazz Club", "The Crown", "Little Woodrow's", "Little Woodrow's Heights", "The Pub", "The Bar", "The Pub"],
  });
  assert.deepEqual(left, waiting("Rain on 4th", "The Highball", "Vortex Jazz Club", "The Crown", "Little Woodrow's", "Little Woodrow's Heights", "The Pub", "The Bar"));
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

test("a search for one bar isn't one for another whose name ends the same", () => {
  const queries = ["Infamous Brewing Co. Austin trivia", "Tasca do Chico Austin fado"];
  const left = after(waiting("Zilker Brewing Co.", "Infamous Brewing Co.", "Tasca do Jaime", "Tasca do Chico"), { queries });
  assert.deepEqual([left.names, resting(left)], [["Zilker Brewing Co.", "Tasca do Jaime"], ["Infamous Brewing Co.", "Tasca do Chico"]]);
  // Also when that one is known, has to be found again or can't be shown.
  for (const which of ["known", "old", "unplaced", "proven"]) {
    assert.ok(after(waiting("Zilker Brewing Co."), { queries, [which]: ["Infamous Brewing Co."] }).names.includes("Zilker Brewing Co."), which);
  }
});

test("a question about a part of town or a kind of night isn't a search for a bar that is called like it", () => {
  const queries = ["trivia night Hyde Park Austin weekly", "live jazz every Monday Austin", "farmers market Austin", "Highland Lounge Austin karaoke", "The Elephant Room Austin jazz"];
  const named = ["Hyde Park Bar & Grill", "Jazz Cafe", "Mueller Farmers Market", "The Highland Lounge", "Elephant Room"];
  const left = after(undefined, { queries, named });
  assert.deepEqual([left.names, resting(left)], [named.slice(0, 3), named.slice(3)], "Claude also looks for some by itself");
});

test("a night that has to be found again goes first, with a chance every week", () => {
  const old = ["Rain on 4th", "Sahara"];
  const before = after({ names: ["Hole"], resting: [{ name: "Sahara", until: daysFrom(now, 1) }] }, { old });
  assert.deepEqual(before.names, ["Rain on 4th", "Hole"], "the other one was looked for some days ago");
  const queries = ["Rain 4th karaoke", "Hole karaoke"];
  const [first, second] = [0, 7].reduce((all, days) => [...all, after(all.at(-1), { old, queries, named: ["Hole"] }, days)], [before]).slice(1);
  assert.deepEqual([first.names, second.names, after(second, { old, named: ["Hole"] }, 14).names], [[], ["Sahara"], ["Rain on 4th", "Sahara"]]);
});

test("a night that is stored doesn't disappear behind a bar with a longer name", () => {
  const old = ["The Continental Club Gallery", "The Continental Club", "Continental Club"];
  assert.deepEqual(after(undefined, { old }).names, old.slice(0, 2));
  assert.deepEqual(after(undefined, { old: old.slice(1), known: old.slice(0, 1) }).names, [old[1]]);
  const resting = [{ name: old[0], until: daysFrom(now, 6) }];
  assert.deepEqual(after({ names: [], resting }, { old: [old[1]], named: [old[1], old[0]] }).names, [old[1]]);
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

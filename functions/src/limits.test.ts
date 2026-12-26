// Tests for the in-memory limits (limits.ts) and the spending rules (budget.ts).
// Run: npm test

import { test } from "node:test";
import assert from "node:assert/strict";
import { dollars, step } from "./budget";
import { hashNetwork, networkOf, RateWindow } from "./limits";

test("a rate window allows its limit, then starts over", () => {
  const window = new RateWindow(2, 1000);
  assert.deepEqual([0, 10, 20].map((t) => window.allow("a", t)), [true, true, false]);
  assert.equal(window.allow("b", 20), true); // someone else isn't affected
  assert.equal(window.allow("a", 999), false);
  assert.equal(window.allow("a", 1000), true);
});

test("a hit can use up more than one, or just a part", () => {
  const window = new RateWindow(1, 1000);
  assert.deepEqual([0.4, 0.4, 0.4, 0.1].map((amount) => window.allow("a", 0, amount)), [true, true, true, false]);
  assert.deepEqual([window.allow("b", 0, 5), window.allow("b", 0, 0.1)], [true, false]);
});

test("what wasn't used after all can be given back", () => {
  const window = new RateWindow(1, 1000);
  assert.deepEqual([window.allow("a", 0), window.allow("a", 1)], [true, false]);
  window.giveBack("a", 1);
  window.giveBack("never seen", 1);
  assert.deepEqual([window.allow("a", 2), window.allow("a", 3)], [true, false]);
});

test("a rate window keeps nothing about a key once its window is over", () => {
  const window = new RateWindow(1, 1000);
  for (const key of ["a", "b"]) window.allow(key, 0);
  const kept = () => [...(window as unknown as { windows: Map<string, unknown> }).windows.keys()];
  window.allow("c", 1000);
  assert.deepEqual(kept(), ["c"]);
  window.forgetOld(1999);
  assert.deepEqual(kept(), ["c"]);
  window.forgetOld(2000); // also when nobody comes any more
  assert.deepEqual(kept(), []);
});

test("a rate window forgets the oldest keys instead of growing forever", () => {
  const window = new RateWindow(1, 1000, 2);
  for (const key of ["a", "b", "c"]) window.allow(key, 0);
  assert.equal(window.allow("a", 1), true); // forgotten, so it starts fresh
  assert.equal(window.allow("c", 1), false);
});

test("the network is the last forwarded address, whatever the caller put before it", () => {
  assert.equal(networkOf("203.0.113.9"), "203.0.113.9");
  assert.equal(networkOf("1.2.3.4, 5.6.7.8, 203.0.113.9"), "203.0.113.9");
  assert.equal(networkOf("::ffff:203.0.113.9"), "203.0.113.9");
});

test("everything one IPv6 customer can send from counts as one network", () => {
  const home = networkOf("2001:db8:1:2:aaaa::1");
  assert.equal(home, "2001:db8:1");
  assert.equal(networkOf("2001:0db8:0001:ff02:ffff:1:2:3"), home);
  assert.equal(networkOf("2001:DB8::5"), "2001:db8:0");
  assert.notEqual(networkOf("2001:db8:2:2::1"), home);
});

test("addresses that don't identify anyone are not limited", () => {
  for (const ip of [undefined, "", "unknown", "169.254.1.1", "10.0.0.7", "172.20.1.1", "127.0.0.1", "::1", "fe80::1", "fd00::1"]) {
    assert.equal(networkOf(ip), null, String(ip));
  }
  assert.equal(networkOf("172.217.1.1"), "172.217.1.1"); // public, right next to a private range
});

test("a hashed network is stable here and doesn't show the address", () => {
  assert.equal(hashNetwork("203.0.113.9"), hashNetwork("203.0.113.9"));
  assert.notEqual(hashNetwork("203.0.113.9"), hashNetwork("203.0.113.8"));
  assert.doesNotMatch(hashNetwork("203.0.113.9"), /203/);
});

test("ceilings come from the environment, and a typo keeps the default", () => {
  const read = (value: string | undefined) => {
    if (value === undefined) delete process.env.TEST_USD; else process.env.TEST_USD = value;
    return dollars("TEST_USD", 20);
  };
  assert.deepEqual([undefined, "", "lots", "-5"].map(read), [20, 20, 20, 20]);
  assert.deepEqual(["35", "0.5", "0"].map(read), [35, 0.5, 0]);
});

test("a ceiling is worth reporting at half, at 80% and when it's used up", () => {
  assert.deepEqual([0, 9.99, 10, 15.99, 16, 19.99, 20, 25].map((spent) => step(spent, 20)), [0, 0, 50, 50, 80, 80, 100, 100]);
  assert.equal(step(0, 0), 100); // switched off
});

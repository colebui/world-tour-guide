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

test("one IPv6 home or phone counts as one network", () => {
  const home = networkOf("2001:db8:1:2:aaaa::1");
  assert.equal(home, "2001:db8:1:2");
  assert.equal(networkOf("2001:0db8:0001:0002:ffff:1:2:3"), home);
  assert.equal(networkOf("2001:DB8::5"), "2001:db8:0:0");
  assert.notEqual(networkOf("2001:db8:1:3::1"), home);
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

test("a ceiling is worth reporting at 80% and when it's used up", () => {
  assert.deepEqual([0, 15.99, 16, 19.99, 20, 25].map((spent) => step(spent, 20)), [0, 0, 80, 80, 100, 100]);
});

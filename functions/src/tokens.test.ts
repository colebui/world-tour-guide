// Tests for the prices and the arithmetic of tokens (tokens.ts). What happens to someone's month while they
// use the app is tested in backend.emulator.test.ts and trending/lookAround.test.ts.
// Run: npm test

import { afterEach, test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Timestamp } from "firebase-admin/firestore";
import { balanceOf, tokenMonthRow } from "./tokenRoutes";
import {
  areaTokens, leftOf, limitOf, PRICES, startsOver, tokensFor, usedOf, VOICE_TOKENS, type Action, type TokenMonth, type Use,
} from "./tokens";
import { PARTS } from "./trending/areas";

const now = Date.parse("2026-12-26T20:00:00Z");
const inMinutes = (minutes: number) => Timestamp.fromMillis(now + minutes * 60_000);

afterEach(() => { delete process.env.USER_MONTHLY_USD; });

test("a token is a cent of what something costs on average, and nothing that costs money is free", () => {
  const tokens = Object.fromEntries((Object.keys(PRICES) as Action[]).map((action) => [action, tokensFor(action)]));
  assert.deepEqual(tokens, {
    guide: 17, famous_guide: 38, ready_guide: 11, famous_ready_guide: 29, area_search: 170, venue_search: 12, trip_plan: 1,
    map_pins: 3, popular_places: 4, place_search: 3, transit_route: 1, walk_nearby: 4,
  });
  assert.equal(areaTokens(PARTS), tokens.area_search);
  assert.equal(areaTokens([]), 0);
  for (const [tier, actions] of [["standard", ["guide", "ready_guide"]], ["premium", ["famous_guide", "famous_ready_guide"]]] as const) {
    for (const action of actions) assert.match(PRICES[action].basis, new RegExp(`voice ${VOICE_TOKENS[tier]}\\b`, "i"));
  }
});

test("everyone gets $20 a month, unless the settings or an admin say otherwise", () => {
  assert.equal(limitOf({}), 2_000);
  assert.equal(limitOf({ tokenLimitUsd: 4.99 }), 499);
  process.env.USER_MONTHLY_USD = "5";
  assert.deepEqual([limitOf({}), limitOf({ tokenLimitUsd: 50 }), limitOf({ tokenLimitUsd: 0 })], [500, 5_000, 0]);
});

test("the real cost is what counts once it's ahead of the tokens", () => {
  assert.equal(usedOf({}), 0);
  assert.equal(usedOf({ tokens: 34, costUsd: 0.31 }), 34);
  assert.equal(usedOf({ tokens: 34, costUsd: 0.1 + 0.2 + 0.17 }), 47);
});

test("tokens that are held for work under way can't be used twice, but not forever", () => {
  const month: TokenMonth = { tokens: 1_900, holds: { guide: { tokens: 38, until: inMinutes(1) }, died: { tokens: 170, until: inMinutes(-1) } } };
  assert.equal(leftOf({}, [month], now), 62);
  assert.equal(leftOf({ tokenLimitUsd: 19 }, [month], now), -38);
  const accounts = (count: number): TokenMonth[] => Array(count).fill({ tokens: 1 });
  assert.deepEqual([leftOf({}, accounts(49), now), leftOf({}, accounts(50), now)], [1_951, 0], "nobody has 50 accounts");
});

test("tokens start over on the 1st, in UTC", () => {
  const after = (time: string) => startsOver(Date.parse(time)).toISOString().slice(0, 10);
  assert.deepEqual([after("2026-12-26T20:00:00Z"), after("2027-01-31T23:59:59Z"), after("2027-02-01T00:00:00Z")], ["2027-01-01", "2027-02-01", "2027-03-01"]);
});

test("the app's own tests read exactly what this sends", () => {
  const made = (times: number, tokens: number): Use => ({ new: times, saved: 3, tokens, costUsd: 0, savedUsd: 0 });
  // Someone with two accounts sees them added up.
  const months: TokenMonth[] = [
    { tokens: 130, costUsd: 1.35, actions: { guide: made(2, 34), famous_guide: made(1, 38), area_search: made(1, 58), venue_search: made(0, 0) } },
    {
      tokens: 41, costUsd: 0.4,
      actions: { guide: made(1, 17), ready_guide: made(1, 11), trip_plan: made(9, 9), place_search: made(30, 3), transit_route: made(1, 1) },
    },
  ];
  const file = join(__dirname, "../../WorldGuide/WorldGuideTests/tokens.json");
  assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), balanceOf({}, months, now));
});

test("the console gets a month without the fractions, the holds and when someone was out walking", () => {
  const use = { new: 2, saved: 1, tokens: 34, costUsd: 0.1 + 0.2, savedUsd: 0.17 };
  const month: TokenMonth = {
    uid: "ana", month: "2026-12", limit: 2_000, tokens: 34, costUsd: 0.1 + 0.2, savedUsd: 0.17, days: { "2026-12-26": 34 }, actions: { guide: use },
    holds: { abc: { tokens: 38, until: inMinutes(5) } }, updatedAt: inMinutes(0),
  };
  assert.deepEqual(tokenMonthRow(month), {
    uid: "ana", month: "2026-12", used: 34, limit: 2_000, costUsd: 0.3, savedUsd: 0.17, limitReachedAt: null, updatedAt: "2026-12-26T20:00:00.000Z",
    days: { "2026-12-26": 34 }, actions: { guide: { ...use, costUsd: 0.3 } },
  });
  const walks = { new: 9, saved: 0, tokens: 0, costUsd: 0, savedUsd: 0 };
  assert.deepEqual(tokenMonthRow({ uid: "ben", month: "2026-12", limit: 2_000, tokens: 0, costUsd: 0, savedUsd: 0, actions: { walk_nearby: walks } }), {
    uid: "ben", month: "2026-12", used: 0, limit: 2_000, costUsd: 0, savedUsd: 0, limitReachedAt: null, updatedAt: "2026-12-01T00:00:00.000Z",
    days: {}, actions: { walk_nearby: walks },
  });
});

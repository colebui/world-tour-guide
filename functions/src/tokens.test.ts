// Tests for the prices and the arithmetic of tokens (tokens.ts, purses.ts). What happens to someone's tokens while they
// use the app is tested in backend.emulator.test.ts and trending/lookAround.test.ts.
// Run: npm test

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Timestamp } from "firebase-admin/firestore";
import { ALL_DAYS_USED, type UserDoc } from "./metering";
import { balanceOf, partsOf, shareOut, usedOf, type Pack, type Purse } from "./purses";
import { balanceRow, tokenMonthRow, tokensReply } from "./tokenRoutes";
import { PRICES, tokensFor, VOICE_TOKENS, type Action, type TokenMonth } from "./tokens";

const now = Date.parse("2026-12-26T20:00:00Z");
const inMinutes = (minutes: number) => Timestamp.fromMillis(now + minutes * 60_000);
const plus: UserDoc = {
  subscription: {
    active: true, productId: "worldguide.plus.monthly", purchase: "abc", environment: "PRODUCTION",
    startsAt: Timestamp.fromDate(new Date("2026-12-20T15:00:00Z")), paidUntil: Timestamp.fromDate(new Date("2027-01-20T15:00:00Z")),
  },
};

test("a token is a cent of what something costs on average, and nothing that costs money is free", () => {
  const tokens = Object.fromEntries((Object.keys(PRICES) as Action[]).map((action) => [action, tokensFor(action)]));
  assert.deepEqual(tokens, {
    guide: 17, famous_guide: 38, ready_guide: 11, famous_ready_guide: 29, venue_search: 12, trip_plan: 1,
    map_pins: 3, popular_places: 4, place_search: 3, transit_route: 1, walk_nearby: 4,
  });
  for (const [tier, actions] of [["standard", ["guide", "ready_guide"]], ["premium", ["famous_guide", "famous_ready_guide"]]] as const) {
    for (const action of actions) assert.match(PRICES[action].basis, new RegExp(`voice ${VOICE_TOKENS[tier]}\\b`, "i"));
  }
});

test("the real cost is what counts once it's ahead of the tokens", () => {
  assert.equal(usedOf({}), 0);
  assert.equal(usedOf({ tokens: 34, costUsd: 0.31 }), 34);
  assert.equal(usedOf({ tokens: 34, costUsd: 0.1 + 0.2 + 0.17 }), 47);
});

test("someone new has 50 tokens for the month and 250 more, and a month's are used first", () => {
  const { used, extra, free } = balanceOf({}, [{}, {}], now);
  assert.deepEqual([used, extra, free], [0, 250, [50, 250]]);
  assert.deepEqual(partsOf(free, 17, 38), [38, 0]);
  assert.deepEqual(partsOf([20, 250], 17, 38), [20, 18]);
  assert.deepEqual(partsOf([0, 250], 17, 38), [0, 38]);
  assert.deepEqual(partsOf([10, 9], 17, 38), [10, 9]); // enough to start
  assert.equal(partsOf([10, 6], 17, 38), null);
});

test("tokens that are held for work under way can't be used twice, but not forever", () => {
  const holds: Purse["holds"] = { guide: { tokens: 38, until: inMinutes(1) }, died: { tokens: 12, until: inMinutes(-1) } };
  const { used, extra, free } = balanceOf(plus, [{ tokens: 300, holds }, { tokens: 200, holds }], now);
  assert.deepEqual([used, extra, free], [300, 50, [62, 12]]);
  assert.deepEqual(balanceOf(plus, [{ tokens: 390, holds }, { tokens: 250, holds }], now).free, [0, 0]);
});

test("work is paid out of the month's purse first, with its cost", () => {
  assert.deepEqual(shareOut({ tokens: 38, costUsd: 0.4 }, [38, 0]), [{ tokens: 38, costUsd: 0.4 }, { tokens: 0, costUsd: 0 }]);
  assert.deepEqual(shareOut({ tokens: 20, costUsd: 0.2 }, [5, 33]), [{ tokens: 5, costUsd: 0.05 }, { tokens: 15, costUsd: 0.2 * 0.75 }]);
  assert.deepEqual(shareOut({ tokens: 38, costUsd: 0.38 }, [19, 0])[0].tokens, 38, "a famous place, for someone's last tokens");
  assert.deepEqual(shareOut({ tokens: 38, costUsd: 0 }, [10, 9]).map((share) => share.tokens), [29, 9], "bought tokens can't go below none");
  // Work that failed takes no tokens, but it can have cost something.
  assert.deepEqual(shareOut({ tokens: 0, costUsd: 0.02 }, [20, 18]).map((share) => share.costUsd), [0.02, 0]);
  assert.deepEqual(shareOut({ tokens: 0, costUsd: 0.02 }, [0, 38]).map((share) => share.costUsd), [0, 0.02]);
});

test("bought tokens add up, and those that were paid back are missing", () => {
  const pack = (tokens: number, isTest = false): Pack => ({ tokens, isTest, at: inMinutes(0) });
  const left = (extra: Purse, user: UserDoc = plus) => balanceOf(user, [{}, extra], now).extra;
  assert.equal(left({ bought: { a: pack(500), b: pack(200) }, tokens: 300 }), 650);
  assert.equal(left({ bought: { a: pack(0) }, tokens: 700 }), 0);
  assert.equal(left({ bought: { a: pack(0), b: pack(500) }, tokens: 700 }), 50, "the next ones make up for them");
  assert.equal(left({ bought: { a: pack(1_200, true), b: pack(1_200, true), c: pack(200) } }), 250 + 1_200 + 200, "a tester can't buy without end");
  assert.equal(left({}, ALL_DAYS_USED), 0, "they had theirs with the account they deleted");
  assert.equal(left({ given: 250 }, ALL_DAYS_USED), 250);
});

test("the app's own tests read exactly what this sends", () => {
  const month: Purse = {
    tokens: 171, costUsd: 1.76, owner: "ana", holds: { abc: { tokens: 38, until: inMinutes(5) } },
    actions: {
      guide: { times: 3, tokens: 51 }, famous_guide: { times: 1, tokens: 38 }, ready_guide: { times: 1, tokens: 11 }, venue_search: { times: 1, tokens: 12 },
      trip_plan: { times: 9, tokens: 9 }, place_search: { times: 16, tokens: 48 }, transit_route: { times: 2, tokens: 2 }, map_pins: { times: 4, tokens: 0 },
    },
  };
  const extra: Purse = { tokens: 250, bought: { a: { tokens: 500, isTest: false, at: inMinutes(-60) } } };
  const file = join(__dirname, "../../WorldGuide/WorldGuideTests/tokens.json");
  assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), tokensReply(balanceOf(plus, [month, extra], now), month));
});

test("the console gets where someone stands, and a month without the fractions and when someone was out walking", () => {
  assert.deepEqual(balanceRow(balanceOf(plus, [{ tokens: 30 }, { tokens: 100 }], now)), { plan: "plus", used: 30, limit: 400, extra: 150, resetsAt: "2027-01-20T15:00:00.000Z" });
  const use = { new: 2, saved: 1, tokens: 34, costUsd: 0.1 + 0.2, savedUsd: 0.17 };
  const month: TokenMonth = {
    uid: "ana", month: "2026-12", tokens: 34, costUsd: 0.1 + 0.2, savedUsd: 0.17, days: { "2026-12-26": 34 }, actions: { guide: use }, updatedAt: inMinutes(0),
  };
  assert.deepEqual(tokenMonthRow(month), {
    uid: "ana", month: "2026-12", used: 34, costUsd: 0.3, savedUsd: 0.17, limitReachedAt: null, updatedAt: "2026-12-26T20:00:00.000Z",
    days: { "2026-12-26": 34 }, actions: { guide: { ...use, costUsd: 0.3 } },
  });
  const walks = { new: 9, saved: 0, tokens: 36, costUsd: 0, savedUsd: 0 };
  assert.deepEqual(tokenMonthRow({ uid: "ben", month: "2026-12", tokens: 36, costUsd: 0, savedUsd: 0, actions: { walk_nearby: walks } }), {
    uid: "ben", month: "2026-12", used: 36, costUsd: 0, savedUsd: 0, limitReachedAt: null, updatedAt: "2026-12-01T00:00:00.000Z",
    days: {}, actions: { walk_nearby: walks },
  });
});

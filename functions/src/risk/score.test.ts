// Tests for the risk score (score.ts) and for what an admin can set (admin.ts). The points are made up: the real
// ones aren't in this repository.
// Run: npm test

import { test } from "node:test";
import assert from "node:assert/strict";
import { Timestamp } from "firebase-admin/firestore";
import { HttpError } from "../auth";
import { parseRules } from "./admin";
import { highestScore, lookAtAll, scoreOn, type Account, type Everyone, type Rules } from "./score";
import type { Day, Signs } from "./signs";

const RULES: Rules = {
  points: {
    no_proof: { "2": 20 }, shared_copy: { "2": 10 }, apple_account: { "2": 5, "4": 25 }, used_phone: { "1": 5 },
    only_guides: { "5": 20 }, burst: { "10": 10, "20": 30 }, clockwork: { "75": 15 }, daily_limit: { "2": 5 }, rushed: { "5": 5 },
    data_center: { "1": 10 }, same_network: { "3": 5, "10": 15 }, throwaway_email: { "1": 10 },
    paying: { "30": -50 }, apple_sign_in: { "1": -10 }, regular: { "30": -5 },
  },
  most: { behavior: 50, network: 20 },
  levels: { check: 20, block: 50, review: 80 },
  blockNeeds: 30,
};
const DAY = 86_400_000;
const today = "2026-12-26";
const noon = Date.parse(`${today}T12:00:00Z`);
const usual: Day = { asked: 3, proven: 3, hosted: 0, rushed: 0, burst: 1, even: 0, hours: [12], copies: ["phone"], hasOwnCalls: true };
const signs = (days: Record<string, Partial<Day>>, more: Partial<Signs> = {}): Signs => ({
  days: Object.fromEntries(Object.entries(days).map(([date, day]) => [date, { ...usual, ...day }])),
  limitDays: [], lately: [], newLately: [], network: null, seenAt: Timestamp.fromMillis(noon), expiresAt: Timestamp.fromMillis(noon), ...more,
});
const account = (days: Record<string, Partial<Day>>, more: Partial<Omit<Account, "signs">> = {}, own: Partial<Signs> = {}): Account =>
  ({ madeAt: noon - 2 * DAY, accountsMadeAt: [], isUsedPhone: false, email: null, hasAppleSignIn: false, payingSince: null, ...more, signs: signs(days, own) });
const others = lookAtAll([signs({ [today]: {} }), signs({ [today]: { copies: ["tablet"] } })]);
const of = (a: Account, everyone: Everyone = others, on = today) => {
  const { score, level, reasons } = scoreOn(on, a, everyone, RULES);
  return [score, level, reasons.map((r) => r.sign)];
};

test("someone who just uses the app has no score", () => {
  assert.deepEqual(of(account({ "2026-12-25": {}, [today]: {} })), [0, "none", []]);
});

test("a bot is seen by what it does, and each reason says what and when", () => {
  const bot = account({ "2026-12-24": { asked: 40, proven: 0, copies: [], hasOwnCalls: false, burst: 22, even: 92, hosted: 40 } });
  const proven = lookAtAll([signs({ "2026-12-24": {} })]);
  const { score, level, reasons } = scoreOn(today, bot, proven, RULES);
  assert.deepEqual([score, level], [80, "review"]); // 20, at most 50 for what it does, and 10
  assert.deepEqual(reasons, [
    { sign: "burst", points: 30, text: "22 new guides within an hour", on: "2026-12-24" },
    { sign: "no_proof", points: 20, text: "40 of 40 requests came without Apple's proof that they are from the real app", on: "2026-12-24" },
    { sign: "only_guides", points: 20, text: "Asked for 40 guides or plans, and never for anything that the app asks for by itself", on: "2026-12-24" },
    { sign: "clockwork", points: 15, text: "92% of the pauses between requests were the same", on: "2026-12-24" },
    { sign: "data_center", points: 10, text: "40 requests came from a data center, like those of bots and some VPNs", on: null },
  ]);
  assert.deepEqual(of(bot, proven, "2026-12-30")[0], 80);
  assert.deepEqual(of(bot, proven, "2026-12-31"), [0, "none", []]); // a week later it's over
});

test("the highest score of the last weeks is still known when it's over", () => {
  const quietNow = account({ "2026-12-02": { burst: 22 }, "2026-12-04": { burst: 12 }, "2026-12-20": {} });
  assert.equal(of(quietNow)[0], 0);
  const { score, on, reasons } = highestScore(quietNow, others, RULES);
  assert.deepEqual([score, on, reasons[0].on], [30, "2026-12-04", "2026-12-02"]);
});

test("nobody is blocked for how they look, or while they pay", () => {
  const looks = account(
    { [today]: { proven: 0, copies: [], hosted: 3 } },
    { accountsMadeAt: [1, 2, 3, 4].map((day) => noon - day * DAY), email: "me@Mailinator.com" }
  );
  assert.deepEqual(of(looks), [65, "check", ["apple_account", "no_proof", "data_center", "throwaway_email"]]);
  const behavior = { [today]: { burst: 22, hasOwnCalls: false, asked: 40, proven: 0 } };
  assert.deepEqual(of(account(behavior)).slice(0, 2), [70, "block"]);
  assert.deepEqual(of(account(behavior, { payingSince: noon })).slice(0, 2), [70, "check"]);
  assert.deepEqual(of(account(behavior, { payingSince: noon - 40 * DAY })).slice(0, 2), [20, "check"]);
});

test("trust takes points away, and time only while nothing is unusual", () => {
  const old = { madeAt: noon - 60 * DAY, hasAppleSignIn: true };
  assert.deepEqual(of(account({ [today]: { proven: 1 } }, old)), [5, "none", ["no_proof", "regular", "apple_sign_in"]]);
  assert.deepEqual(of(account({ [today]: { burst: 10, proven: 1 } }, old)), [20, "check", ["no_proof", "burst", "apple_sign_in"]]);
  assert.equal(of(account({ [today]: {} }, old))[0], 0); // never below
});

test("Apple's proof only counts on days on which it worked for others", () => {
  const without = account({ [today]: { proven: 0, copies: [] } });
  const nobody = lookAtAll([signs({ [today]: { proven: 0, copies: [] } })]); // nobody had it that day
  assert.equal(of(without, nobody)[0], 0);
  const down = lookAtAll([["2026-12-25", today], ["2026-12-24", today], [today]].map((dates) =>
    signs(Object.fromEntries(dates.map((date) => [date, date === today && dates.length > 1 ? { proven: 0 } : {}])))));
  assert.equal(of(without, down)[0], 0); // two who had it before don't, and one does
  const flood = lookAtAll([signs({ [today]: {} }), ...Array(50).fill(signs({ [today]: { proven: 0, copies: [] } }))]);
  assert.equal(of(without, flood)[0], 20); // bots that never had it can't make it look broken
});

test("accounts that belong together are counted: by copy of the app, network and Apple Account", () => {
  const [one, two] = ["a", "b"].map(() => signs({ "2026-12-25": {}, [today]: { copies: ["ipad"] } }, { network: "hotel" }));
  const everyone = lookAtAll([one, two, signs({}, { network: "hotel" }), signs({}, { network: "home" })]);
  const newcomer = (more: Partial<Account> = {}, network: string | null = "hotel") => account({ [today]: { copies: ["ipad"] } }, more, { network });
  const texts = (a: Account, on = today) => scoreOn(on, a, everyone, RULES).reasons.map((r) => r.text);
  assert.deepEqual(texts(newcomer()), ["2 accounts used the same copy of the app", "3 new accounts came from the same network on the day it was made"]);
  assert.deepEqual(texts(newcomer({}, "home")), ["2 accounts used the same copy of the app"]);
  assert.deepEqual(texts(newcomer({ madeAt: noon - 7 * DAY })).length, 1); // the network counts for a week
  const family = newcomer({ accountsMadeAt: [noon, noon - 3 * DAY, noon - 40 * DAY] }, null);
  assert.deepEqual(texts(family), ["2 accounts used the same copy of the app", "2 accounts made with the same Apple Account within 30 days"]);
  assert.equal(texts(newcomer({ isUsedPhone: true }, null))[1], "Someone had free days on this iPhone before, with another Apple Account");
});

test("limits reached on several days in a row, and long days, count as well", () => {
  const limits = (...limitDays: string[]) => of(account({ [today]: {} }, {}, { limitDays }))[0];
  assert.deepEqual([limits(today), limits("2026-12-24", today), limits("2026-12-25", today), limits("2026-12-18", "2026-12-19")], [0, 0, 5, 0]);
  const long = scoreOn(today, account({ [today]: { hours: Array.from({ length: 21 }, (_, h) => h) } }), others, RULES);
  assert.deepEqual(long.reasons.map((r) => r.text), ["Active in 21 of 24 hours"]);
});

test("rules that make no sense are refused", () => {
  assert.deepEqual(parseRules({ ...RULES, extra: 1 }), RULES);
  const refused = (change: object) => assert.throws(() => parseRules({ ...RULES, ...change }), (err) => err instanceof HttpError && err.status === 400);
  refused({ points: { unknown_sign: { "1": 5 } } });
  refused({ points: { burst: { "0": 5 } } });
  refused({ points: { burst: { "20": 500 } } });
  refused({ points: undefined });
  refused({ most: { weather: 5 } });
  refused({ levels: { check: 50, block: 20, review: 80 } });
  refused({ blockNeeds: "30" });
  for (const nothing of [undefined, null, 5, []]) assert.throws(() => parseRules(nothing), HttpError);
});

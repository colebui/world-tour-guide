// The risk score: how much does an account look like a bot, or like someone who gets around the limits?
//
// It goes from 0 to 100. Each sign below comes to a number, such as how many guides someone asked for in a day
// while the app never asked for anything by itself. From a certain number on it gives points, and signs of trust
// take some away. Which points they are isn't in this repository, because it's public: they are in Firestore
// (settings/risk), and an admin can change them (admin.ts).
//
// For now, only the admin console shows the score. Nobody is checked, blocked or banned by it. It's worked out when
// the console asks, so new points also show what the last four weeks would have looked like with them.

import { dateOf } from "../tokens";
import { COUNTS_FOR_DAYS, DAY_MS, type Day, type Signs } from "./signs";

// ---- What it's worked out from -----------------------------------------------------------------

/** One account, with everything about it that counts. */
export interface Account {
  signs: Signs;
  /** When it was made. Null for one from before that was written down. */
  madeAt: number | null;
  /** When each account of the same person was made, this one included (people.ts). */
  accountsMadeAt: readonly number[];
  /** Someone else had free days on this iPhone before (phoneMark.ts). */
  isUsedPhone: boolean;
  email: string | null;
  hasAppleSignIn: boolean;
  /** Since when they have been paying. Null if they aren't now. */
  payingSince: number | null;
}

/** What only shows when all accounts are looked at together. */
export interface Everyone {
  /** How many accounts were made on a network in one day, by its stand-in. */
  networks: Map<string, number>;
  /** How many accounts used one copy of the app in a day, by "date/stand-in". */
  copies: Map<string, number>;
  /** The days on which Apple's proof worked. */
  proofWorked: Set<string>;
}

export function lookAtAll(all: readonly Signs[]): Everyone {
  const networks = new Map<string, number>(), copies = new Map<string, number>(), proof = new Map<string, number>();
  const add = (sums: Map<string, number>, key: string, n = 1) => sums.set(key, (sums.get(key) ?? 0) + n);
  for (const { network, days } of all) {
    if (network) add(networks, network);
    // A bot never has the proof, so it can't make a day look like one on which it didn't work.
    const hasHadProof = Object.values(days).some((day) => day.proven > 0);
    for (const [date, day] of Object.entries(days)) {
      for (const copy of day.copies) add(copies, `${date}/${copy}`);
      if (hasHadProof) add(proof, date, day.proven > 0 ? 1 : -1);
    }
  }
  const proofWorked = new Set([...proof].filter(([, sum]) => sum >= 0).map(([date]) => date)); // for at least half of them
  return { networks, copies, proofWorked };
}

// ---- The signs ---------------------------------------------------------------------------------

/** Signs of the same kind can have a maximum together. */
type Kind = "app" | "accounts" | "behavior" | "network" | "email" | "trust";

/** What a sign comes to. The console shows the text, so it never names a person, a place or an address. */
interface Found { value: number; text: string; on?: string }
const nothing: Found = { value: 0, text: "" };
const yes = (is: boolean, text: string): Found => (is ? { value: 1, text } : nothing);

interface Seen {
  account: Account;
  everyone: Everyone;
  /** The last seven days up to the one it's worked out for. Days without a request are missing. */
  days: [string, Day][];
  /** The end of that day. */
  end: number;
}

/** The day with the most of something. */
function peak(days: Seen["days"], count: (day: Day, date: string) => number, text: (n: number, day: Day) => string): Found {
  return days.reduce((best, [on, day]) => {
    const value = count(day, on);
    return value > best.value ? { value, text: text(value, day), on } : best;
  }, nothing);
}

const daysSince = (at: number, end: number) => Math.floor((end - at) / DAY_MS);
const hoursShare = ({ hours }: Day) => Math.round((100 * hours.length) / 24);

/** Well-known services for addresses that anyone can have for a few minutes. */
const THROWAWAY = new Set(
  ("10minutemail.com 20minutemail.com anonbox.net burnermail.io byom.de discard.email dispostable.com dropmail.me " +
  "fakeinbox.com getairmail.com getnada.com grr.la guerrillamail.com guerrillamail.info guerrillamail.net " +
  "guerrillamail.org guerrillamailblock.com incognitomail.org inboxkitten.com mail-temp.com mailcatch.com " +
  "maildrop.cc mailinator.com mailnesia.com mailnull.com mintemail.com moakt.com mohmal.com mytemp.email nada.email " +
  "sharklasers.com spam4.me spamgourmet.com temp-mail.org tempail.com tempmail.dev tempmailo.com tempr.email " +
  "throwawaymail.com trash-mail.com trashmail.com trashmail.de yopmail.com yopmail.fr yopmail.net").split(" ")
);

const SIGNS = {
  no_proof: ["app", ({ days, everyone }) => peak(days,
    (day, date) => (everyone.proofWorked.has(date) && day.proven < day.asked / 2 ? day.asked - day.proven : 0),
    (n, day) => `${n} of ${day.asked} requests came without Apple's proof that they are from the real app`)],
  shared_copy: ["app", ({ days, everyone }) => peak(days,
    (day, date) => Math.max(0, ...day.copies.map((copy) => everyone.copies.get(`${date}/${copy}`) ?? 0)),
    (n) => `${n} accounts used the same copy of the app`)],
  apple_account: ["accounts", ({ account, end }) => {
    const n = account.accountsMadeAt.filter((at) => at < end && daysSince(at, end) < 30).length;
    return { value: n, text: `${n} accounts made with the same Apple Account within 30 days` };
  }],
  used_phone: ["accounts", ({ account }) => yes(account.isUsedPhone, "Someone had free days on this iPhone before, with another Apple Account")],
  only_guides: ["behavior", ({ days }) => peak(days, (day) => (day.hasOwnCalls ? 0 : day.asked),
    (n) => `Asked for ${n} guides or plans, and never for anything that the app asks for by itself`)],
  burst: ["behavior", ({ days }) => peak(days, (day) => day.burst, (n) => `${n} new guides within an hour`)],
  clockwork: ["behavior", ({ days }) => peak(days, (day) => Math.max(day.even, hoursShare(day)),
    (n, day) => (n === day.even ? `${n}% of the pauses between requests were the same` : `Active in ${day.hours.length} of 24 hours`))],
  daily_limit: ["behavior", ({ account, end }) => {
    let row = 0;
    return Array.from({ length: COUNTS_FOR_DAYS }, (_, i) => dateOf(end - (COUNTS_FOR_DAYS - i) * DAY_MS)).reduce((best, on) => {
      row = account.signs.limitDays.includes(on) ? row + 1 : 0;
      return row > best.value ? { value: row, text: `Reached a daily limit ${row} days in a row`, on } : best;
    }, nothing);
  }],
  rushed: ["behavior", ({ days }) => peak(days, (day) => day.rushed, (n) => `Went on ${n} times after being told to slow down`)],
  data_center: ["network", ({ days }) => {
    const n = days.reduce((sum, [, day]) => sum + day.hosted, 0);
    return { value: n, text: `${n} requests came from a data center, like those of bots and some VPNs` };
  }],
  same_network: ["network", ({ account: { signs, madeAt }, everyone, end }) => {
    if (!signs.network || !madeAt || madeAt >= end || daysSince(madeAt, end) >= COUNTS_FOR_DAYS) return nothing;
    const n = everyone.networks.get(signs.network) ?? 0;
    return { value: n, text: `${n} new accounts came from the same network on the day it was made`, on: dateOf(madeAt) };
  }],
  throwaway_email: ["email", ({ account }) => yes(THROWAWAY.has(account.email?.split("@").pop()?.toLowerCase() ?? ""), "Has a throwaway email address")],
  paying: ["trust", ({ account: { payingSince }, end }) => {
    const n = payingSince === null ? 0 : daysSince(payingSince, end);
    return { value: n, text: `Has been paying for ${n} days` };
  }],
  apple_sign_in: ["trust", ({ account }) => yes(account.hasAppleSignIn, "Signed in with Apple")],
  regular: ["trust", ({ account: { madeAt }, end }) => {
    const n = madeAt === null ? 0 : daysSince(madeAt, end);
    return { value: n, text: `Has been around for ${n} days without anything unusual` };
  }],
} satisfies Record<string, [Kind, (seen: Seen) => Found]>;

export type Sign = keyof typeof SIGNS;
export const SIGN_NAMES = Object.keys(SIGNS) as Sign[];
export const KINDS = [...new Set(Object.values(SIGNS).map(([kind]) => kind))];

// ---- The score ---------------------------------------------------------------------------------

/** What an admin sets. */
export interface Rules {
  /** For each sign, from which number on it gives how many points: { "3": 5, "5": 10 }. The highest number reached counts. */
  points: Partial<Record<Sign, Record<string, number>>>;
  /** The most that all signs of a kind give together. */
  most: Partial<Record<Kind, number>>;
  /** From which score on someone should have to show that they are a person, be blocked for a day, or stay blocked until an admin has looked. */
  levels: { check: number; block: number; review: number };
  /** Nobody is blocked for less than that from what they do. Where they come from isn't enough. */
  blockNeeds: number;
}

export type Level = "none" | "check" | "block" | "review";
export interface Reason { sign: Sign; points: number; text: string; on: string | null }
export interface Score { score: number; level: Level; reasons: Reason[] }

function pointsFor(steps: Record<string, number> = {}, value: number): number {
  const reached = Object.keys(steps).map(Number).filter((from) => value >= from);
  return reached.length ? steps[Math.max(...reached)] : 0;
}

/** An account's score as it is, or was, on a day. */
export function scoreOn(date: string, account: Account, everyone: Everyone, rules: Rules): Score {
  const end = Date.parse(date) + DAY_MS;
  const first = dateOf(end - COUNTS_FOR_DAYS * DAY_MS);
  const days = Object.entries(account.signs.days).filter(([day]) => day >= first && day <= date).sort(([a], [b]) => a.localeCompare(b));

  const sums: Partial<Record<Kind, number>> = {};
  const reasons: Reason[] = [];
  for (const sign of SIGN_NAMES) {
    const [kind, look] = SIGNS[sign] as [Kind, (seen: Seen) => Found];
    if (sign === "regular" && sums.behavior) continue; // there is something unusual
    const { value, text, on = null } = look({ account, everyone, days, end });
    const points = pointsFor(rules.points[sign], value);
    if (!points) continue;
    reasons.push({ sign, points, text, on });
    sums[kind] = Math.min((sums[kind] ?? 0) + points, rules.most[kind] ?? Infinity);
  }

  const score = Math.max(0, Math.min(100, Object.values(sums).reduce((sum, n) => sum + n, 0)));
  const { check, block, review } = rules.levels;
  const mayBlock = account.payingSince === null && (sums.behavior ?? 0) >= rules.blockNeeds;
  const level = score < check ? "none" : score < block || !mayBlock ? "check" : score < review ? "block" : "review";
  return { score, level, reasons: reasons.sort((a, b) => b.points - a.points) };
}

/** The highest score that an account had on a day on which it asked for something, and the last such day. */
export function highestScore(account: Account, everyone: Everyone, rules: Rules): Score & { on: string } {
  return Object.keys(account.signs.days).sort()
    .map((on) => ({ ...scoreOn(on, account, everyone, rules), on }))
    .reduce((best, next) => (next.score >= best.score ? next : best));
}

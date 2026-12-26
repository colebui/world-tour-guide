// The names of bars that seem to have a weekly night. A search for karaoke comes across many of them, in guides
// and old lists, without a page that proves it. The next search looks for each one by its name. So it does for
// the nights that were found some weeks ago, or they would soon be gone from the app.
//
// A bar that was looked for in vain is left alone for a week. When a later search comes across its name, it gets
// one more chance, and then a rest of four weeks. Otherwise every look at the area would pay for it again. One
// that is still in the app is worth a try every week.

import { Timestamp } from "firebase-admin/firestore";
import { beginsLike, GENERIC, sameName, telling } from "./matchPlace";
import { daysFrom } from "./store";
import { words } from "./text";

/** What an area keeps for each kind of weekly night (AreaDoc.leads). */
export interface Leads {
  /** The bars to look for next, the surest first. */
  names: string[];
  /** Those that a search looked for in vain, or that can't be shown, and until when they are left alone. */
  resting: { name: string; until: Timestamp }[];
}

/** What is known of the bars before or after a search. All are names. */
export interface Outcome {
  /** Bars whose night is in the app and needn't be looked for. */
  known: readonly string[];
  /** Bars whose night has to be found again. */
  old?: readonly string[];
  /** Bars that have such a night, only Google couldn't be asked where they are. */
  proven?: readonly string[];
  /** Bars that are closed or too far away, or that Google doesn't know. */
  unplaced?: readonly string[];
  /** What the search asked for, and the bars that it only came across. */
  queries?: readonly string[];
  named?: readonly string[];
}

/** Enough for one look at the area and the next. */
const MAX_NAMES = 24;
const MAX_RESTING = 60;
/** The search a week later may look for it again. */
const FIRST_REST_DAYS = 6;
const REST_DAYS = 28;

/** The list for the next search. `city` says nothing about which bar it is. Pure; tested. */
export function leadsAfter(
  before: Leads | undefined, { known, old = [], proven = [], unplaced = [], queries = [], named = [] }: Outcome, city: string | null, now = Timestamp.now(),
): Leads {
  const plain = new Set([...GENERIC, "karaoke", "trivia", "quiz", ...words(city ?? "")]);
  const own = (name: string) => { const some = telling(name, plain); return some.length ? some : words(name); };
  // "Highball" is nothing new when there is "The Highball South Lamar". But "The Crown" is, beside the "Rose & Crown". And a
  // night that is stored stands for itself: finding one in the "Continental Club Gallery" says nothing about the "Continental Club".
  const isIn = (names: readonly string[]) => (name: string) =>
    names.map(own).some((other) => (old.includes(name) ? other.join("") === own(name).join("") : beginsLike(other, own(name))));
  const isNotIn = (names: readonly string[]) => (name: string) => !isIn(names)(name);
  const namesOf = (rows: Leads["resting"]) => rows.map(({ name }) => name);
  const isAfter = (t: Timestamp) => t.toMillis() > now.toMillis();

  const waited = [...old, ...(before?.names ?? [])];
  const waiting = [...waited, ...named];
  const all = [...waiting, ...known, ...proven, ...unplaced];
  const isShared = (w: string, name: string) => all.some((other) => own(other).includes(w) && !sameName(other, name));
  // Was one of the queries for this bar? Claude shortens names, so most of one will do. But "Infamous Brewing Co. trivia"
  // wasn't for another "Brewing Co." And for a bar that a search only came across it takes the whole name, because "karaoke
  // bar Hyde Park" wasn't for the "Hyde Park Bar & Grill".
  const wasAskedFor = (name: string) => queries.map(words).some((q) => {
    if (!waited.includes(name)) return words(name).every((w) => w === "the" || q.includes(w));
    const there = own(name).filter((w) => q.includes(w));
    return there.length * 2 > own(name).length && (there.length === own(name).length || there.some((w) => !isShared(w, name)));
  });
  const inVain = [...new Set([...unplaced, ...waiting.filter(wasAskedFor)])].filter(isNotIn([...known, ...proven]));
  // Kept for some time after its rest, or nobody could tell the second time from the first.
  const past = (before?.resting ?? []).filter(({ name, until }) => isAfter(daysFrom(until, REST_DAYS)) && isNotIn(known)(name));
  const isSecond = (name: string) => isIn(namesOf(past))(name) && !isIn(old)(name);
  const resting = [
    ...inVain.map((name) => ({ name, until: daysFrom(now, isSecond(name) ? REST_DAYS : FIRST_REST_DAYS) })),
    ...past.filter(({ name }) => !inVain.includes(name)),
  ].slice(0, MAX_RESTING);
  const isAwake = isNotIn(namesOf(resting.filter(({ until }) => isAfter(until))));
  const names = [...proven, ...waiting.filter(isAwake)].filter(isNotIn(known));
  return { names: names.filter((name, i) => isNotIn(names.slice(0, i))(name)).slice(0, MAX_NAMES), resting };
}

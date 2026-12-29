// How many tokens someone has left. What takes how many is in tokens.ts, and what they get in plans.ts.
//
// They come out of two purses, each a document in token_purses:
//   - one for the month that someone is in. Their plan fills it, and what's left ends with the month.
//   - `extra`, for tokens that never run out: those for a start, and the ones they bought. It's for when the month's are gone.
//
// Purses belong to a person, who can have several accounts (people.ts). The `owner` is that person, or the account as
// long as nobody knows whose it is. A paid month's purse goes by the purchase instead, so someone who deletes their
// account and restores the purchase on a new one goes on with what was left.
//
// Work that takes a while holds its tokens before it starts. Otherwise several guides opened in the same second would
// all fit under the same last ones.
//
// A purse doesn't say when someone used tokens, or for which place.

import { FieldValue, getFirestore, Timestamp, type DocumentReference, type DocumentSnapshot, type Transaction } from "firebase-admin/firestore";
import { userRef, type UserDoc } from "./metering";
import { allowanceOf, carriedOver, hadStart, paidMonth, START_TOKENS, TOKEN_USD, type Allowance, type Subscription } from "./plans";
import type { Action } from "./tokens";

/** One document in token_purses. Each field is missing until there is something to say. */
export interface Purse {
  owner?: string;
  /** Used so far, and what that really cost us. */
  tokens?: number;
  costUsd?: number;
  /** For work under way. One that is over its time belongs to a server that died, and counts for nothing. */
  holds?: Record<string, { tokens: number; until: Timestamp }>;
  /** Only for a month: what its tokens went to, and those from `extra` meanwhile. */
  actions?: Partial<Record<Action, { times: number; tokens: number }>>;
  /** Only for a month: when something was first refused. */
  refusedAt?: Timestamp;
  /** Only in `extra`: the packs they bought, by a hash of the store's number for the purchase. */
  bought?: Record<string, Pack>;
  /** Only in `extra`: what an admin gave them with a new trial. */
  given?: number;
  expiresAt?: Timestamp;
}

/** A pack that someone bought (revenuecat.ts). It has no tokens any more once the store gave the money back. */
export interface Pack {
  tokens: number;
  /** When that was. Messages about a purchase can come twice, and in any order. */
  at: Timestamp;
  /** From Apple's test environment, where nobody pays. */
  isTest: boolean;
}

export const PURSES_COLLECTION = "token_purses";
const purses = () => getFirestore().collection(PURSES_COLLECTION);
type Pair<T> = [month: T, extra: T];

/** A paid month goes on while a payment is late, up to four weeks if App Store Connect allows that. Its purse has to last that long. */
const KEPT_MS = 35 * 86_400_000;
/** A tester can buy packs without end. */
const MOST_FROM_TESTS = 1_200;
const NOT_FOUND = 5; // gRPC status code
const plus = (n: number) => FieldValue.increment(n);

// ---- What is left ------------------------------------------------------------------------------

/** What counts as used: the tokens, or the real cost if that's more. */
export const usedOf = ({ tokens = 0, costUsd = 0 }: Pick<Purse, "tokens" | "costUsd">) => Math.max(tokens, Math.round(costUsd / TOKEN_USD));

const isOver = (hold: { until: Timestamp }, now: number) => hold.until.toMillis() <= now;
const heldIn = ({ holds = {} }: Purse, now: number) => Object.values(holds).reduce((sum, hold) => sum + (isOver(hold, now) ? 0 : hold.tokens), 0);

/** Everything that was ever put into `extra`. */
function putIn({ bought = {}, given = 0 }: Purse, user: UserDoc): number {
  const packs = (isTest: boolean) => Object.values(bought).reduce((sum, pack) => sum + (pack.isTest === isTest ? pack.tokens : 0), 0);
  return (hadStart(user) ? 0 : START_TOKENS) + given + packs(false) + Math.min(MOST_FROM_TESTS, packs(true));
}

/** Where someone stands. */
export interface Balance {
  allowance: Allowance;
  /** Used of this month's tokens. */
  used: number;
  /** Left of those that never run out. When the store gave money back for tokens that were used, the next ones make up for them. */
  extra: number;
  /** What is neither used nor held for something. */
  free: Pair<number>;
}

/** Pure; tested. */
export function balanceOf(user: UserDoc, [month, extra]: Pair<Purse>, now = Date.now()): Balance {
  const allowance = allowanceOf(user, now);
  const [used, left] = [usedOf(month), putIn(extra, user) - usedOf(extra)];
  const free: Pair<number> = [allowance.tokens - used - heldIn(month, now), left - heldIn(extra, now)];
  return { allowance, used, extra: Math.max(0, left), free: [Math.max(0, free[0]), Math.max(0, free[1])] };
}

/** Someone's two purses, as they were a moment ago. */
export interface Purses {
  uid: string;
  owner: string;
  refs: Pair<DocumentReference>;
  docs: Pair<Purse>;
  /** Which of the documents were there. */
  found: Pair<boolean>;
  balance: Balance;
}

const extraRef = (owner: string) => purses().doc(`extra_${owner}`);
const monthRef = ({ id, isPaid }: Allowance, owner: string) => purses().doc(isPaid ? id : `${id}_${owner}`);

/** The documents of someone's two purses. */
export function pursesOf(uid: string, user: UserDoc, now = Date.now()): Pair<DocumentReference> {
  const owner = user.person ?? uid;
  return [monthRef(allowanceOf(user, now), owner), extraRef(owner)];
}

export function pursesFrom(uid: string, user: UserDoc, refs: Pair<DocumentReference>, snapshots: readonly DocumentSnapshot[], now = Date.now()): Purses {
  const docs = snapshots.map((doc) => (doc.data() ?? {}) as Purse) as Pair<Purse>;
  return { uid, owner: user.person ?? uid, refs, docs, found: snapshots.map((doc) => doc.exists) as Pair<boolean>, balance: balanceOf(user, docs, now) };
}

export type Read = (...refs: DocumentReference[]) => Promise<DocumentSnapshot[]>;
/** Someone's two purses as they are now, or as a transaction reads them. */
export async function readPurses(uid: string, user: UserDoc, read: Read = (...refs) => getFirestore().getAll(...refs)): Promise<Purses> {
  const now = Date.now();
  const refs = pursesOf(uid, user, now);
  return pursesFrom(uid, user, refs, await read(...refs), now);
}

// ---- Taking tokens -----------------------------------------------------------------------------

/** How many tokens come out of each purse. */
export type Parts = Pair<number>;

/** Takes the month's tokens first. For `most`, or as many as there are, and null when that's fewer than `least`. Pure; tested. */
export function partsOf([month, extra]: Balance["free"], least: number, most: number): Parts | null {
  if (month + extra < least) return null;
  const first = Math.min(month, most);
  return [first, Math.min(extra, most - first)];
}
/** The purses that a piece of work needs. It always counts in the month's, which says what tokens went to. */
const needed = (refs: Pair<DocumentReference>, parts: Parts) => (parts[1] ? refs : refs.slice(0, 1));

/** What a purse always says, once it's there. The one for a month says until when it's needed. */
const about = (owner: string, month?: Allowance): Purse =>
  ({ owner, ...(month && { expiresAt: Timestamp.fromMillis(month.endsAt.getTime() + KEPT_MS) }) });
/** The same for both of someone's purses. */
const aboutBoth = ({ owner, balance }: Purses): Pair<Purse> => [about(owner, balance.allowance), about(owner)];

/** Holds tokens for a piece of work. For a transaction that has read the purses. */
export function hold(tx: Transaction, from: Purses, id: string, parts: Parts, until: Timestamp): void {
  const now = Date.now();
  needed(from.refs, parts).forEach((ref, i) => {
    const forgotten = Object.entries(from.docs[i].holds ?? {}).filter(([, hold]) => isOver(hold, now)).map(([old]) => [old, FieldValue.delete()]);
    tx.set(ref, { ...aboutBoth(from)[i], holds: { ...Object.fromEntries(forgotten), [id]: { tokens: parts[i], until } } }, { merge: true });
  });
}

/** For work that holds nothing: makes the purses that aren't there yet, because take() doesn't. */
export async function makePurses(from: Purses, parts: Parts): Promise<void> {
  await Promise.all(needed(from.refs, parts).map((ref, i) => (from.found[i] ? undefined : ref.set(aboutBoth(from)[i], { merge: true }))));
}

/** What a piece of work came to. */
export interface Work { action: Action; times: number; tokens: number; costUsd: number }

/** How a piece of work is paid out of the two purses. If it takes more than was meant for it, that's the month's, which starts over. Pure; tested. */
export function shareOut({ tokens, costUsd }: Pick<Work, "tokens" | "costUsd">, parts: Parts): Pair<{ tokens: number; costUsd: number }> {
  const extra = Math.max(0, Math.min(parts[1], tokens - parts[0]));
  const share = tokens ? extra / tokens : parts[0] ? 0 : 1; // work that failed can have cost something, too
  return [{ tokens: tokens - extra, costUsd: costUsd * (1 - share) }, { tokens: extra, costUsd: costUsd * share }];
}

/**
 * Takes the tokens for a piece of work that is over, and lets go of what was held for it under `id`. It never makes a purse:
 * when it's gone, either the account was deleted, or it turned out to be one of a person's, who has a purse already.
 */
export async function take({ uid, owner, refs }: Purses, id: string, parts: Parts, work: Work): Promise<void> {
  const shares = shareOut(work, parts);
  const pay = (from: Pair<DocumentReference>) => {
    const batch = getFirestore().batch();
    needed(from, parts).forEach((ref, i) => {
      batch.update(ref, {
        tokens: plus(shares[i].tokens), costUsd: plus(shares[i].costUsd), [`holds.${id}`]: FieldValue.delete(),
        ...(i === 0 && work.times && { [`actions.${work.action}.times`]: plus(work.times), [`actions.${work.action}.tokens`]: plus(work.tokens) }),
      });
    });
    return batch.commit();
  };
  try {
    await pay(refs);
  } catch (err) {
    if ((err as { code?: unknown }).code !== NOT_FOUND) throw err;
    const user = (await userRef(uid).get()).data() as UserDoc | undefined;
    if (user?.person && user.person !== owner) await pay(pursesOf(uid, user));
  }
}

/** Notes when something was first refused in a month. */
export const noteRefusal = (from: Purses) => from.refs[0].set({ ...aboutBoth(from)[0], refusedAt: Timestamp.now() }, { merge: true });

// ---- Filling them ------------------------------------------------------------------------------

/** Writes down a pack, or that its money went back. False when that's known already, or something newer is. */
export function savePack(uid: string, purchase: string, pack: Pack): Promise<boolean> {
  return getFirestore().runTransaction(async (tx) => {
    const owner = (await tx.get(userRef(uid))).get("person") ?? uid;
    const known = ((await tx.get(extraRef(owner))).data() as Purse | undefined)?.bought?.[purchase];
    if (known && known.at.toMillis() >= pack.at.toMillis()) return false;
    tx.set(extraRef(owner), { owner, bought: { [purchase]: pack } }, { merge: true });
    return true;
  });
}

/**
 * For someone who gets their free days back: as many tokens as at the start, unless they have more. What they used beyond
 * their last ones is forgiven. For a transaction that writes what this returns.
 */
export async function startAgain(tx: Transaction, uid: string, user: UserDoc): Promise<() => void> {
  const ref = extraRef(user.person ?? uid);
  const purse = ((await tx.get(ref)).data() ?? {}) as Purse;
  const missing = START_TOKENS - (putIn(purse, { ...user, usedDays: [] }) - usedOf(purse));
  return () => { if (missing > 0) tx.set(ref, { owner: user.person ?? uid, given: plus(missing) }, { merge: true }); };
}

/**
 * When a new paid month begins before the last one was over, or after that one was refunded: what goes along to it (plans.ts).
 * For a transaction that writes what this returns.
 */
export async function carryOver(tx: Transaction, uid: string, user: UserDoc, subscription: Subscription): Promise<() => void> {
  const [last, startsAt] = [user.subscription ?? {}, subscription.startsAt?.toMillis()];
  const old = startsAt !== undefined && last.purchase === subscription.purchase ? paidMonth(user, startsAt - 1) : null;
  const next = startsAt !== undefined ? paidMonth({ ...user, subscription }, startsAt) : null;
  if (!old || !next || old.id === next.id) return () => undefined;
  const owner = user.person ?? uid;
  const used = usedOf(((await tx.get(monthRef(old, owner))).data() ?? {}) as Purse);
  const tokens = carriedOver(used, old, last, subscription);
  return () => { if (tokens) tx.set(monthRef(next, owner), { ...about(owner, next), tokens: plus(tokens) }, { merge: true }); };
}

// ---- People and accounts -----------------------------------------------------------------------

/** Adds amounts to those that are there. */
const plusEach = <T extends Record<string, number>>(amounts: T) => Object.fromEntries(Object.entries(amounts).map(([name, n]) => [name, plus(n)]));

/**
 * An account turned out to be one of a person's (people.ts), so what's in its purses goes into theirs. `user` is the account
 * as it is then. For a transaction that writes what this returns.
 */
export async function joinPurses(tx: Transaction, uid: string, user: UserDoc & { person: string }): Promise<() => void> {
  const { person } = user;
  const month = allowanceOf({ ...user, subscription: undefined });
  const [paid, refs, theirs] = [pursesOf(uid, user)[0], [monthRef(month, uid), extraRef(uid)], [monthRef(month, person), extraRef(person)]];
  const [paidMonth, own, ownExtra, theirExtra] = await tx.getAll(paid, ...refs, theirs[1]);
  return () => {
    if (paidMonth.get("owner") === uid) tx.update(paid, { owner: person });
    [own, ownExtra].forEach((doc, i) => {
      if (!doc.exists) return;
      const { tokens = 0, costUsd = 0, holds, actions = {}, bought, given } = doc.data() as Purse;
      let used = { tokens, costUsd };
      if (i === 1) {
        // Each account had tokens for a start, but a person only has them once. What was used of the others mustn't cost them any that they buy.
        const other = (theirExtra.data() ?? {}) as Purse;
        const most = putIn({ bought: { ...bought, ...other.bought }, given: (given ?? 0) + (other.given ?? 0) }, user) - usedOf(other);
        if (usedOf(used) > most) used = { tokens: Math.max(0, most), costUsd: 0 };
      }
      const spent = Object.entries(actions).map(([action, use]) => [action, plusEach(use)]);
      // An empty map would wipe what's there.
      tx.set(theirs[i], {
        ...about(person, i === 0 ? month : undefined), ...plusEach(used),
        ...(holds && Object.keys(holds).length && { holds }), ...(spent.length && { actions: Object.fromEntries(spent) }),
        ...(bought && { bought }), ...(given && { given: plus(given) }),
      }, { merge: true });
      tx.delete(refs[i]);
    });
  };
}

/**
 * When an account is deleted. A person's own purses stay as long as they have another account. A paid month's always stays until it's
 * over, but it doesn't say any more whose it was, or what the tokens went to.
 */
export async function deletePurses(uid: string, person?: string): Promise<void> {
  const others = person ? (await getFirestore().collection("users").where("person", "==", person).limit(2).get()).docs.filter((doc) => doc.id !== uid) : [];
  const { docs } = await purses().where("owner", "in", [uid, ...(person && !others.length ? [person] : [])]).get();
  await Promise.all(docs.map((doc) => (doc.id.endsWith(`_${doc.get("owner")}`)
    ? doc.ref.delete()
    : doc.ref.update({ owner: FieldValue.delete(), actions: FieldValue.delete() }))));
}

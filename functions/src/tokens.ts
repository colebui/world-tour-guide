// World Guide's tokens: what each person uses in a month, and how much that may be.
//
// A token stands for one cent of what something costs us on average. Writing and narrating a new guide costs
// about 17 cents, so it takes 17 tokens. Everyone gets 2,000 a month, which is $20 (USER_MONTHLY_USD), and
// starts over on the 1st, in UTC. The tokens that Claude bills by are something else, see pricing.ts.
//
//   - Only what has to be made takes tokens. A guide that's written already, or is being written for someone
//     else, an area that someone opened earlier this week, and Google's free calls take none. What making it
//     would have cost is written down.
//   - Work that fails takes none either.
//   - The real costs add up next to the tokens. If they are ahead, they are what counts, so nobody costs us
//     more than the limit, even if a price below is too low.
//   - The tokens for a piece of work are held before it starts. Otherwise several guides opened in the same
//     second would all fit under the same last token. A guide's price is only known once Google has said how
//     famous the place is, so the last one of a month can go over by 21 tokens.
//   - Past the limit, whatever is there already still opens.
//   - Someone can have several accounts (people.ts). Each counts its own, and the limit is for all of them together.
//
// It's all in one document per account and month, token_months/{YYYY-MM}_{uid}, which the admin console reads
// (tokenRoutes.ts). It never says which place or area something was for, nor when, if that would give it away
// (UNDATED). Fields: docs/usage-and-audit.md

import { randomBytes } from "crypto";
import * as logger from "firebase-functions/logger";
import {
  FieldPath, FieldValue, getFirestore, Timestamp, type DocumentReference, type Query, type QuerySnapshot, type Transaction,
} from "firebase-admin/firestore";
import { HttpError } from "./auth";
import { dollars } from "./budget";
import { MOST_ACCOUNTS, type UserDoc } from "./metering";
import { estimateCostUsd } from "./pricing";
import type { Part } from "./trending/areas";
import { track } from "./usage";

// ---- Prices ------------------------------------------------------------------------------------

export const TOKEN_USD = 0.01;
/** Change it together with a price. */
export const TOKEN_PRICES_VERSION = "2026-12-26";

/**
 * What looking around an area takes, for each part that had to be searched (trending/areas.ts). It's what the
 * searches of December 25 and 26, 2026 cost on average.
 */
const AREA_TOKENS: Record<Part, number> = { sights: 10, articles: 36, publishers: 29, karaoke: 20, trivia: 22, nights: 18, events: 35 };
export const areaTokens = (parts: readonly Part[]) => parts.reduce((sum, part) => sum + AREA_TOKENS[part], 0);

interface Price {
  /** What the admin console calls it. */
  label: string;
  /** What it costs us on average. */
  usd: number;
  /** What that is made of. The console shows it next to the number, where there's room for about 60 characters. */
  basis: string;
}
const google = (label: string, model: string): Price =>
  ({ label, usd: estimateCostUsd(model, { requests: 1 }), basis: "Google's list price. None while its free calls last." });

export const PRICES = {
  guide: { label: "New guide", usd: 0.17, basis: "Text and web search 7 cents, voice 9, Google up to 2." },
  famous_guide: { label: "New guide, famous place", usd: 0.38, basis: "Text and web search 8 to 9 cents, voice 27, Google up to 2." },
  ready_guide: { label: "New guide, text from a batch", usd: 0.11, basis: "Voice 9 cents, Google up to 2. A batch paid for the text." },
  famous_ready_guide: {
    label: "New guide, famous place, text from a batch", usd: 0.29, basis: "Voice 27 cents, Google up to 2. A batch paid for the text.",
  },
  area_search: {
    label: "Hot places and events in a new area", usd: areaTokens(Object.keys(AREA_TOKENS) as Part[]) * TOKEN_USD,
    basis: "Up to seven searches by Claude. Only those that ran count.",
  },
  venue_search: { label: "What's on at one venue", usd: 0.12, basis: "Claude's search 10 cents, Google's details up to 2." },
  trip_plan: { label: "Trip planner reply", usd: 0.01, basis: "Real replies cost 0.9 to 1.1 cents." },
  map_pins: google("Places on the map", "places-nearby-pro"),
  popular_places: google("Popular places in Discover", "places-nearby-enterprise"),
  place_search: google("Place search", "places-text-search-pro"),
  transit_route: google("Public transport route", "routes-essentials"),
  walk_nearby: google("Places around Walk mode", "places-nearby-enterprise"),
} satisfies Record<string, Price>;
export type Action = keyof typeof PRICES;

export const tokensFor = (action: Action) => Math.max(1, Math.round(PRICES[action].usd / TOKEN_USD));
/** The part of a new guide's tokens that is for its recording, with either voice. Not taken when that can't be made. */
export const VOICE_TOKENS = { standard: 9, premium: 27 };

// ---- Someone's month ---------------------------------------------------------------------------

/** What someone used of one thing. */
export interface Use {
  /** Made for them. */
  new: number;
  /** There already. */
  saved: number;
  tokens: number;
  /** What making it really cost. Google's calls only count once they have to be paid. */
  costUsd: number;
  /** What the ones that were there already would have cost. */
  savedUsd: number;
}

/** One document in token_months. Each field is missing until there is something to say. */
export type TokenMonth = Partial<Pick<Use, "tokens" | "costUsd" | "savedUsd">> & {
  uid?: string;
  /** Whose account it is, if that's known. */
  person?: string;
  /** "2026-12" */
  month?: string;
  /** In tokens, as it was when they last did something that needs some. */
  limit?: number;
  /** Tokens by date, in UTC. Those for UNDATED things are missing. */
  days?: Record<string, number>;
  actions?: Partial<Record<Action, Use>>;
  /** For work under way. One that is over its time belongs to a server that died, and counts for nothing. */
  holds?: Record<string, { tokens: number; until: Timestamp }>;
  /** When something was first refused this month. */
  limitReachedAt?: Timestamp | null;
  /** When something was last made for them, unless it's UNDATED. */
  updatedAt?: Timestamp;
};

/**
 * Things of which the month only says how many there were. Other records have the time at which an area or a venue
 * was searched, but not who asked. With the day here, one could find out, and so where someone was.
 */
const UNDATED: readonly Action[] = ["area_search", "venue_search", "walk_nearby"];

export const MONTHS_COLLECTION = "token_months";
const allMonths = () => getFirestore().collection(MONTHS_COLLECTION);
export const userRef = (uid: string) => getFirestore().collection("users").doc(uid);
export const dateOf = (at = Date.now()) => new Date(at).toISOString().slice(0, 10); // UTC
/** The month that someone's work counts toward. Nothing else decides that. */
export const monthRef = (uid: string, at = Date.now()) => allMonths().doc(`${dateOf(at).slice(0, 7)}_${uid}`);

/** When everyone's tokens start over: the 1st of the next month, in UTC. */
export function startsOver(now = Date.now()): Date {
  const [year, month] = dateOf(now).split("-").map(Number);
  return new Date(Date.UTC(year, month, 1)); // months count from 0 here, so this is the next one
}

/** How many tokens someone may use in a month. An admin can give a person a limit of their own. */
export const limitOf = (user: Pick<UserDoc, "tokenLimitUsd">) =>
  Math.round((user.tokenLimitUsd ?? dollars("USER_MONTHLY_USD", 20)) / TOKEN_USD);

/** What counts toward the limit: the tokens, or the real cost if that's more. */
export const usedOf = ({ tokens = 0, costUsd = 0 }: TokenMonth) => Math.max(tokens, Math.round(costUsd / TOKEN_USD));

const isOver = (hold: { until: Timestamp }, now: number) => hold.until.toMillis() <= now;

/** The tokens that are neither used nor held. `months` are one month of all of a person's accounts. */
export function leftOf(user: Pick<UserDoc, "tokenLimitUsd">, months: readonly TokenMonth[], now = Date.now()): number {
  if (months.length >= MOST_ACCOUNTS) return 0; // there may be more
  const held = months.flatMap((month) => Object.values(month.holds ?? {})).reduce((sum, hold) => sum + (isOver(hold, now) ? 0 : hold.tokens), 0);
  return limitOf(user) - months.reduce((sum, month) => sum + usedOf(month), 0) - held;
}

/** The same month of the person's other accounts, those that used something. */
export async function monthsOfOthers(
  own: DocumentReference,
  { person }: Pick<UserDoc, "person">,
  read: (query: Query) => Promise<QuerySnapshot> = (query) => query.get()
): Promise<TokenMonth[]> {
  if (!person) return [];
  const { docs } = await read(allMonths().where("person", "==", person).where("month", "==", own.id.slice(0, 7)).limit(MOST_ACCOUNTS));
  return docs.filter((doc) => doc.id !== own.id).map((doc) => doc.data() as TokenMonth);
}

/** On account deletion. */
export async function deleteTokenMonths(uid: string): Promise<number> {
  const { docs } = await allMonths().where("uid", "==", uid).get();
  await Promise.all(docs.map((doc) => doc.ref.delete()));
  return docs.length;
}

// ---- One piece of work -------------------------------------------------------------------------

export const OUT_OF_TOKENS = "monthly_limit_reached";
/** How long tokens stay held if the server dies. The longest work, a look around an area, is over in nine minutes. */
const HOLD_MS = 15 * 60_000;
const plus = (n: number) => FieldValue.increment(n);

/**
 * What one piece of work comes to for the person who asked for it. Put it in the work's usage context: then the
 * real costs are added to it (recordUsage), and it's written down when the work is over (usageSaved).
 *
 *   const tab = (usage.tab = new Tab(uid, "venue_search"));
 *   await tab.open();   // 429 when they don't have the tokens
 *   ...
 *   tab.done();         // it went well, so it takes the tokens
 *   await usageSaved(usage);
 */
export class Tab {
  /** Names what it holds. It says nothing about the person, so the request for a look around an area can carry it. */
  readonly id: string;
  readonly ref: DocumentReference;
  private readonly use: Use = { new: 0, saved: 0, tokens: 0, costUsd: 0, savedUsd: 0 };
  private readonly openedAt: number;
  private readonly tokens: number;
  private readonly most: number;
  private limit?: number;
  private person?: string;
  private isHeld = false;
  /** They were refused, for the first time this month. */
  private isRefused = false;
  private closed?: Promise<void>;

  /** It needs `tokens` to start, and holds `most` if there are that many. `action` can still change, when more is known. */
  constructor(
    readonly uid: string,
    public action: Action,
    { tokens = tokensFor(action), most = tokens, id = randomBytes(8).toString("hex"), openedAt = Date.now() }:
      { tokens?: number; most?: number; id?: string; openedAt?: number } = {}
  ) {
    [this.tokens, this.most, this.id, this.openedAt] = [tokens, most, id, openedAt];
    this.ref = monthRef(uid, openedAt);
  }

  /**
   * The tab that a look around an area was asked for with. The request for that has only the tab's id, so nothing
   * we keep says who asked about which area. When it can't be found, the look is on us. Never rejects.
   */
  static async takeOver(id: string): Promise<Tab | undefined> {
    const found = await allMonths().where(new FieldPath("holds", id, "tokens"), ">=", 0).limit(1).get()
      .catch((err) => { logger.error("couldn't find out whose tokens to use", { err: String(err) }); return null; });
    if (!found?.size) return undefined;
    const { uid, holds } = found.docs[0].data() as TokenMonth;
    const tab = new Tab(uid!, "area_search", { id, openedAt: holds![id].until.toMillis() - HOLD_MS });
    tab.isHeld = true;
    return tab;
  }

  /** For something that was there already, once or several times. `usd` is what making it would have cost. */
  static async countReady(uid: string, action: Action, times = 1, usd?: number): Promise<void> {
    const tab = new Tab(uid, action);
    tab.ready(times, usd);
    await tab.close();
  }

  // ---- Before the work ----

  /** Holds the tokens, or refuses with 429 when there aren't enough. For a transaction that has read both documents and written nothing. */
  async hold(tx: Transaction, user: UserDoc, month: TokenMonth): Promise<void> {
    const left = await this.afford(user, month, (query) => tx.get(query));
    const now = Date.now();
    const forgotten = Object.entries(month.holds ?? {}).filter(([, hold]) => isOver(hold, now)).map(([id]) => [id, FieldValue.delete()]);
    const held = { tokens: Math.min(this.most, left), until: Timestamp.fromMillis(this.openedAt + HOLD_MS) };
    tx.set(this.ref, { ...this.about(), holds: { ...Object.fromEntries(forgotten), [this.id]: held } }, { merge: true });
    this.isHeld = true;
  }

  /** The same, in a transaction of its own. */
  open(): Promise<void> {
    return getFirestore().runTransaction(async (tx) => {
      const [user, month] = await tx.getAll(userRef(this.uid), this.ref);
      await this.hold(tx, user.data() ?? {}, month.data() ?? {});
    });
  }

  /** Refuses in the same way, but holds nothing. For quick calls, of which the app makes several at once. */
  async check(): Promise<void> {
    const [user, month] = await getFirestore().getAll(userRef(this.uid), this.ref);
    await this.afford(user.data() ?? {}, month.data() ?? {});
  }

  private async afford(user: UserDoc, month: TokenMonth, read?: (query: Query) => Promise<QuerySnapshot>): Promise<number> {
    this.limit = limitOf(user);
    this.person = user.person;
    const left = leftOf(user, [month, ...(await monthsOfOthers(this.ref, user, read))]);
    if (left >= this.tokens) return left;
    this.isRefused = !month.limitReachedAt;
    const next = startsOver().toLocaleDateString("en-US", { month: "long", day: "numeric", timeZone: "UTC" });
    throw new HttpError(429, OUT_OF_TOKENS, `This month's tokens are used up. New ones come on ${next}. Guides that are already written still open.`);
  }

  // ---- What it comes to ----

  /** It was there already, once or several times. `usd` is what making it would have cost. */
  ready(times = 1, usd = PRICES[this.action].usd): void {
    this.use.saved += times;
    this.use.savedUsd += times * usd;
  }

  /** Adds a real cost, also of work that fails later. */
  spent(usd: number): void {
    this.use.costUsd += usd;
  }

  /** The work went well, so it takes its tokens. An area and a guide have several parts: call it for each. */
  done(tokens = tokensFor(this.action)): void {
    this.use.new = 1;
    this.use.tokens += tokens;
  }

  // ---- When it's over ----

  /** Writes it down and lets go of what was held. Only the first time does something. Never rejects. */
  close(): Promise<void> {
    return (this.closed ??= track(this.write()));
  }

  private async write(): Promise<void> {
    const { use, action } = this;
    const isUsed = Object.values(use).some((n) => n > 0);
    if (!isUsed && !this.isHeld && !this.isRefused) return;
    try {
      await this.ref.set({
        ...this.about(),
        ...(isUsed && {
          tokens: plus(use.tokens), costUsd: plus(use.costUsd), savedUsd: plus(use.savedUsd),
          actions: { [action]: Object.fromEntries(Object.entries(use).map(([field, n]) => [field, plus(n)])) },
        }),
        ...(this.isHeld && { holds: { [this.id]: FieldValue.delete() } }),
        ...(this.isRefused && { limitReachedAt: Timestamp.now() }),
        ...(use.new && !UNDATED.includes(action) && {
          updatedAt: Timestamp.now(),
          ...(use.tokens && { days: { [dateOf(this.openedAt)]: plus(use.tokens) } }),
        }),
      }, { merge: true });
    } catch (err) {
      logger.error("tokens not written down", { action, err: String(err) });
    }
  }

  private about(): TokenMonth {
    return {
      uid: this.uid,
      month: dateOf(this.openedAt).slice(0, 7),
      ...(this.limit !== undefined && { limit: this.limit }),
      ...(this.person && { person: this.person }),
    };
  }
}

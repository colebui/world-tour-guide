// World Guide's tokens: what things take, and what each person used in a month.
//
// A token stands for one cent of what something costs us on average. Writing and narrating a new guide costs
// about 17 cents, so it takes 17 tokens. How many someone gets depends on their plan (plans.ts), and purses.ts keeps
// what is left of them. The tokens that Claude bills by are something else, see pricing.ts.
//
//   - Only what has to be made takes tokens. A guide that's written already, or is being written for someone
//     else, takes none. What making it would have cost is written down.
//   - Google's calls take tokens. For people with a plan only once the month's free calls are gone, because until
//     then they cost us nothing. Without a plan always, or people who don't pay would use up the free ones.
//   - Work that fails takes none either.
//   - Looking around an area for what's hot and what's on takes none. It costs up to $1.70, and a week later it's
//     due again, so it has a budget of its own (trending/budget.ts) and is for people with a plan or free days left.
//   - The real costs add up next to the tokens. If they are ahead, they are what counts, so nobody costs us
//     more than their tokens, even if a price below is too low.
//   - The tokens for a piece of work are held before it starts. A guide's price is only known once Google has said how
//     famous the place is, so someone's last one can go over by 21 tokens.
//   - Without tokens, whatever is there already still opens.
//
// What everyone used is in one document per account and month, token_months/{YYYY-MM}_{uid}, which the admin console
// reads (tokenRoutes.ts). It never says which place something was for, nor when, if that would give it away
// (UNDATED). Fields: docs/usage-and-audit.md

import { randomBytes } from "crypto";
import * as logger from "firebase-functions/logger";
import { FieldValue, getFirestore, Timestamp, type Transaction } from "firebase-admin/firestore";
import { HttpError } from "./auth";
import { userRef, type UserDoc } from "./metering";
import { planOf, TOKEN_USD } from "./plans";
import { estimateCostUsd } from "./pricing";
import { hold, makePurses, noteRefusal, partsOf, readPurses, take, type Parts, type Purses, type Read } from "./purses";
import { track } from "./usage";

// ---- Prices ------------------------------------------------------------------------------------

/** Change it together with a price, a plan or a pack (plans.ts). */
export const TOKEN_PRICES_VERSION = "2026-12-29";

interface Price {
  /** What the admin console calls it. */
  label: string;
  /** What it costs us on average. */
  usd: number;
  /** What that is made of. The console shows it next to the number, where there's room for about 60 characters. */
  basis: string;
}
const google = (label: string, model: string): Price =>
  ({ label, usd: estimateCostUsd(model, { requests: 1 }), basis: "Google's list price. With a plan, none while calls are free." });

export const PRICES = {
  guide: { label: "New guide", usd: 0.17, basis: "Text and web search 7 cents, voice 9, Google up to 2." },
  famous_guide: { label: "New guide, famous place", usd: 0.38, basis: "Text and web search 8 to 9 cents, voice 27, Google up to 2." },
  ready_guide: { label: "New guide, text from a batch", usd: 0.11, basis: "Voice 9 cents, Google up to 2. A batch paid for the text." },
  famous_ready_guide: {
    label: "New guide, famous place, text from a batch", usd: 0.29, basis: "Voice 27 cents, Google up to 2. A batch paid for the text.",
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
  /** "2026-12" */
  month?: string;
  /** Tokens by date, in UTC. Those for UNDATED things are missing. */
  days?: Record<string, number>;
  actions?: Partial<Record<Action, Use>>;
  /** When something was first refused this month, because they had too few tokens for it. */
  limitReachedAt?: Timestamp;
  /** When something was last made for them, unless it's UNDATED. */
  updatedAt?: Timestamp;
};

/**
 * Things of which the month only says how many there were. Other records have the time at which a venue was searched, but
 * not who asked. With the day here, one could find out, and so where someone was.
 */
const UNDATED: readonly Action[] = ["venue_search", "walk_nearby"];

export const MONTHS_COLLECTION = "token_months";
const allMonths = () => getFirestore().collection(MONTHS_COLLECTION);
export const dateOf = (at = Date.now()) => new Date(at).toISOString().slice(0, 10); // UTC
export const monthRef = (uid: string, at = Date.now()) => allMonths().doc(`${dateOf(at).slice(0, 7)}_${uid}`);

/** On account deletion. */
export async function deleteTokenMonths(uid: string): Promise<number> {
  const { docs } = await allMonths().where("uid", "==", uid).get();
  await Promise.all(docs.map((doc) => doc.ref.delete()));
  return docs.length;
}

// ---- One piece of work -------------------------------------------------------------------------

export const OUT_OF_TOKENS = "monthly_limit_reached";
/** How long tokens stay held if the server dies. No work takes that long. */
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
  private readonly id = randomBytes(8).toString("hex");
  private readonly openedAt = Date.now();
  private readonly use: Use = { new: 0, saved: 0, tokens: 0, costUsd: 0, savedUsd: 0 };
  private tokens: number;
  private readonly most: number;
  private readonly paid: number;
  /** Where its tokens come from, once they had enough. */
  private purses?: Purses;
  private parts?: Parts;
  private isHeld = false;
  /** They were refused, for the first time this month. */
  private isRefused = false;
  private closed?: Promise<void>;

  /**
   * It needs `tokens` to start, and holds `most` if there are that many. `action` can still change, when more is known.
   * `paid` is the part of a call to Google that isn't free for us (budget.ts).
   */
  constructor(
    readonly uid: string,
    public action: Action,
    { tokens = tokensFor(action), most = tokens, paid = 1 }: { tokens?: number; most?: number; paid?: number } = {}
  ) {
    [this.tokens, this.most, this.paid] = [tokens, most, paid];
  }

  /** For something that was there already. */
  static async countReady(uid: string, action: Action, times = 1): Promise<void> {
    const tab = new Tab(uid, action);
    tab.ready(times);
    await tab.close();
  }

  // ---- Before the work ----

  /** Holds the tokens, or refuses with 429 when there aren't enough. For a transaction that has read the user and written nothing. */
  async hold(tx: Transaction, user: UserDoc): Promise<void> {
    const { purses, parts } = await this.afford(user, (...refs) => tx.getAll(...refs));
    hold(tx, purses, this.id, parts, Timestamp.fromMillis(this.openedAt + HOLD_MS));
    this.isHeld = true;
  }

  /** The same, in a transaction of its own. */
  open(): Promise<void> {
    return getFirestore().runTransaction(async (tx) => this.hold(tx, (await tx.get(userRef(this.uid))).data() ?? {}));
  }

  /** Refuses in the same way, but holds nothing. For quick calls to Google, of which the app makes several at once. */
  async check(): Promise<void> {
    const user: UserDoc = (await userRef(this.uid).get()).data() ?? {};
    if (planOf(user) !== "free") this.tokens = Math.round(this.tokens * this.paid);
    if (!this.tokens) return;
    const { purses, parts } = await this.afford(user);
    await makePurses(purses, parts);
  }

  private async afford(user: UserDoc, read?: Read): Promise<{ purses: Purses; parts: Parts }> {
    const purses = (this.purses = await readPurses(this.uid, user, read));
    const parts = partsOf(purses.balance.free, this.tokens, this.most);
    if (parts) return { purses, parts: (this.parts = parts) };
    this.isRefused = !purses.docs[0].refusedAt;
    const { endsAt } = purses.balance.allowance;
    const next = endsAt.getTime() > Date.now() ? `on ${endsAt.toLocaleDateString("en-US", { month: "long", day: "numeric", timeZone: "UTC" })}` : "with the next payment";
    throw new HttpError(429, OUT_OF_TOKENS, `This month's tokens are used up. New ones come ${next}. Guides that are already written still open.`);
  }

  // ---- What it comes to ----

  /** It was there already, once or several times. */
  ready(times = 1): void {
    this.use.saved += times;
    this.use.savedUsd += times * PRICES[this.action].usd;
  }

  /** Adds a real cost, also of work that fails later. */
  spent(usd: number): void {
    this.use.costUsd += usd;
  }

  /** The work went well, so it takes its tokens. A guide has a text and a recording: call it for each. */
  done(tokens = this.tokens): void {
    this.use.new = 1;
    this.use.tokens += tokens;
  }

  // ---- When it's over ----

  /** Writes it down and lets go of what was held. Only the first time does something. Never rejects. */
  close(): Promise<void> {
    return (this.closed ??= track(this.write()));
  }

  private async write(): Promise<void> {
    const { use, action, purses, parts } = this;
    const { new: times, tokens, costUsd } = use;
    const isUsed = Object.values(use).some((n) => n > 0);
    try {
      await Promise.all([
        (isUsed || this.isRefused) && this.writeMonth(isUsed),
        this.isRefused && noteRefusal(purses!),
        parts && (this.isHeld || tokens || costUsd) && take(purses!, this.id, parts, { action, times, tokens, costUsd }),
      ]);
    } catch (err) {
      logger.error("tokens not written down", { action, err: String(err) });
    }
  }

  private async writeMonth(isUsed: boolean): Promise<void> {
    const { uid, use, action } = this;
    const day = dateOf(this.openedAt);
    await monthRef(uid, this.openedAt).set({
      uid, month: day.slice(0, 7),
      ...(isUsed && {
        tokens: plus(use.tokens), costUsd: plus(use.costUsd), savedUsd: plus(use.savedUsd),
        actions: { [action]: Object.fromEntries(Object.entries(use).map(([field, n]) => [field, plus(n)])) },
      }),
      ...(this.isRefused && { limitReachedAt: Timestamp.now() }),
      ...(use.new && !UNDATED.includes(action) && { updatedAt: Timestamp.now(), ...(use.tokens && { days: { [day]: plus(use.tokens) } }) }),
    }, { merge: true });
  }
}

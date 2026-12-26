// The door every request from the app goes through: who is calling, and are they within their limits?
//
// Built for speed. On a warm instance the token checks take a few milliseconds, and one Firestore
// transaction covers every limit, so a handler can read its own documents at the same time and
// answer after ONE round trip to Firestore instead of four:
//
//   const doc = readSomething();                    // free and read-only: may start early
//   const uid = await authenticate(req, root);
//   const { allowed, recorded } = admit(req, uid, {...});
//   await allowed;    // limits checked: a saved (already paid for) result may be sent
//   await recorded;   // charge saved: only now may PAID work start
//
// Anything started before `allowed` must be free, read-only, and not sent until `allowed` resolves.
// Paid AI work also needs maySpend(), which keeps the whole backend within its spending ceilings, and a
// Tab, which keeps the person within their month's tokens (tokens.ts).
//
// Calls that have to be quick, such as map pins, have daily caps of their own. withinCap() checks
// what's in memory, then counts the call in Firestore WHILE the work runs. lookUp() is the same for
// work that costs a Google request.

import type { Request } from "firebase-functions/v2/https";
import * as logger from "firebase-functions/logger";
import type { Span } from "@opentelemetry/api";
import { checkApp, HttpError, requireUser, type AppCheck } from "./auth";
import { assertWithinBudget, ceiling, SetAside, type GoogleCall, type Purse } from "./budget";
import { hashNetwork, networkOf, RateWindow } from "./limits";
import { consume, countCall, localDate, type Admission, type MeterInput, type QuietKind } from "./metering";
import { estimateCostUsd } from "./pricing";
import { noteRequest } from "./risk/signs";
import { Tab, tokensFor, type Action } from "./tokens";
import { A, inSpan } from "./tracing";
import { newUsageContext, SYSTEM_UID, track, usageSaved, type UsageContext } from "./usage";

/** What App Check said about a request, for the spending limits below. */
const appChecks = new WeakMap<Request, AppCheck>();

/**
 * Verifies the ID token and App Check token together. Returns the uid and tags the trace with it.
 * Pass null for a call that says where someone is, so its trace never says who it was.
 */
export async function authenticate(req: Request, root: Span | null): Promise<string> {
  return inSpan("auth.verify", "auth", async (span) => {
    const [uid, app] = await Promise.all([requireUser(req), checkApp(req)]);
    appChecks.set(req, app);
    span.setAttribute(A.APP_CHECK, app);
    root?.setAttribute(A.USER_ID, uid);
    return uid;
  });
}

const ignore = () => undefined;

/** Checks and charges every limit in one transaction, traced as one "metering" span. The risk score takes note of the request. */
export function admit(req: Request, uid: string, input: MeterInput): Admission {
  const at = Date.now();
  const { allowed, recorded: saved, giveBackDay } = consume(uid, input);
  const recorded = inSpan("metering", "metering", async (span) => {
    const result = await saved;
    span.setAttribute("wg.subscribed", result.subscribed);
    return result;
  });
  // A caller may await only one of the two; the other must not surface as an unhandled rejection.
  allowed.catch(ignore);
  recorded.catch(ignore);
  const note = (isNew: boolean, refused: string | null) => noteRequest(uid, {
    at, localDay: localDate(input.tzOffsetMinutes, at), isNew, refused, forwardedFor: req.get("X-Forwarded-For"),
    proof: appChecks.get(req) === "valid" ? req.get("X-Firebase-AppCheck")! : null,
  });
  void track(recorded.then(
    async () => note(await input.isCacheMiss, null),
    (err) => note(false, err instanceof HttpError ? err.code : null)
  ));
  return { allowed, recorded, giveBackDay };
}

// ---- Paid work ---------------------------------------------------------------------------------

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;

/**
 * How much of a day's or month's money requests may use that can't show they come from the real app
 * (App Check). A script is always one of those, so it can't switch the app off for everyone else.
 */
const UNPROVEN_SHARE = 0.5;
/**
 * How much of a day's money one network may use. Someone who keeps making new guest accounts stays on
 * the same network, so this holds where the limits per person don't.
 */
const NETWORK_SHARE = 0.5;
const networkDay: Record<Purse, RateWindow> = {
  ai: new RateWindow(NETWORK_SHARE, DAY),
  google: new RateWindow(NETWORK_SHARE, DAY),
};

/** For a server that is kept awake: without this, it would know a network until the next paid request. */
export const forgetOldNetworks = () => Object.values(networkDay).forEach((day) => day.forgetOld());

/** Counts `usd` for the caller's network, or refuses. Returns how to take some of it back. */
function chargeNetwork(req: Request, purse: Purse, usd: number): (usd: number) => void {
  const network = networkOf(req.get("X-Forwarded-For"));
  if (!network) return ignore;
  const key = hashNetwork(network);
  const share = (amount: number) => Math.min(1, amount / ceiling(purse).day);
  if (!networkDay[purse].allow(key, Date.now(), share(usd))) {
    throw new HttpError(429, "network_limit", "Too many requests from this network. Try again tomorrow.");
  }
  return (unused) => networkDay[purse].giveBack(key, share(unused));
}

const shareFor = (req: Request) => (appChecks.get(req) === "valid" ? 1 : UNPROVEN_SHARE);

/** Refuses unless this network and the whole backend may still spend `usd`, and counts it as spent. */
async function setAside(req: Request, purse: Purse, usd: number, google?: GoogleCall): Promise<SetAside> {
  const giveBack = chargeNetwork(req, purse, usd);
  try {
    const { paid, takeBack } = await assertWithinBudget(purse, { usd, google, share: shareFor(req) });
    return new SetAside(purse, usd, (rest) => { giveBack(rest); return takeBack(rest); }, paid);
  } catch (err) {
    giveBack(usd);
    throw err;
  }
}

/**
 * Await before paid AI work: neither this network nor the whole backend has spent too much. `usd` is
 * about what the work costs at most. It counts as spent right away; put what this returns in the
 * work's usage context, and the real costs take its place (usageSaved in usage.ts gives back the rest).
 */
export const maySpend = (req: Request, usd: number): Promise<SetAside> => setAside(req, "ai", usd);

// ---- Calls with a daily cap --------------------------------------------------------------------

/** Per person and kind of call. The app never comes near it. */
const PER_MINUTE = new RateWindow(40, MINUTE);
/** People who used up a daily cap, and when it starts over. Refused here before they cost anything. */
const doneForToday = new Map<string, number>();

function refuseEarly(uid: string, kind: QuietKind): void {
  const key = `${kind}/${uid}`;
  if ((doneForToday.get(key) ?? 0) > Date.now()) {
    throw new HttpError(429, "daily_cap_reached", "Daily limit reached. Try again tomorrow.");
  }
  if (!PER_MINUTE.allow(key)) throw new HttpError(429, "rate_limited", "Too many requests. Slow down a moment.");
}

/** Counts the call while `work` runs. Someone past the cap gets a 429, whatever `work` found. */
async function counting<T>(uid: string, kind: QuietKind, work: () => Promise<T>): Promise<T> {
  const endOfDay = new Date().setUTCHours(24, 0, 0, 0); // of the day this call counts for
  const counted = inSpan("metering", "metering", () => countCall(uid, kind, { exact: false })).catch((err) => {
    if (!(err instanceof HttpError)) {
      logger.error("call not counted", { kind, err: String(err) }); // the answer is still a good one
      return;
    }
    if (doneForToday.size > 10_000) doneForToday.clear();
    doneForToday.set(`${kind}/${uid}`, endOfDay);
    throw err;
  });
  const [result] = await Promise.all([work(), counted]);
  return result;
}

/**
 * Runs `work` for a call with a daily cap (QUIET_DAILY_CAPS in metering.ts). The counting runs next to
 * it, and the reply waits for whichever takes longer. Someone past the cap can cause up to a minute's
 * worth of calls on each instance (PER_MINUTE) before that instance knows.
 */
export async function withinCap<T>(uid: string, kind: QuietKind, work: () => Promise<T>): Promise<T> {
  refuseEarly(uid, kind);
  return counting(uid, kind, work);
}

/** Each of these calls is one or two Google requests. */
export type LookUpKind = QuietKind & Action;

/**
 * The same for work that costs `requests` Google requests, billed as `model` (pricing.ts). They count
 * as spent right away. `work` records the ones Google answered in its usage context; the others are
 * given back. While Google's requests are free, they take nothing from the person's tokens.
 */
export async function lookUp<T>(
  req: Request,
  uid: string,
  kind: LookUpKind,
  { model, requests = 1 }: { model: string; requests?: number },
  work: (usage: UsageContext) => Promise<T>
): Promise<T> {
  refuseEarly(uid, kind);
  // A saved row has the time, so with a name on it Walk mode's would say when someone was out walking.
  const usage = newUsageContext(kind === "walk_nearby" ? SYSTEM_UID : uid);
  usage.setAside = await setAside(req, "google", estimateCostUsd(model, { requests }), { model, requests });
  const tokens = Math.round(tokensFor(kind) * requests * usage.setAside.paid);
  const tab = (usage.tab = new Tab(uid, kind, { tokens }));
  if (tokens) await tab.check().catch((err) => { void usageSaved(usage); throw err; });
  return counting(uid, kind, async () => {
    try {
      const result = await work(usage);
      tab.done(tokens);
      return result;
    } finally {
      void usageSaved(usage);
    }
  });
}

// The door every request from the app goes through: who is calling, and are they within their limits?
//
// Built for speed. On a warm instance the token checks take a few milliseconds, and one Firestore
// transaction covers every limit, so a handler can read its own documents at the same time and
// answer after ONE round trip to Firestore instead of four:
//
//   const doc = readSomething();                    // free and read-only: may start early
//   const uid = await authenticate(req, root);
//   const { allowed, recorded } = admit(uid, {...});
//   await allowed;    // limits checked: a saved (already paid for) result may be sent
//   await recorded;   // charge saved: only now may PAID work start
//
// Anything started before `allowed` must be free, read-only, and not sent until `allowed` resolves.
// Paid work also needs maySpend(), which keeps the whole backend within its spending ceilings.
//
// Lookups that cost a little and have to be quick, such as map pins, use lookUp() instead: it checks
// what's in memory, then counts the call in Firestore WHILE the paid work runs.

import type { Request } from "firebase-functions/v2/https";
import type { Span } from "@opentelemetry/api";
import { checkApp, HttpError, requireUser } from "./auth";
import { assertWithinBudget, type Purse } from "./budget";
import { hashNetwork, networkOf, RateWindow } from "./limits";
import { consume, consumeQuietly, type Admission, type MeterInput, type QuietKind } from "./metering";
import { A, inSpan } from "./tracing";

/**
 * Verifies the ID token and App Check token together. Returns the uid and tags the trace with it.
 * Pass null for a call that says where someone is, so its trace never says who it was.
 */
export async function authenticate(req: Request, root: Span | null): Promise<string> {
  return inSpan("auth.verify", "auth", async (span) => {
    const [uid, app] = await Promise.all([requireUser(req), checkApp(req)]);
    span.setAttribute(A.APP_CHECK, app);
    root?.setAttribute(A.USER_ID, uid);
    return uid;
  });
}

const ignore = () => undefined;

/** Checks and charges every limit in one transaction, traced as one "metering" span. */
export function admit(uid: string, input: MeterInput): Admission {
  const { allowed, recorded: saved } = consume(uid, input);
  const recorded = inSpan("metering", "metering", async (span) => {
    const result = await saved;
    span.setAttribute("wg.subscribed", result.subscribed);
    return result;
  });
  // A caller may await only one of the two; the other must not surface as an unhandled rejection.
  allowed.catch(ignore);
  recorded.catch(ignore);
  return { allowed, recorded };
}

// ---- Paid work ---------------------------------------------------------------------------------

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

/**
 * Most paid calls an hour from one network. Someone who keeps making new guest accounts stays on the
 * same network, so this holds where the limits per person don't. High enough for a crowd on one Wi-Fi.
 */
const NETWORK_LIMIT: Record<Purse, RateWindow> = {
  ai: new RateWindow(60, HOUR),
  google: new RateWindow(600, HOUR),
};

/** Await before any paid work: this network isn't flooding us and we're within the day's budget. */
export async function maySpend(req: Request, purse: Purse): Promise<void> {
  const network = networkOf(req.get("X-Forwarded-For"));
  if (network && !NETWORK_LIMIT[purse].allow(hashNetwork(network))) {
    throw new HttpError(429, "network_limit", "Too many requests from this network. Try again in an hour.");
  }
  await assertWithinBudget(purse);
}

const LOOKUPS_PER_MINUTE = new RateWindow(40, MINUTE);
/** People who used up a daily cap, and when it starts over. Refused here before they cost anything. */
const doneForToday = new Map<string, number>();

/**
 * Runs a paid lookup that has to be quick. The daily cap is counted in Firestore while `work` runs,
 * so nobody waits for it, and someone past the cap costs us at most one extra call per instance.
 * Days are UTC here, so changing the phone's time zone doesn't start a new one.
 */
export async function lookUp<T>(req: Request, uid: string, kind: QuietKind, work: () => Promise<T>): Promise<T> {
  const now = Date.now();
  const key = `${kind}/${uid}`;
  if ((doneForToday.get(key) ?? 0) > now) {
    throw new HttpError(429, "daily_cap_reached", "Daily limit reached. Try again tomorrow.");
  }
  if (!LOOKUPS_PER_MINUTE.allow(uid, now)) {
    throw new HttpError(429, "rate_limited", "Too many requests. Slow down a moment.");
  }
  await maySpend(req, "google");
  const counted = inSpan("metering", "metering", () => consumeQuietly(uid, 0, kind)).catch((err) => {
    if (err instanceof HttpError) {
      if (doneForToday.size > 10_000) doneForToday.clear();
      doneForToday.set(key, new Date(now).setUTCHours(24, 0, 0, 0));
    }
    throw err;
  });
  const [result] = await Promise.all([work(), counted]);
  return result;
}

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

import type { Request } from "firebase-functions/v2/https";
import type { Span } from "@opentelemetry/api";
import { requireAppCheck, requireUser } from "./auth";
import { consume, type Admission, type MeterInput } from "./metering";
import { A, inSpan } from "./tracing";

/**
 * Verifies the ID token and App Check token together. Returns the uid and tags the trace with it.
 * Pass null for a call that says where someone is, so its trace never says who it was.
 */
export async function authenticate(req: Request, root: Span | null): Promise<string> {
  return inSpan("auth.verify", "auth", async () => {
    const [uid] = await Promise.all([requireUser(req), requireAppCheck(req)]);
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

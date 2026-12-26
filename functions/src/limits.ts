// Quick limits kept in this instance's memory, checked before any work that costs money.
//
// They stop a script within a second and never wait for Firestore. They aren't exact: every running
// instance counts for itself, and a restart forgets. The daily caps in metering.ts and the spending
// ceilings in budget.ts count for all instances together.
//
// Privacy: network addresses are hashed here with a key that exists only in this instance's memory,
// forgotten after a day, and never logged or stored. Only the risk score looks at them too, and it
// doesn't store them either (risk/signs.ts).

import { createHmac, randomBytes } from "crypto";
import { isIP, isIPv6 } from "net";

/** Lets each key use up to `max` in every `windowMs`. One hit uses 1, unless it says otherwise. */
export class RateWindow {
  // A Map keeps insertion order, so the oldest windows are always at the front.
  private readonly windows = new Map<string, { start: number; used: number }>();

  constructor(
    private readonly max: number,
    private readonly windowMs: number,
    private readonly maxKeys = 20_000
  ) {}

  /** Counts one hit. False when the key has used up its window; that hit isn't counted. */
  allow(key: string, now = Date.now(), amount = 1): boolean {
    this.forgetOld(now);
    const window = this.windows.get(key);
    if (window) {
      if (window.used >= this.max) return false;
      window.used += amount;
      return true;
    }
    if (this.windows.size >= this.maxKeys) this.windows.delete(this.windows.keys().next().value as string);
    this.windows.set(key, { start: now, used: amount });
    return true;
  }

  /** Forgets every key whose window is over. allow() does that too, but only when the next hit comes. */
  forgetOld(now = Date.now()): void {
    for (const [old, { start }] of this.windows) {
      if (now - start < this.windowMs) break;
      this.windows.delete(old);
    }
  }

  /** Takes back a hit, or part of one, because it wasn't used after all. */
  giveBack(key: string, amount: number): void {
    const window = this.windows.get(key);
    if (window) window.used = Math.max(0, window.used - amount);
  }
}

// Addresses that say nothing about the caller: private, loopback, link-local and unspecified.
const NOT_PUBLIC =
  /^(0\.|10\.|127\.|169\.254\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.|::1?$|f[cd]|fe[89ab])/i;

/**
 * The first 48 bits of an IPv6 address. A phone has all the addresses behind its first 64 bits, a home
 * behind its first 56, and a company behind its first 48, so nobody gets around a limit by switching.
 */
function ipv6Prefix(ip: string): string {
  const [head, tail] = ip.toLowerCase().split("::");
  const groups = head ? head.split(":") : [];
  if (tail !== undefined) {
    const end = tail ? tail.split(":") : [];
    while (groups.length + end.length < 8) groups.push("0");
    groups.push(...end);
  }
  return groups.slice(0, 3).map((g) => g.replace(/^0+(?=.)/, "")).join(":");
}

/**
 * The address a request came from, or null if it can't be told. Google's front end adds the
 * caller's address as the LAST entry of X-Forwarded-For. Anything before it was sent by the caller
 * and could be made up, so only the last one counts.
 */
export function addressOf(forwardedFor: string | undefined): string | null {
  let ip = forwardedFor?.split(",").pop()?.trim() ?? "";
  const mapped = ip.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/i); // IPv4 written as IPv6
  if (mapped) ip = mapped[1];
  return isIP(ip) && !NOT_PUBLIC.test(ip) ? ip : null;
}

/** The network a request came from, or null if it can't be told. */
export function networkOf(forwardedFor: string | undefined): string | null {
  const ip = addressOf(forwardedFor);
  return ip && isIPv6(ip) ? ipv6Prefix(ip) : ip;
}

const memoryOnlyKey = randomBytes(32);

/** A stand-in for a network address that means nothing outside this instance. */
export function hashNetwork(network: string): string {
  return createHmac("sha256", memoryOnlyKey).update(network).digest("base64url").slice(0, 22);
}

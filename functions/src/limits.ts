// Quick limits kept in this instance's memory, checked before any work that costs money.
//
// They stop a script within a second and never wait for Firestore. They aren't exact: every running
// instance counts for itself, and a restart forgets. The exact limits are the daily caps in
// metering.ts and the spending ceilings in budget.ts.
//
// Privacy: this is the only code that looks at network addresses. They are hashed with a key that
// exists only in this instance's memory, kept for an hour at most, and never logged or stored.

import { createHmac, randomBytes } from "crypto";
import { isIPv4, isIPv6 } from "net";

/** Allows `max` hits per key in every `windowMs`. */
export class RateWindow {
  // A Map keeps insertion order, and a key is re-inserted when its window restarts, so the oldest
  // windows are always at the front.
  private readonly windows = new Map<string, { start: number; hits: number }>();

  constructor(
    private readonly max: number,
    private readonly windowMs: number,
    private readonly maxKeys = 20_000
  ) {}

  /** Counts one hit. False when the key has used up its window; that hit isn't counted. */
  allow(key: string, now = Date.now()): boolean {
    const window = this.windows.get(key);
    if (window && now - window.start < this.windowMs) {
      if (window.hits >= this.max) return false;
      window.hits += 1;
      return true;
    }
    this.windows.delete(key);
    if (this.windows.size >= this.maxKeys) this.windows.delete(this.windows.keys().next().value as string);
    this.windows.set(key, { start: now, hits: 1 });
    return true;
  }
}

// Addresses that say nothing about the caller: private, loopback, link-local and unspecified.
const NOT_PUBLIC =
  /^(0\.|10\.|127\.|169\.254\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.|::1?$|f[cd]|fe[89ab])/i;

/** The first 64 bits of an IPv6 address: one home or phone has all the addresses behind them. */
function ipv6Prefix(ip: string): string {
  const [head, tail] = ip.toLowerCase().split("::");
  const groups = head ? head.split(":") : [];
  if (tail !== undefined) {
    const end = tail ? tail.split(":") : [];
    while (groups.length + end.length < 8) groups.push("0");
    groups.push(...end);
  }
  return groups.slice(0, 4).map((g) => g.replace(/^0+(?=.)/, "")).join(":");
}

/**
 * The network a request came from, or null if it can't be told. Google's front end adds the
 * caller's address as the LAST entry of X-Forwarded-For. Anything before it was sent by the caller
 * and could be made up, so only the last one counts.
 */
export function networkOf(forwardedFor: string | undefined): string | null {
  let ip = forwardedFor?.split(",").pop()?.trim() ?? "";
  const mapped = ip.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/i); // IPv4 written as IPv6
  if (mapped) ip = mapped[1];
  if (NOT_PUBLIC.test(ip)) return null;
  if (isIPv4(ip)) return ip;
  return isIPv6(ip) ? ipv6Prefix(ip) : null;
}

const memoryOnlyKey = randomBytes(32);

/** A stand-in for a network address that means nothing outside this instance. */
export function hashNetwork(network: string): string {
  return createHmac("sha256", memoryOnlyKey).update(network).digest("base64url").slice(0, 22);
}

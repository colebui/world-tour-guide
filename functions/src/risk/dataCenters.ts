// Does a request come from a data center? A phone's doesn't, unless it goes through a VPN. A bot's often does.
//
// Four big hosting companies publish which addresses are theirs. Microsoft's list has a new address every week,
// and most of the small companies have none, so "no" only means that it's none of these four.
//
// The lists are read while nobody is waiting, when the timer calls /awake (keepAwake.ts), and again every week.
// Until a server has them, no address counts as a data center's.

import { BlockList, isIPv6 } from "net";
import * as logger from "firebase-functions/logger";

const WEEK_MS = 7 * 86_400_000;
/** A range such as 3.5.140.0/22 or 2600:1f18::/33. The lists have different formats, but these look the same in all of them. */
const RANGE = /(?:(?:\d{1,3}\.){3}\d{1,3}|[0-9a-f]{1,4}:[0-9a-f:]+)\/\d{1,3}/gi;

const lists = [
  "https://ip-ranges.amazonaws.com/ip-ranges.json",
  "https://www.gstatic.com/ipranges/cloud.json", // Google Cloud
  "https://docs.oracle.com/en-us/iaas/tools/public_ip_ranges.json",
  "https://www.digitalocean.com/geo/google.csv",
].map((url) => ({ url, ranges: new BlockList(), readAt: 0 }));

const family = (address: string) => (isIPv6(address) ? "ipv6" : "ipv4");

/** Reads the lists that are missing or a week old. Never rejects. */
export async function readDataCenters(): Promise<void> {
  await Promise.all(lists.filter(({ readAt }) => Date.now() - readAt >= WEEK_MS).map(async (list) => {
    try {
      const res = await fetch(list.url, { signal: AbortSignal.timeout(10_000) });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const found = new Set((await res.text()).match(RANGE));
      if (!found.size) throw new Error("no addresses in it");
      const ranges = new BlockList();
      for (const range of found) {
        const [start, bits] = range.split("/");
        ranges.addSubnet(start, Number(bits), family(start));
      }
      Object.assign(list, { ranges, readAt: Date.now() });
    } catch (err) {
      logger.warn("a list of data centers wasn't read", { url: list.url, err: String(err) }); // the old one stays
    }
  }));
}

export const isDataCenter = (address: string) => lists.some(({ ranges }) => ranges.check(address, family(address)));

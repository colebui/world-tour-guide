// Tests for telling data centers from other addresses (dataCenters.ts).
// Run: npm test

import { mock, test } from "node:test";
import assert from "node:assert/strict";
import { isDataCenter, readDataCenters } from "./dataCenters";

/** The beginning of each list, as it was on December 26, 2026. */
const LISTS: Record<string, string> = {
  "ip-ranges.amazonaws.com": `{ "syncToken": "1766714590", "createDate": "2026-12-26-02-03-10",
    "prefixes": [ { "ip_prefix": "3.4.12.4/32", "region": "eu-west-1" }, { "ip_prefix": "3.5.140.0/22", "region": "ap-northeast-2" }, { "ip_prefix": "3.5.140.0/22", "region": "ap-northeast-2" } ],
    "ipv6_prefixes": [ { "ipv6_prefix": "2600:1f18::/33", "region": "us-east-1" } ] }`,
  "www.gstatic.com": `{ "syncToken": "1798250732075", "creationTime": "2026-12-25T18:05:32.075591", "prefixes": [{
    "ipv4Prefix": "34.35.0.0/16", "service": "Google Cloud", "scope": "africa-south1" }, { "ipv6Prefix": "2600:1900:8000::/44", "service": "Google Cloud" }] }`,
  "docs.oracle.com": `{ "last_updated_timestamp": "2026-12-23T04:40:59.362516", "regions": [ { "region": "mx-monterrey-1", "cidrs": [ { "cidr": "40.233.0.0/19", "tags": [ "OCI" ] } ] } ] }`,
  "www.digitalocean.com": "5.101.96.0/21,NL,NL-NH,Amsterdam,1098 XH\n2400:6180:0:d0::/64,SG,SG-05,Singapore,627753\n",
};
const HOSTED = ["3.5.143.255", "2600:1f18:1::5", "34.35.7.7", "2600:1900:8001::1", "40.233.31.1", "5.101.103.9", "2400:6180:0:d0::7"];
const AT_HOME = ["73.158.64.10", "3.5.144.0", "2601:640::1", "2600:1f19::1"];

const asked: string[] = [];
const isDown = new Set<string>();
globalThis.fetch = (async (url: string) => {
  const { hostname } = new URL(url);
  asked.push(hostname);
  return isDown.has(hostname) ? new Response("busy", { status: 503 }) : new Response(LISTS[hostname]);
}) as typeof fetch;

test("a data center is told by its address, in every list's own format, once the lists are there", async () => {
  mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-12-26T10:00:00Z") });
  assert.deepEqual(HOSTED.filter(isDataCenter), []);
  isDown.add("www.digitalocean.com");
  await readDataCenters();
  assert.deepEqual([HOSTED, AT_HOME].map((some) => some.filter(isDataCenter).length), [5, 0]); // one is missing, and the others are there

  isDown.clear();
  asked.length = 0;
  await readDataCenters();
  assert.deepEqual(asked, ["www.digitalocean.com"]);
  assert.deepEqual([HOSTED.filter(isDataCenter), AT_HOME.filter(isDataCenter)], [HOSTED, []]);
});

test("the lists are read again after a week, and the old ones stay when that fails", async () => {
  asked.length = 0;
  mock.timers.tick(7 * 86_400_000 - 1);
  await readDataCenters();
  assert.equal(asked.length, 0);
  mock.timers.tick(1);
  Object.keys(LISTS).forEach((host) => { LISTS[host] = "<html>moved</html>"; });
  await readDataCenters();
  assert.equal(asked.length, 4);
  assert.deepEqual(HOSTED.filter(isDataCenter), HOSTED);
  mock.timers.reset();
});

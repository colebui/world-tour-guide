// Tests for the mark on an iPhone that has had its free days (phoneMark.ts), with a stand-in for Apple that checks
// our signature like the real one. What the mark does to an account is in backend.emulator.test.ts.
// Run: npm test

import { afterEach, test } from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync, verify } from "crypto";
import type { AppStoreAccount } from "./appStore";

const { publicKey, privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
Object.assign(process.env, {
  DEVICECHECK_KEY_ID: "ABC123DEFG", DEVICECHECK_KEY: privateKey.export({ type: "pkcs8", format: "pem" }), // like the file from Apple
});
import { markPhone, whoHadFreeDays } from "./phoneMark";

const realFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = realFetch; });

/** Apple gives this answer to everything. Returns what it was asked. */
function apple(answer: () => Response): { path: string; body: any }[] {
  const asked: { path: string; body: any }[] = [];
  globalThis.fetch = (async (url: string, init: RequestInit) => {
    const { host, pathname } = new URL(url);
    assert.equal(host, "api.devicecheck.apple.com");
    const [header, claims, signature] = new Headers(init.headers).get("Authorization")!.replace("Bearer ", "").split(".");
    const read = (part: string) => JSON.parse(Buffer.from(part, "base64url").toString());
    const { iat, ...who } = read(claims);
    assert.deepEqual([read(header), who], [{ alg: "ES256", kid: "ABC123DEFG" }, { iss: "S6MHP2LH57" }]);
    assert.ok(Math.abs(iat - Date.now() / 1_000) < 5);
    const key = { key: publicKey, dsaEncoding: "ieee-p1363" } as const;
    assert.ok(verify("sha256", Buffer.from(`${header}.${claims}`), key, Buffer.from(signature, "base64url")));
    const { transaction_id, timestamp, ...body } = JSON.parse(String(init.body));
    assert.ok(transaction_id.length === 36 && Math.abs(timestamp - Date.now()) < 5_000);
    asked.push({ path: pathname, body });
    return answer();
  }) as typeof fetch;
  return asked;
}
const marked = (last_update_time: string, bit0 = true) => () => Response.json({ bit0, bit1: false, last_update_time });
const since = (day: string, environment: AppStoreAccount["environment"] = "Production"): AppStoreAccount =>
  ({ id: "704312345678901234", environment, firstDownload: Date.parse(day) });

test("an iPhone gets the mark, and Apple is asked for it with the same token", async () => {
  const asked = apple(() => new Response(""));
  await markPhone(since("2026-12-01"), "token");
  assert.equal(await whoHadFreeDays(since("2026-12-01"), "token"), "nobody");
  assert.deepEqual(asked, [
    { path: "/v1/update_two_bits", body: { device_token: "token", bit0: true } },
    { path: "/v1/query_two_bits", body: { device_token: "token" } },
  ]);
});

test("the day of the first download tells a person who is back from the new owner of a used iPhone", async () => {
  apple(marked("2026-12"));
  for (const day of ["2026-03-01", "2026-12-01", "2026-12-31T23:59:59Z"]) assert.equal(await whoHadFreeDays(since(day), "token"), "them", day);
  for (const day of ["2027-01-01", "2028-05-05"]) assert.equal(await whoHadFreeDays(since(day), "token"), "someone else", day);
  assert.equal(await whoHadFreeDays(since("unknown"), "token"), "someone else");

  apple(marked("2026-12", false)); // only the other mark
  assert.equal(await whoHadFreeDays(since("2026-03-01"), "token"), "nobody");
  apple(() => new Response("Bit State Not Found"));
  assert.equal(await whoHadFreeDays(since("2026-03-01"), "token"), "nobody");
});

test("when Apple doesn't answer, or answers something else, nobody loses anything", async () => {
  const answers = [
    () => new Response("Unable to verify authorization token", { status: 401 }), () => new Response("{", { status: 200 }),
    () => { throw new TypeError("fetch failed"); },
  ];
  for (const answer of answers) {
    apple(answer);
    assert.equal(await whoHadFreeDays(since("2026-03-01"), "token"), "nobody");
    await markPhone(since("2026-03-01"), "token");
  }
});

test("testers can start over, and an app that sends no token changes nothing", async () => {
  const asked = apple(marked("2026-12"));
  await markPhone(since("2013-08-01", "Sandbox"), "token");
  for (const token of [undefined, "", 5]) assert.equal(await whoHadFreeDays(since("2026-03-01"), token), "nobody");
  assert.deepEqual(asked, []);
  assert.equal(await whoHadFreeDays(since("2013-08-01", "Sandbox"), "token"), "nobody");
  assert.equal(asked.length, 1); // to see that the key works
});

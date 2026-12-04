// Tests for the Wikimedia client and photo fetching when Commons throttles us.
// Run: npm test

import { test, afterEach } from "node:test";
import assert from "node:assert/strict";
import { configureTracing } from "./tracing";
import { WIKIMEDIA_USER_AGENT, WikimediaError, wikimediaJson } from "./wikimedia";
import { fetchPhotos } from "./photos";

configureTracing({ register: false, sink: async () => undefined });

const realFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = realFetch; });

type Reply = { status: number; body: string; type?: string; headers?: Record<string, string> };
/** Replaces fetch with a queue of canned replies and records the headers of each call. */
function mockFetch(replies: Reply[]) {
  const calls: { url: string; ua: string | null }[] = [];
  globalThis.fetch = (async (url: string, init?: RequestInit) => {
    calls.push({ url: String(url), ua: new Headers(init?.headers).get("user-agent") });
    const r = replies.shift() ?? { status: 500, body: "no more replies" };
    return new Response(r.body, {
      status: r.status,
      headers: { "content-type": r.type ?? "application/json", ...(r.headers ?? {}) },
    });
  }) as typeof fetch;
  return calls;
}

const BLOCK_PAGE = "You are making too many requests. Please slow down or contact noc@wikimedia.org";
const commonsHit = (file: string) =>
  JSON.stringify({
    query: {
      pages: {
        "1": {
          imageinfo: [{
            url: `https://upload.wikimedia.org/${file}.jpg`,
            thumburl: `https://upload.wikimedia.org/thumb/${file}.jpg`,
            extmetadata: { Artist: { value: "<a>Jane</a>" }, LicenseShortName: { value: "CC BY-SA 4.0" } },
          }],
        },
      },
    },
  });

test("sends the World Guide User-Agent on every Wikimedia request", async () => {
  const calls = mockFetch([{ status: 200, body: "{}" }]);
  await wikimediaJson("https://commons.wikimedia.org/w/api.php?x=1", "photos");
  assert.equal(calls[0]!.ua, WIKIMEDIA_USER_AGENT);
});

test("retries once after a 429, then succeeds", async () => {
  const calls = mockFetch([
    { status: 429, body: BLOCK_PAGE, type: "text/plain", headers: { "retry-after": "0" } },
    { status: 200, body: '{"ok":true}' },
  ]);
  assert.deepEqual(await wikimediaJson("https://commons.wikimedia.org/w/api.php", "photos"), { ok: true });
  assert.equal(calls.length, 2);
});

test("a plain-text block page is a WikimediaError with its status, not a JSON parse error", async () => {
  mockFetch([{ status: 403, body: BLOCK_PAGE, type: "text/plain" }]);
  await assert.rejects(wikimediaJson("https://commons.wikimedia.org/w/api.php", "photos"), (e: unknown) => {
    assert.ok(e instanceof WikimediaError);
    assert.equal(e.status, 403);
    assert.match(e.message, /too many requests/);
    return true;
  });
});

test("a 404 (no such Wikipedia page) is a quiet null", async () => {
  mockFetch([{ status: 404, body: "{}" }]);
  assert.equal(await wikimediaJson("https://en.wikipedia.org/api/rest_v1/page/summary/X", "wikipedia"), null);
});

test("fetchPhotos collects photos and dedupes across queries", async () => {
  mockFetch([{ status: 200, body: commonsHit("a") }, { status: 200, body: commonsHit("a") }]);
  const r = await fetchPhotos(["Big Ben", "Elizabeth Tower"], 4);
  assert.equal(r.failed, false);
  assert.equal(r.photos.length, 1);
  assert.equal(r.photos[0]!.attribution, "Jane");
});

test("fetchPhotos reports failed (not 'no photos') when Commons blocks us, and stops early", async () => {
  const calls = mockFetch([
    { status: 403, body: BLOCK_PAGE, type: "text/plain" },
    { status: 200, body: commonsHit("b") },
  ]);
  const r = await fetchPhotos(["Big Ben", "Palace of Westminster"], 4);
  assert.deepEqual(r, { photos: [], failed: true });
  assert.equal(calls.length, 1);
});

test("an empty Commons answer is a real 'no photos', not a failure", async () => {
  mockFetch([{ status: 200, body: "{}" }]);
  assert.deepEqual(await fetchPhotos(["Unnamed cafe"], 4), { photos: [], failed: false });
});

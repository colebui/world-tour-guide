// Tests for the Wikimedia client: how it introduces itself and what it does when it is turned down.
// Run: npm test

import { test, afterEach } from "node:test";
import assert from "node:assert/strict";
import { configureTracing } from "./tracing";
import { inTurn, WIKIMEDIA_USER_AGENT, WikimediaError, wikimediaJson } from "./wikimedia";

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

test("an error inside a normal answer is an error, not an empty result", async () => {
  mockFetch([{ status: 200, body: '{"error":{"code":"badvalue"}}' }]);
  await assert.rejects(wikimediaJson("https://commons.wikimedia.org/w/api.php", "photos"), /badvalue/);
});

test("asks once more when the search is too busy, and says so when it still is", async () => {
  // What Wikipedia answered to 1 of 17 searches on 2026-12-26.
  const busy = { status: 200, body: '{"error":{"code":"cirrussearch-too-busy-error","info":"Search is currently too busy."}}', headers: { "mediawiki-api-error": "cirrussearch-too-busy-error" } };
  const ask = () => wikimediaJson("https://en.wikipedia.org/w/api.php", "wikipedia");
  const calls = mockFetch([busy, { status: 200, body: '{"ok":true}' }]);
  assert.deepEqual([await ask(), calls.length], [{ ok: true }, 2]);
  mockFetch([busy, busy]);
  await assert.rejects(ask(), { name: "WikimediaError", status: 503, message: "Wikimedia error: cirrussearch-too-busy-error" });
});

test("only three questions are asked at once, and the others wait, but not for long", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const begun: string[] = [], end: Record<string, () => void> = {};
  const ask = (name: string) => inTurn(() => new Promise<string>((resolve) => { begun.push(name); end[name] = () => resolve(name); }));
  const [a, b, c, d, e] = ["a", "b", "c", "d", "e"].map(ask);
  assert.deepEqual(begun, ["a", "b", "c"]);
  end.b();
  assert.equal(await b, "b");
  assert.deepEqual(begun, ["a", "b", "c", "d"]);
  const tooLate = assert.rejects(e, (err: unknown) => err instanceof WikimediaError && err.status === 503);
  t.mock.timers.tick(4_000);
  await tooLate;
  for (const name of ["a", "c", "d"]) end[name]();
  await Promise.all([a, c, d]);
  assert.equal(begun.length, 4);

  // A question that fails makes room, too.
  for (let i = 0; i < 3; i++) await assert.rejects(inTurn(async () => { throw new Error("no answer"); }), /no answer/);
  const more = ["f", "g", "h"].map(ask);
  assert.deepEqual(begun.slice(4), ["f", "g", "h"]);
  for (const name of ["f", "g", "h"]) end[name]();
  await Promise.all(more);
});

test("a question that isn't urgent lets the others go first, and leaves them one of the three turns", async () => {
  const begun: string[] = [], end: Record<string, () => void> = {};
  const ask = (name: string, isUrgent: boolean) =>
    inTurn(() => new Promise<void>((resolve) => { begun.push(name); end[name] = resolve; }), isUrgent);
  const [a, b, c] = ["a", "b", "c"].map((name) => ask(name, false));
  assert.deepEqual(begun, ["a", "b"]);
  const [d, e] = ["d", "e"].map((name) => ask(name, true));
  assert.deepEqual(begun, ["a", "b", "d"]);
  end.a();
  await a;
  assert.deepEqual(begun, ["a", "b", "d", "e"], "and not c, which came before it");
  end.b();
  await b;
  assert.equal(begun.length, 4, "two others are still at it");
  end.d();
  await d;
  assert.deepEqual(begun, ["a", "b", "d", "e", "c"]);
  end.c();
  end.e();
  await Promise.all([c, e]);
});

// Unit tests for cost estimation, usage-event shape and admin API cursors.
// Run: npm test   (builds, then runs node's built-in test runner on lib/*.test.js)

import { test } from "node:test";
import assert from "node:assert/strict";
import { Timestamp } from "firebase-admin/firestore";
import { estimateCostUsd, PRICE_VERSION } from "./pricing";
import { buildUsageEvent, newUsageContext } from "./usage";
import { decodeEventCursor, encodeEventCursor, parseLimit, serialize } from "./admin";

test("Sonnet 5.6 cost splits cached and uncached input", () => {
  // 1,000 input (200 cached) + 500 output
  // = 800*2/1e6 + 200*0.1/1e6 + 500*10/1e6 = 0.0016 + 0.00002 + 0.005
  assert.equal(estimateCostUsd("claude-sonnet-5-6", { inputTokens: 1000, cachedInputTokens: 200, outputTokens: 500 }), 0.00662);
});

test("Haiku 5.5 costs five times as much for a request that reads more than 100,000 tokens", () => {
  const cost = (inputTokens: number) => estimateCostUsd("claude-haiku-5-5", { inputTokens, cachedInputTokens: 60_000, outputTokens: 2_000 });
  assert.deepEqual([cost(100_000), cost(100_001)], [0.0056, 0.028001]);
});

test("tts and places are priced per character and per request", () => {
  assert.equal(estimateCostUsd("tts-1-hd", { characters: 4000 }), 0.12);
  assert.equal(estimateCostUsd("eleven_multilingual_v2", { characters: 4000 }), 0.32);
  assert.equal(estimateCostUsd("places-details-enterprise", { requests: 1 }), 0.02);
  assert.equal(estimateCostUsd("places-nearby-pro", { requests: 1 }), 0.032);
  assert.equal(estimateCostUsd("places-nearby-enterprise", { requests: 2 }), 0.07);
  assert.equal(estimateCostUsd("places-text-search-pro", { requests: 1 }), 0.032);
  assert.equal(estimateCostUsd("routes-essentials", { requests: 1 }), 0.005);
});

test("unknown model costs 0", () => {
  assert.equal(estimateCostUsd("mystery-model", { inputTokens: 1e6 }), 0);
});

test("buildUsageEvent fills every field the console expects", () => {
  const ctx = { ...newUsageContext("uid123", "place_abc"), tier: "premium" as const };
  const now = Timestamp.fromMillis(1_764_000_000_000);
  const e = buildUsageEvent(ctx, { provider: "google", model: "places-details-enterprise", operation: "place_details" }, now);
  assert.deepEqual(Object.keys(e).sort(), [
    "cachedInputTokens", "characters", "costUsd", "id", "inputTokens", "model", "occurredAt", "operation",
    "outputTokens", "placeId", "priceVersion", "provider", "requestId", "requests", "tier", "uid",
  ]);
  assert.equal(e.uid, "uid123");
  assert.equal(e.placeId, "place_abc");
  assert.equal(e.requests, 1); // defaults to one request
  assert.equal(e.costUsd, 0.02);
  assert.equal(e.priceVersion, PRICE_VERSION);
  assert.equal(e.requestId, ctx.requestId);
  assert.match(e.id, /^[0-9a-f-]{36}$/);
});

test("event cursor round-trips at nanosecond precision", () => {
  const ts = new Timestamp(1_764_000_000, 123_456_789);
  const { ts: back, id } = decodeEventCursor(encodeEventCursor(ts, "abc"));
  assert.ok(back.isEqual(ts));
  assert.equal(id, "abc");
});

test("bad cursor is a 400", () => {
  assert.throws(() => decodeEventCursor("not-a-cursor"), (e: any) => e.status === 400);
});

test("limit is clamped", () => {
  assert.equal(parseLimit(undefined), 200);
  assert.equal(parseLimit("5000"), 500);
  assert.equal(parseLimit("-1"), 200);
  assert.equal(parseLimit("50"), 50);
});

test("serialize turns Timestamps into ISO strings", () => {
  const out = serialize({ occurredAt: Timestamp.fromMillis(0), costUsd: 1 });
  assert.equal(out.occurredAt, "1970-01-01T00:00:00.000Z");
  assert.equal(out.costUsd, 1);
});

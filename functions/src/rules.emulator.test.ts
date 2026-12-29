// Tests for ../firestore.rules, against the Firestore emulator. Skipped when it isn't running.
// Run:  npm run test:emulator

import { test } from "node:test";
import assert from "node:assert/strict";

const host = process.env.FIRESTORE_EMULATOR_HOST;
const options = { skip: host ? false : "needs the Firestore emulator" };
const project = "demo-world-guide-rules"; // its own data: backend.emulator.test.ts keeps clearing the other one
const root = `http://${host}/v1/projects/${project}/databases/(default)/documents`;

const LIST_ID = "FA0817E5-0000-4000-8000-000000000001";

/** A sign-in token the emulator accepts. It checks the contents, not the signature. */
function tokenFor(uid: string): string {
  const part = (o: object) => Buffer.from(JSON.stringify(o)).toString("base64url");
  const now = Math.floor(Date.now() / 1000);
  return `${part({ alg: "none", typ: "JWT" })}.${part({
    iss: `https://securetoken.google.com/${project}`, aud: project, sub: uid, user_id: uid,
    iat: now, exp: now + 3600, auth_time: now, firebase: { identities: {}, sign_in_provider: "anonymous" },
  })}.`;
}

/** Turns a plain value into Firestore's REST format. */
function encode(value: unknown): object {
  if (value instanceof Date) return { timestampValue: value.toISOString() };
  if (Array.isArray(value)) return { arrayValue: { values: value.map(encode) } };
  if (typeof value === "string") return { stringValue: value };
  if (typeof value === "boolean") return { booleanValue: value };
  if (typeof value === "number") return Number.isInteger(value) ? { integerValue: String(value) } : { doubleValue: value };
  return { mapValue: { fields: fieldsOf(value as object) } };
}
const fieldsOf = (o: object) => Object.fromEntries(Object.entries(o).map(([k, v]) => [k, encode(v)]));

/** One request as `uid`, or signed out. True when the rules let it through. */
async function allowed(uid: string | null, method: "GET" | "PATCH" | "DELETE", path: string, data?: object): Promise<boolean> {
  const res = await fetch(`${root}/${path}`, {
    method,
    headers: { "Content-Type": "application/json", ...(uid ? { Authorization: `Bearer ${tokenFor(uid)}` } : {}) },
    body: data ? JSON.stringify({ fields: fieldsOf(data) }) : undefined,
  });
  await res.arrayBuffer();
  assert.ok([200, 403, 404].includes(res.status), `unexpected ${res.status} for ${method} ${path}`);
  return res.status !== 403;
}

const place = { id: "ChIJLU7jZClu5kcR4PcOOO6p3I0", name: "Belém Tower", lat: 38.69, lng: -9.21, types: ["monument"], isDone: false };
const list = (changes: object = {}) =>
  ({ id: LIST_ID, name: "Favorites", lastModified: new Date(), items: [place], order: 0, ...changes });
const save = (uid: string | null, data: object, id = LIST_ID) => allowed(uid, "PATCH", `users/ana/lists/${id}`, data);

test("people read, change and delete their own lists", options, async () => {
  assert.equal(await save("ana", list()), true);
  assert.equal(await save("ana", list({ name: "Lisbon 🇵🇹", items: [] })), true);
  assert.equal(await allowed("ana", "GET", `users/ana/lists/${LIST_ID}`), true);
  assert.equal(await allowed("ana", "GET", "users/ana/lists"), true);
  assert.equal(await allowed("ana", "DELETE", `users/ana/lists/${LIST_ID}`), true);
});

test("nobody else can touch them", options, async () => {
  for (const who of ["bob", null]) {
    assert.equal(await save(who, list()), false);
    assert.equal(await allowed(who, "GET", `users/ana/lists/${LIST_ID}`), false);
    assert.equal(await allowed(who, "DELETE", `users/ana/lists/${LIST_ID}`), false);
  }
});

test("a list has to look like a list", options, async () => {
  assert.equal(await save("ana", list({ items: Array(600).fill(place) })), true);
  assert.equal(await save("ana", list({ items: Array(601).fill(place) })), false);
  assert.equal(await save("ana", list({ name: "" })), false);
  assert.equal(await save("ana", list({ name: "x".repeat(501) })), false);
  assert.equal(await save("ana", list({ name: 5 })), false);
  assert.equal(await save("ana", list({ items: "none" })), false);
  assert.equal(await save("ana", list({ order: "first" })), false);
  assert.equal(await save("ana", list({ photo: "data:image/png;base64,AAAA" })), false);
  assert.equal(await save("ana", { name: "No places" }), false);
  assert.equal(await save("ana", list({ id: "something-else" })), false);
  assert.equal(await save("ana", list({ id: "backup" }), "backup"), false);
});

test("lists saved by the app before December 2026 still work", options, async () => {
  const old = { id: LIST_ID, name: "Lisbon", lastModified: new Date(), items: [place] }; // no order yet
  assert.equal(await save("ana", old), true);
  assert.equal(await save("ana", { ...old, order: 3 }), true);
});

test("free days and subscriptions can be read by their owner and changed by nobody", options, async () => {
  assert.equal(await allowed("ana", "GET", "users/ana"), true);
  assert.equal(await allowed("bob", "GET", "users/ana"), false);
  assert.equal(await allowed("ana", "PATCH", "users/ana", { usedDays: [] }), false);
  assert.equal(await allowed("ana", "PATCH", "users/ana", { subscription: { active: true } }), false);
  assert.equal(await allowed("ana", "DELETE", "users/ana"), false);
  assert.equal(await allowed("ana", "GET", "users/ana/limits/calls"), false);
  assert.equal(await allowed("ana", "PATCH", "users/ana/limits/calls", {}), false);
});

test("everything the backend keeps is closed", options, async () => {
  const collections = [
    "places", "usage_events", "audit_log", "traces", "alert_stats", "spend", "token_months", "token_purses", "risk",
    "hot_places", "local_events", "now_cells", "now_areas", "look_requests", "venue_checks", "hidden_events", "job_runs", "now_budget",
    "a_new_one",
  ];
  for (const path of collections.map((name) => `${name}/x`)) {
    assert.equal(await allowed("ana", "GET", path), false, `read ${path}`);
    assert.equal(await allowed("ana", "PATCH", path, { a: 1 }), false, `write ${path}`);
  }
});

// Tests of the whole backend against the Firestore and Auth emulators: real requests to the `api`
// function, real documents. Google is a stub and no AI is called. Skipped when the emulators aren't
// running. Run:  npm run test:emulator

import { after, afterEach, before, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import express from "express";
import { deleteApp, initializeApp, type App } from "firebase-admin/app";
import { getAuth } from "firebase-admin/auth";
import { getFirestore, Timestamp, type Firestore } from "firebase-admin/firestore";

const authHost = process.env.FIREBASE_AUTH_EMULATOR_HOST;
const ready = Boolean(process.env.FIRESTORE_EMULATOR_HOST && authHost);
const options = { skip: ready ? false : "needs the Firestore and Auth emulators" };
const project = process.env.GCLOUD_PROJECT ?? "demo-world-guide";
process.env.GOOGLE_API_KEY = "test-key";

let app: App;
let db: Firestore;
let server: Server;
let base: string;
let budget: typeof import("./budget");
let applyEvent: typeof import("./revenuecat").applyEvent;

const realFetch = globalThis.fetch;
let googleCalls = 0;

before(async () => {
  if (!ready) return;
  app = initializeApp({ projectId: project });
  db = getFirestore();
  const { api } = await import("./api");
  budget = await import("./budget");
  ({ applyEvent } = await import("./revenuecat"));
  server = express().use(express.json()).use(api as unknown as express.RequestHandler).listen(0);
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  globalThis.fetch = (async (url: string, init?: RequestInit) => {
    if (!String(url).includes("googleapis.com/")) return realFetch(url, init);
    googleCalls += 1;
    return Response.json({ places: [{ id: "ChIJ-tower", displayName: { text: "Belém Tower" }, location: { latitude: 38.69, longitude: -9.21 } }] });
  }) as typeof fetch;
});

after(async () => {
  if (!ready) return;
  globalThis.fetch = realFetch;
  server.close();
  await deleteApp(app);
});

beforeEach(async () => {
  if (!ready) return;
  googleCalls = 0;
  budget.forgetTotals();
  await realFetch(`http://${process.env.FIRESTORE_EMULATOR_HOST}/emulator/v1/projects/${project}/databases/(default)/documents`, { method: "DELETE" });
});

afterEach(() => {
  for (const name of ["AI_DAILY_USD", "GOOGLE_DAILY_USD", "APP_CHECK"]) delete process.env[name];
});

/** A new guest account, like the app makes on first launch. */
async function newGuest(): Promise<{ uid: string; token: string }> {
  const res = await realFetch(`http://${authHost}/identitytoolkit.googleapis.com/v1/accounts:signUp?key=x`, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ returnSecureToken: true }),
  });
  const { localId, idToken } = (await res.json()) as { localId: string; idToken: string };
  return { uid: localId, token: idToken };
}

async function call(path: string, body: object, token?: string) {
  const res = await realFetch(base + path, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  return { status: res.status, text, json: text.startsWith("{") ? JSON.parse(text) : null };
}

const user = (uid: string) => db.collection("users").doc(uid);
const all = async (collection: string) => (await db.collection(collection).get()).docs.map((d) => d.data());
const lisbon = { lat: 38.71, lng: -9.14, radius: 900 };
const guide = { place_id: "ChIJLU7jZClu5kcR4PcOOO6p3I0", name: "Eiffel Tower" };

test("map pins need sign-in, are counted and billed, and don't record who asked", options, async () => {
  assert.equal((await call("/mapPins", lisbon)).status, 401);
  assert.equal(googleCalls, 0);

  const { uid, token } = await newGuest();
  const { status, json } = await call("/mapPins", lisbon, token);
  assert.equal(status, 200);
  assert.deepEqual(json.places.map((p: { name: string }) => p.name), ["Belém Tower"]);

  const me = (await user(uid).get()).data()!;
  assert.equal(me.quietCalls.map_pins.count, 1);
  assert.equal(me.usedDays, undefined); // looking around costs no free day
  assert.deepEqual((await all("usage_events")).map((e) => [e.operation, e.model, e.costUsd]), [["map_pins", "places-nearby-pro", 0.032]]);
  const [spent] = await all("spend");
  assert.equal(spent.total.google, 0.032);
  const trace = (await all("traces")).find((t) => t.statusCode === 200)!;
  assert.equal(trace.uid, null);
  assert.doesNotMatch(JSON.stringify(trace), new RegExp(uid));
  assert.match(JSON.stringify(trace.spans), /"wg.app_check":"missing"/);
});

test("Walk mode finds places with their teasers, and doesn't record who asked or where", options, async () => {
  await db.collection("places").doc("ChIJ-tower").set({ notification_blurb: "It once stood in the river.", richness_score: 91, history: "Long" });
  const { uid, token } = await newGuest();
  const here = { lat: 38.6916, lng: -9.216 };
  assert.equal((await call("/walkNearby", { ...here, interests: [] }, token)).status, 400);
  const { status, json } = await call("/walkNearby", { ...here, interests: ["sightseeing", "museums", "food"] }, token);
  assert.equal(status, 200);
  assert.equal(googleCalls, 2); // sights, and food apart from them
  assert.deepEqual(json.places, [{
    place_id: "ChIJ-tower", name: "Belém Tower", lat: 38.69, lng: -9.21, types: [], type_label: null, rating: null, rating_count: null,
    blurb: "It once stood in the river.", notify_worthy: null, richness: 91,
  }]);
  const me = (await user(uid).get()).data()!;
  assert.deepEqual([me.quietCalls.walk_nearby.count, me.usedDays], [1, undefined]);
  assert.deepEqual((await all("usage_events")).map((e) => [e.operation, e.model]), Array(2).fill(["walk_nearby", "places-nearby-enterprise"]));
  assert.doesNotMatch(JSON.stringify(await all("traces")), new RegExp(`${uid}|38\\.69|ChIJ-tower`));
});

test("past the daily cap, a person is refused and stops costing anything", options, async () => {
  const { uid, token } = await newGuest();
  await user(uid).set({ quietCalls: { map_pins: { date: new Date().toISOString().slice(0, 10), count: 250 } } });
  assert.deepEqual([(await call("/mapPins", lisbon, token)).status, googleCalls], [429, 1]);
  assert.deepEqual([(await call("/mapPins", lisbon, token)).json.error, googleCalls], ["daily_cap_reached", 1]);
});

test("at the spending ceiling new guides stop, nobody is charged, and saved guides still open", options, async () => {
  process.env.AI_DAILY_USD = "0";
  const { uid, token } = await newGuest();
  const refused = await call("/streamPlaceContent", guide, token);
  assert.deepEqual([refused.status, refused.json.error], [503, "budget_reached"]);
  assert.equal((await user(uid).get()).exists, false);
  assert.equal((await call("/itineraryChat", { messages: [{ role: "user", content: "hi" }] }, token)).status, 503);

  await db.collection("places").doc(guide.place_id).set({ name: "Eiffel Tower", photos: [{ url: "https://example.com/a.jpg" }] });
  const saved = await call("/streamPlaceContent", guide, token);
  assert.equal(saved.status, 200);
  assert.match(saved.text, /"source":"cache"/);
  assert.equal((await user(uid).get()).get("usedDays").length, 1);
});

// Cloud Functions stops the whole server, with everyone else's requests, over an unhandled rejection.
test("a refusal that is there before the limits are read is still handled", options, async () => {
  const { admit } = await import("./gate");
  const { HttpError } = await import("./auth");
  const isCacheMiss = Promise.reject(new HttpError(503, "budget_reached", "Full"));
  await assert.rejects(admit("someone", { tzOffsetMinutes: 0, isCacheMiss }).allowed, { status: 503 });
});

test("using up a ceiling is written to the audit log once", options, async () => {
  process.env.GOOGLE_DAILY_USD = "0.03";
  const { token } = await newGuest();
  assert.equal((await call("/mapPins", lisbon, token)).status, 200); // $0.032: this one uses it up
  assert.equal((await call("/mapPins", lisbon, token)).json.error, "budget_reached");
  budget.forgetTotals(); // another instance
  assert.equal((await call("/mapPins", lisbon, token)).json.error, "budget_reached");
  const entries = (await all("audit_log")).map((e) => [e.action, e.details.purse, e.details.period]);
  assert.deepEqual(entries, [["budget.reached", "google", "day"]]);
  assert.deepEqual((await budget.budgetStatus()).google,
    { day: { spentUsd: 0.032, limitUsd: 0.03 }, month: { spentUsd: 0.032, limitUsd: 200 } });
});

test("App Check is only recorded until it's enforced", options, async () => {
  const { token } = await newGuest();
  assert.equal((await call("/mapPins", lisbon, token)).status, 200);
  process.env.APP_CHECK = "enforce";
  const { status, json } = await call("/mapPins", lisbon, token);
  assert.deepEqual([status, json.error], [401, "missing_app_check"]);
});

test("deleting an account removes everything about the person, and the login", options, async () => {
  const { uid, token } = await newGuest();
  await user(uid).set({ usedDays: ["2026-12-24"] });
  await Promise.all(["a", "b", "c"].map((id) => user(uid).collection("lists").doc(id).set({ name: id })));
  await db.collection("usage_events").doc("u1").set({ uid, costUsd: 1 });
  await db.collection("traces").doc("t1").set({ uid, spans: [{ attributes: { "user.id": uid } }] });

  assert.equal((await call("/deleteUserData", {}, token)).status, 200);
  assert.equal((await user(uid).get()).exists, false);
  assert.equal((await user(uid).collection("lists").get()).size, 0);
  assert.equal((await db.collection("usage_events").doc("u1").get()).get("uid"), "deleted");
  assert.doesNotMatch(JSON.stringify((await db.collection("traces").doc("t1").get()).data()), new RegExp(uid));
  await assert.rejects(getAuth().getUser(uid), { code: "auth/user-not-found" });
  const [entry] = await all("audit_log");
  assert.deepEqual([entry.action, entry.targetUid, entry.details.listsDeleted], ["account.delete", uid, 3]);
});

test("subscription events: late ones and strangers change nothing", options, async () => {
  const { uid } = await newGuest();
  const later = Date.now() + 30 * 86_400_000;
  const event = (type: string, at: number, extra = {}) => ({ type, app_user_id: uid, event_timestamp_ms: at, expiration_at_ms: later, ...extra });

  assert.equal(await applyEvent(event("RENEWAL", 2000)), "applied");
  assert.equal(await applyEvent(event("EXPIRATION", 1000)), "ignored"); // sent before the renewal
  assert.equal(await applyEvent(event("EXPERIMENT_ENROLLMENT", 3000, { expiration_at_ms: undefined })), "ignored");
  const { subscription } = (await user(uid).get()).data()!;
  assert.deepEqual([subscription.active, subscription.lastEvent], [true, "RENEWAL"]);
  assert.ok(subscription.expiresAt instanceof Timestamp);

  assert.equal(await applyEvent(event("RENEWAL", 1, { app_user_id: "$RCAnonymousID:abc" })), "unknown person");
  assert.equal(await applyEvent(event("RENEWAL", 1, { app_user_id: "deletedLongAgo" })), "unknown person");
  assert.equal((await user("deletedLongAgo").get()).exists, false);
});

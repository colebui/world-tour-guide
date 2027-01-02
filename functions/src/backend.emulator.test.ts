// Tests of the whole backend against the Firestore and Auth emulators: real requests to the `api`
// function, real documents. Google and Claude are stubs. Skipped when the emulators aren't running.
// Run:  npm run test:emulator

import { after, afterEach, before, beforeEach, test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import type { Span } from "@opentelemetry/api";
import express from "express";
import { deleteApp, initializeApp, type App } from "firebase-admin/app";
import { getAppCheck } from "firebase-admin/app-check";
import { getAuth } from "firebase-admin/auth";
import { getFirestore, Timestamp, type Firestore } from "firebase-admin/firestore";
import type { Purse } from "./purses";
import { beingWritten } from "./readAlong";
import type { TokenMonth } from "./tokens";

const authHost = process.env.FIREBASE_AUTH_EMULATOR_HOST;
const ready = Boolean(process.env.FIRESTORE_EMULATOR_HOST && authHost);
const options = { skip: ready ? false : "needs the Firestore and Auth emulators", timeout: 30_000 };
const project = process.env.GCLOUD_PROJECT ?? "demo-world-guide";
process.env.GOOGLE_API_KEY = "test-key";
process.env.ANTHROPIC_API_KEY = "test-key";
process.env.ANTHROPIC_BASE_URL = "https://api.anthropic.com";
process.env.ADMIN_API_KEY = "test-admin-key";
process.env.ELEVENLABS_API_KEY = "test-key";
process.env.DEVICECHECK_KEY_ID = "test-key";
process.env.DEVICECHECK_KEY = String(generateKeyPairSync("ec", { namedCurve: "P-256" }).privateKey.export({ type: "pkcs8", format: "pem" }));

let app: App;
let db: Firestore;
let server: Server;
let base: string;
let budget: typeof import("./budget");
let allSaved: () => Promise<unknown>;
let applyEvent: typeof import("./revenuecat").applyEvent;
/** The date in UTC. */
let today: string;
const DAY_MS = 86_400_000;

const realFetch = globalThis.fetch;
/** What the backend asked Google, in order. */
let google: { path: string; fields: string[]; body: any }[] = [];
let googleIsDown = false;
/** Google's IDs for sights, by their names. */
let idsAtGoogle: Record<string, string>;
/** What Wikipedia has around Belém, or how it answers. Without it, Wikipedia can't be reached. */
let articles: object[] | ((asked: URLSearchParams) => Response | Promise<Response>) | undefined;
/** What it was asked, in order. */
let askedWikipedia: URLSearchParams[] = [];
/** The places it tells of in the past, by their page. Null when it doesn't answer that. */
let tornDown: number[] | null;
/** The pages it was asked about, 20 at most at a time. */
let askedIfGone: number[][] = [];
/** Happens before it answers that. */
let whileLookingUpWhatIsGone: () => Promise<unknown>;
/** What else it calls a place, by its page: in another language, and the others in English. Null when it doesn't answer that. */
let alsoCalled: Record<number, string[]> | null;
let forgetSquares: () => void;
/** Then what holds for everyone together does so here, too. */
let everyoneIsLimited = false;
/** Happens while Google is answering. */
let whileGoogleAnswers: () => Promise<unknown>;
/** Happens while Claude is answering this question. Without it, Claude can't be reached. */
let whileClaudeAnswers: ((question: string) => Promise<unknown>) | undefined;
let claudeSays: string;
/** What ElevenLabs was asked to say. */
let spoken: string[] = [];
let elevenLabsIsDown = false;
/** Happens while a text is being spoken. */
let whileSpeaking: () => Promise<unknown>;
/** Happens when someone's limits are checked, before they're let in. */
let whileLettingIn: () => Promise<unknown>;
/** Happens while it's written down what someone opened. */
let whileCounting: () => Promise<unknown>;
/** Ends the pauses of a test, see pause(). */
let endPauses: ((err?: Error) => void)[] = [];
/** The iPhones that have a mark at Apple, and since which month (phoneMark.ts). */
let marked: Map<string, string>;

const FOUND: Record<string, unknown> = {
  id: "ChIJ-tower", displayName: { text: "Belém Tower" }, location: { latitude: 38.69, longitude: -9.21 },
  types: ["historical_landmark"], primaryTypeDisplayName: { text: "Landmark" }, businessStatus: "OPERATIONAL",
  rating: 4.6, userRatingCount: 90_000, formattedAddress: "Av. Brasília, Lisbon",
};
const TOWER = { ...FOUND };
/** What Google knows about a place by its ID. */
const PLACES: Record<string, Record<string, unknown>> = { "ChIJ-tower": FOUND };
const ROUTE: Record<string, unknown> = {
  duration: "1500s", "polyline.encodedPolyline": "abc", "legs.steps.transitDetails.transitLine": "15E",
};

/** Google's part: like the real one, it answers with the fields the request names and leaves out the rest. */
async function fakeGoogle(url: string, init?: RequestInit): Promise<Response> {
  const path = new URL(url).pathname;
  const fields = (init!.headers as Record<string, string>)["X-Goog-FieldMask"].split(",");
  const body = init?.body ? JSON.parse(String(init.body)) : null;
  google.push({ path, fields, body });
  await whileGoogleAnswers();
  if (googleIsDown) return new Response("down", { status: 503 });
  const named = (all: Record<string, unknown>, prefix: string) =>
    Object.fromEntries(Object.entries(all).filter(([field]) => fields.includes(prefix + field)));
  if (path.endsWith(":computeRoutes")) {
    const route = named(ROUTE, "routes.");
    return Response.json({ routes: [{
      duration: route.duration, polyline: { encodedPolyline: route["polyline.encodedPolyline"] },
      legs: [{ steps: [{ transitDetails: { transitLine: { nameShort: route["legs.steps.transitDetails.transitLine"] } } }] }],
    }] });
  }
  const known = PLACES[path.slice("/v1/places/".length)];
  if (known) return Response.json(named(known, ""));
  if (path.startsWith("/v1/places/")) return Response.json({ error: { status: "NOT_FOUND" } }, { status: 404 });
  if (fields.join() === "places.id") {
    const id = idsAtGoogle[body.textQuery.split(",")[0]];
    return Response.json(id ? { places: [{ id }] } : {});
  }
  return Response.json({ places: [named(FOUND, "places.")] });
}

/** Claude's part: a reply of a few words. */
async function fakeClaude(question: string): Promise<Response> {
  const problem = await whileClaudeAnswers!(question).then(() => null, String);
  if (problem) return Response.json({ type: "error", error: { type: "invalid_request_error", message: problem } }, { status: 400 });
  const events = [
    { type: "message_start", message: { id: "m", type: "message", role: "assistant", model: "claude-sonnet-5-6", content: [], stop_reason: null, usage: { input_tokens: 700, output_tokens: 0 } } },
    { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
    { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: claudeSays } },
    { type: "content_block_stop", index: 0 },
    { type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 5 } },
    { type: "message_stop" },
  ];
  const stream = events.map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join("");
  return new Response(stream, { headers: { "content-type": "text/event-stream" } });
}

before(async () => {
  if (!ready) return;
  app = initializeApp({ projectId: project });
  db = getFirestore();
  const { api } = await import("./api");
  budget = await import("./budget");
  const [{ flushTraces }, { usageSaved }] = await Promise.all([import("./tracing"), import("./usage")]);
  allSaved = () => Promise.all([flushTraces(), usageSaved()]);
  ({ applyEvent } = await import("./revenuecat"));
  ({ forgetSquares } = await import("./knownPlaces"));
  const { adminApi } = await import("./admin");
  server = express().use(express.json())
    .use("/adminApi", adminApi as unknown as express.RequestHandler)
    .use(api as unknown as express.RequestHandler).listen(0);
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  globalThis.fetch = (async (url: string, init?: RequestInit) => {
    const { hostname } = new URL(url);
    if (hostname.endsWith(".googleapis.com")) return fakeGoogle(url, init);
    if (hostname === "en.wikipedia.org" && articles && new URL(url).searchParams.get("gsrsearch")) {
      const asked = new URL(url).searchParams;
      askedWikipedia.push(asked);
      return typeof articles === "function" ? articles(asked) : Response.json({ batchcomplete: true, query: { pages: articles } });
    }
    if (hostname === "en.wikipedia.org" && articles && new URL(url).searchParams.get("prop") === "langlinks|redirects") {
      const asked = new URL(url).searchParams;
      const isAll = asked.get("lllimit") === "max" && asked.get("rdlimit") === "max"; // without that, it only sends the first ten
      const [local, ...english] = (isAll && alsoCalled?.[Number(asked.get("pageids"))] || []).map((title) => ({ title }));
      return alsoCalled ? Response.json({ query: { pages: [{ ...(local && { langlinks: [local] }), redirects: english }] } }) : new Response("no", { status: 500 });
    }
    if (hostname === "en.wikipedia.org" && articles && new URL(url).searchParams.has("pageids")) {
      const pages = new URL(url).searchParams.get("pageids")!.split("|").map(Number);
      askedIfGone.push(pages);
      await whileLookingUpWhatIsGone();
      return tornDown ? Response.json({ query: { pages: pages.map((pageid) => ({
        pageid, extract: tornDown!.includes(pageid) ? "It was an arena, which was demolished." : "It is a sight.", categories: [],
      })) } }) : new Response("no", { status: 500 });
    }
    if (hostname === "api.anthropic.com" && whileClaudeAnswers) return fakeClaude(String(init!.body));
    if (hostname === "api.devicecheck.apple.com") {
      const { device_token, bit0 } = JSON.parse(String(init!.body));
      if (bit0) marked.set(device_token, today.slice(0, 7));
      const last_update_time = marked.get(device_token);
      return last_update_time ? Response.json({ bit0: true, bit1: false, last_update_time }) : new Response("Bit State Not Found");
    }
    if (hostname === "api.elevenlabs.io") {
      if (elevenLabsIsDown) return new Response("no", { status: 401 });
      const { text } = JSON.parse(String(init!.body));
      spoken.push(text);
      await whileSpeaking();
      const frame = Buffer.alloc(417); // a moment of silence
      frame.set([0xff, 0xfb, 0x90, 0xc0]);
      return new Response(frame, { headers: { "character-cost": String(text.length / 2) } });
    }
    if (hostname === "api.openai.com") return new Response("no", { status: 401 }); // the voice for other places, which is asked again when it can't be reached
    throw new Error("these tests have no internet");
  }) as typeof fetch;
  // Some tests say when somebody is let in and counted, so that it always happens in the same order.
  const gate = await import("./gate");
  const { admit } = gate;
  const held = <T>(result: Promise<T>, wait: () => Promise<unknown>) => {
    const later = result.then(async (limits) => { await wait(); return limits; });
    later.catch(() => undefined); // for a request that only waits for the other
    return later;
  };
  (gate as any).admit = (...request: Parameters<typeof admit>) => {
    const { allowed, recorded, giveBackDay } = admit(...request);
    return { allowed: held(allowed, whileLettingIn), recorded: held(recorded, whileCounting), giveBackDay };
  };
  // All of this happens within a minute, so what holds for everyone together mustn't: how many traces are kept (some tests
  // look at those, and tracing.test.ts has their limit) and how many new map squares are looked at (one test has that).
  const { RateWindow } = await import("./limits");
  const { allow } = RateWindow.prototype;
  RateWindow.prototype.allow = function (key, ...more) { return key === "trace" || (key === "all" && !everyoneIsLimited) || allow.call(this, key, ...more); };
  // The emulators have no App Check. Only this token counts as coming from the real app.
  getAppCheck().verifyToken = async (token) => {
    if (token === "no-answer") await new Promise(() => undefined);
    if (token !== "real-app") throw new Error("not valid");
    return {} as Awaited<ReturnType<ReturnType<typeof getAppCheck>["verifyToken"]>>;
  };
  // Nor can anyone here sign for the App Store. "apple-1" stands for what it signs for that Apple account, new today.
  const appStore = await import("./appStore");
  const { readAppTransaction } = appStore;
  (appStore as any).readAppTransaction = (jws: unknown) =>
    /^apple-\d$/.test(String(jws)) ? { id: jws, environment: "Production", firstDownload: Date.now() } : readAppTransaction(jws);
});

after(async () => {
  if (!ready) return;
  globalThis.fetch = realFetch;
  server.close();
  server.closeAllConnections(); // a test that failed can leave a reply open, and then the run would never end
  await deleteApp(app);
});

beforeEach(async () => {
  if (!ready) return;
  const left = DAY_MS - (Date.now() % DAY_MS);
  if (left < 3_000) await new Promise((resolve) => setTimeout(resolve, left + 5)); // so midnight isn't in a test
  today = new Date().toISOString().slice(0, 10);
  google = [];
  googleIsDown = false;
  idsAtGoogle = { "Belém Tower": "ChIJ-tower", "Jerónimos Monastery": "ChIJ-monastery", "National Coach Museum": "ChIJ-coaches" };
  articles = undefined;
  askedWikipedia = [];
  tornDown = [];
  askedIfGone = [];
  whileLookingUpWhatIsGone = async () => undefined;
  alsoCalled = {};
  forgetSquares();
  everyoneIsLimited = false;
  whileGoogleAnswers = async () => undefined;
  whileClaudeAnswers = undefined;
  claudeSays = "Start at the river.";
  spoken = [];
  elevenLabsIsDown = false;
  whileSpeaking = async () => undefined;
  whileLettingIn = whileCounting = async () => undefined;
  marked = new Map();
  await budget.forgetTotals();
  await realFetch(`http://${process.env.FIRESTORE_EMULATOR_HOST}/emulator/v1/projects/${project}/databases/(default)/documents`, { method: "DELETE" });
});

afterEach(() => {
  for (const name of ["AI_DAILY_USD", "GOOGLE_DAILY_USD", "APP_CHECK"]) delete process.env[name];
  Object.assign(FOUND, TOWER);
  delete PLACES["ChIJ-office"];
  for (const end of endPauses.splice(0)) end(new Error("the test is over")); // if it failed, no other test has to wait for its guide
});

/** A new guest account, like the app makes on first launch. */
async function newGuest(): Promise<{ uid: string; token: string }> {
  const res = await realFetch(`http://${authHost}/identitytoolkit.googleapis.com/v1/accounts:signUp?key=x`, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ returnSecureToken: true }),
  });
  const { localId, idToken } = (await res.json()) as { localId: string; idToken: string };
  return { uid: localId, token: idToken };
}

async function call(path: string, body: object, token?: string, headers: Record<string, string> = {}) {
  const res = await realFetch(base + path, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}), ...headers },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  await allSaved(); // a reply doesn't wait for its bookkeeping, but these tests look at it
  return { status: res.status, text, json: text.startsWith("{") ? JSON.parse(text) : null, encoding: res.headers.get("content-encoding") };
}

/** Costs are saved in batches next to the work, so this gives them a moment. */
async function eventually(check: () => Promise<void>): Promise<void> {
  for (let tries = 0; ; tries++) {
    try { return await check(); } catch (err) { if (tries === 50) throw err; }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

const user = (uid: string) => db.collection("users").doc(uid);
const callsOf = (uid: string) => user(uid).collection("limits").doc("calls");
/** This month's spending so far, written before a test. */
const spent = (doc: object) => db.collection("spend").doc(today.slice(0, 7)).set(doc);
const FREE_CALLS_GONE = { calls: { "places-nearby-pro": 5000, "places-nearby-enterprise": 1000 } };
/** What someone has used this month (tokens.ts). */
const monthDoc = (uid: string) => db.collection("token_months").doc(`${today.slice(0, 7)}_${uid}`);
const monthOf = async (uid: string) => (await monthDoc(uid).get()).data() as TokenMonth | undefined;
/** The purse for the month that someone without a plan is in, or `extra`, for tokens that never run out (purses.ts). */
const purseDoc = (owner: string, which = today.slice(0, 7)) => db.collection("token_purses").doc(`${which}_${owner}`);
const purseOf = async (owner: string, which?: string) => (await purseDoc(owner, which).get()).data() as Purse | undefined;
/** As if they had used that many tokens of the month's (someone new gets 50) and of the others (250). */
const hasUsed = (owner: string, month: number, extra: number, more: Purse = {}) =>
  Promise.all([purseDoc(owner).set({ owner, tokens: month, ...more }), purseDoc(owner, "extra").set({ owner, tokens: extra })]);
/** Someone with World Guide Plus, from Apple's test environment. So their tokens are for a calendar month, too. */
const PLUS = { subscription: { active: true, productId: "worldguide.plus.monthly", environment: "SANDBOX" } };
const all = async (collection: string) => (await db.collection(collection).get()).docs.map((d) => d.data());
/** What the app shows someone about their tokens. */
const tokensOf = async (token: string) => (await call("/tokens", {}, token)).json;
const lisbon = { lat: 38.71, lng: -9.14, radius: 900 };
const guide = { place_id: "ChIJLU7jZClu5kcR4PcOOO6p3I0", name: "Eiffel Tower" };
/** The one place that Google knows here, and what Claude writes about it. It's a famous one. */
const tower = { place_id: "ChIJ-tower", name: "Belém Tower" };
const TOWER_TEXT = "[tone] neutral\n[summary]\nA tower by the river.\n[intro]\nShips passed here.\n[history]\nIt is old.\n[worthy] yes\n[score] 80\n[tags] tower\n[confidence] high";
/** Recordings can be saved. */
async function withStorage(): Promise<void> {
  const storage = await import("firebase-admin/storage");
  (storage as any).getStorage = () => ({ bucket: () => ({ name: "b", file: () => ({ save: async () => undefined }) }) });
}

test("map pins need sign-in, are counted and billed, and don't record who asked", options, async () => {
  assert.equal((await call("/mapPins", lisbon)).status, 401);
  assert.equal(google.length, 0);

  const { uid, token } = await newGuest();
  const { status, json } = await call("/mapPins", lisbon, token);
  assert.equal(status, 200);
  assert.deepEqual(json.places.map((p: { name: string }) => p.name), ["Belém Tower"]);

  assert.deepEqual((await callsOf(uid).get()).data(), { [today]: { map_pins: 1 } });
  assert.deepEqual(Object.keys((await user(uid).get()).data()!), ["createdAt"]); // looking around costs no free day
  assert.deepEqual((await all("usage_events")).map((e) => [e.operation, e.model, e.costUsd]), [["map_pins", "places-nearby-pro", 0.032]]);
  await eventually(async () => {
    const [{ total, calls }] = await all("spend");
    assert.deepEqual([total.google, calls], [0, { "places-nearby-pro": 1 }]); // one of the month's free ones
  });
  const trace = (await all("traces")).find((t) => t.statusCode === 200)!;
  assert.equal(trace.uid, null);
  assert.doesNotMatch(JSON.stringify(trace), new RegExp(uid));
  assert.match(JSON.stringify(trace.spans), /"wg.app_check":"missing"/);
});

test("the first lookup of someone who was here before works too, and doesn't record who asked", options, async () => {
  const { uid, token } = await newGuest();
  await user(uid).set({ usedDays: ["2026-12-24"] });
  assert.equal((await call("/mapPins", lisbon, token)).status, 200);
  assert.deepEqual((await user(uid).get()).data(), { usedDays: ["2026-12-24"] });
  const [trace] = await all("traces");
  assert.equal(trace.errorCount, 0);
  assert.doesNotMatch(JSON.stringify(trace), new RegExp(uid));
});

const belem = { lat: 38.6916, lng: -9.216 };
/** An article about a place in Belém, `m` meters north of the tower. */
const article = (index: number, title: string, description: string, m = 0, more: object = {}) => ({
  pageid: 500 + index, ns: 0, index, title, description, length: 20_000, langlinkscount: 30,
  coordinates: [{ lat: belem.lat + m / 111_320, lon: belem.lng }], ...more,
});
const BELEM = [
  article(1, "Lisbon", "Capital and largest city of Portugal"),
  article(4, "Belém Tower", "Fortified tower in Lisbon, Portugal"),
  article(10, "Jerónimos Monastery", "Monastery in Lisbon, Portugal", 700),
  article(40, "National Coach Museum", "Museum in Lisbon, Portugal", 900),
  article(50, "Champalimaud Garden", "Garden in Lisbon, Portugal", 300),
  article(60, "Palace of Queluz", "Palace in Queluz, Portugal", 6_000),
];
/** The traces as text, without how long anything took: 138.69 milliseconds would look like a latitude. */
const tracesInWords = async () => JSON.stringify(await all("traces"), (key, value) => (/Ms$/.test(key) ? undefined : value));
const savedSquare = async () => (await db.collection("known_places").get()).docs.map((d) => ({ square: d.id, ...d.data() } as any));
/** As if it had been longer since Wikipedia was asked about the squares that have places. */
const daysPass = async (days: number) => {
  for (const { square, readAt, places } of await savedSquare()) {
    if (places.length) await db.collection("known_places").doc(square).update({ readAt: Timestamp.fromMillis(readAt.toMillis() - days * DAY_MS) });
  }
  forgetSquares();
};

test("the best-known places come from Wikipedia, and nobody pays for them", options, async () => {
  articles = BELEM;
  assert.equal((await call("/knownPlaces", { ...belem, radius: 1_500 })).status, 401);
  assert.equal(askedWikipedia.length, 0);

  const { uid, token } = await newGuest();
  await user(uid).set({ usedDays: ["2026-12-01", "2026-12-02", "2026-12-03", "2026-12-04", "2026-12-05"] }); // also after the free days
  await hasUsed(uid, 50, 250); // and without tokens
  const { status, json } = await call("/knownPlaces", { ...belem, radius: 1_500 }, token);
  assert.equal(status, 200);
  assert.deepEqual(json.places.map((p: any) => [p.id, p.name, p.typeLabel, p.rating]), [
    ["ChIJ-tower", "Belém Tower", "Fortified tower", null],
    ["ChIJ-monastery", "Jerónimos Monastery", "Monastery", null],
    ["ChIJ-coaches", "National Coach Museum", "Museum", null],
  ], "without the garden, which Google doesn't know, and the palace, which is too far away");
  assert.deepEqual(askedWikipedia.map((q) => q.get("gsrsearch")).sort(),
    ["nearcoord:8km,38.65,-9.15", "nearcoord:8km,38.65,-9.25", "nearcoord:8km,38.75,-9.25"],
    "the middle of each square within reach, and not where they are");
  assert.equal(google.length, 8);
  assert.ok(google.every(({ path, fields }) => path === "/v1/places:searchText" && fields.join() === "places.id"), "which is free");
  assert.ok(google.some(({ body }) => body.textQuery === "Belém Tower, Lisbon"));

  // Asked again: by the same server, and then by another one.
  const near = async (more: object = {}) => (await call("/knownPlaces", { ...belem, radius: 1_500, ...more }, token)).json.places.map((p: any) => p.name);
  assert.equal((await near()).length, 3);
  forgetSquares();
  assert.equal((await near()).length, 3);
  assert.deepEqual(await near({ interest: "museums" }), ["National Coach Museum"]);
  assert.deepEqual(await near({ interest: "food" }), []);
  assert.deepEqual(await near({ max: 1 }), ["Belém Tower"]);
  assert.deepEqual(await near({ radius: 500 }), ["Belém Tower"]);
  assert.deepEqual([askedWikipedia.length, google.length], [3, 8], "everything was saved, also what Google doesn't know");
  assert.ok((await savedSquare()).every(({ readAt }) => readAt.toMillis() === Date.parse(today)), "with a time, it could lead to whoever was there first");
  assert.equal((await call("/knownPlaces", { ...belem, interest: "spam" }, token)).status, 400);

  assert.deepEqual([await all("usage_events"), await all("spend"), (await purseOf(uid))!.tokens], [[], [], 50]);
  assert.deepEqual((await callsOf(uid).get()).data(), { [today]: { known_places: 7 } });
  assert.doesNotMatch(await tracesInWords(), new RegExp(`${uid}|38\\.69|ChIJ-|Belém|Bel%C3%A9m`));
});

test("Google looks for a church closer by than for other sights, because the next one isn't far", options, async () => {
  const { token } = await newGuest();
  articles = [...BELEM, article(20, "Church of Santa Engrácia", "National mausoleum in Lisbon, Portugal", 200)];
  await call("/knownPlaces", { ...belem, radius: 1_500 }, token);
  const reach = (name: string) => {
    const { low, high } = google.map(({ body }) => body).find((body) => body.textQuery === name && body.locationRestriction).locationRestriction.rectangle;
    return Math.round((high.latitude - low.latitude) * 111_320 / 20) * 10;
  };
  assert.deepEqual(["Belém Tower", "Champalimaud Garden", "Jerónimos Monastery", "Church of Santa Engrácia"].map(reach), [500, 2_000, 250, 250]);
});

test("known places are read again after three months, and the old ones stay when Wikipedia is down", options, async () => {
  const { token } = await newGuest();
  const near = async () => {
    forgetSquares();
    const { status, json } = await call("/knownPlaces", { ...belem, radius: 1_500 }, token);
    return status === 200 ? json.places.map((p: any) => p.name) : json.error;
  };
  assert.equal(await near(), "places_unavailable");
  assert.deepEqual(await savedSquare(), []);
  articles = BELEM.slice(0, 3);
  assert.deepEqual(await near(), ["Belém Tower", "Jerónimos Monastery"]);

  await daysPass(91);
  articles = undefined;
  assert.deepEqual(await near(), ["Belém Tower", "Jerónimos Monastery"]);
  articles = BELEM;
  google = [];
  assert.equal((await near()).length, 3);
  assert.equal(google.length, 8, "their IDs are looked up again too, because Google changes some");
  await daysPass(91);
  articles = (asked) => (asked.has("gsroffset") ? new Response("no", { status: 500 })
    : Response.json({ continue: { gsroffset: 500 }, query: { pages: BELEM.slice(0, 2) } }));
  assert.equal((await near()).length, 3, "half a list doesn't take the place of a whole one");
  articles = BELEM.slice(0, 2);
  assert.deepEqual(await near(), ["Belém Tower"]);
  assert.deepEqual((await savedSquare()).flatMap(({ ids }) => (ids ? Object.values(ids) : [])), ["ChIJ-tower"], "without the old ones");
});

test("a place that Wikipedia says is gone isn't shown, and nobody is asked about it again", options, async () => {
  const { token } = await newGuest();
  const near = async (more: object = {}) => {
    forgetSquares();
    return (await call("/knownPlaces", { ...belem, radius: 1_500, ...more }, token)).json.places.map((p: any) => p.name);
  };
  const square = async () => (await savedSquare()).find(({ places }) => places.length);
  articles = BELEM.map((place) => (place.pageid === 540 ? { ...place, langlinkscount: 40 } : place)); // so famous that it stays in any case
  tornDown = [510];
  assert.deepEqual(await near({ radius: 500 }), ["Belém Tower"]);
  for (let i = 0; i < 2; i++) assert.deepEqual(await near(), ["Belém Tower", "National Coach Museum"]);
  assert.deepEqual(askedIfGone, [[504, 550], [510]], "only the new ones, and the palace is too far away");
  assert.equal(google.length, 8);
  const { ids, gone } = await square();
  assert.deepEqual(ids, { 504: "ChIJ-tower", 510: "ChIJ-monastery", 540: "ChIJ-coaches", 550: "" });
  assert.deepEqual(gone, { 504: false, 510: true, 550: false });

  // It may be torn down one day, or built again.
  await daysPass(91);
  tornDown = [504];
  assert.deepEqual(await near({ radius: 500 }), []);
  assert.deepEqual((await square()).gone, { 504: true, 550: false }, "without the old ones");
  assert.deepEqual(await near(), ["Jerónimos Monastery", "National Coach Museum"]);
});

test("when Wikipedia doesn't say what's gone, everything is shown for now, and it's asked again", options, async () => {
  const { token } = await newGuest();
  const ask = async () => (await call("/knownPlaces", { ...belem, radius: 1_500 }, token)).json;
  const near = async () => (await ask()).places.map((p: any) => p.name);
  articles = BELEM;
  tornDown = null;
  const { places, isPart } = await ask();
  assert.deepEqual([places.length, isPart], [3, undefined], "nothing is missing");
  assert.equal((await near()).length, 3);
  assert.equal(askedIfGone.length, 1, "the same server doesn't ask again right away");
  tornDown = [510];
  forgetSquares();
  assert.deepEqual(await near(), ["Belém Tower", "National Coach Museum"]);
  assert.equal(google.length, 8, "its IDs were saved all the same");
  assert.deepEqual(askedIfGone, [[504, 510, 540, 550], [504, 510, 540]], "Google doesn't know the garden, so nobody will see it");
});

test("a map waits two seconds at most to hear what's gone, and a late answer counts for the next one", options, async (t) => {
  const { token } = await newGuest();
  const ask = async () => (await call("/knownPlaces", { ...belem, radius: 1_500 }, token)).json;
  articles = BELEM;
  tornDown = [510];
  let answer = () => {};
  t.after(() => answer());
  whileLookingUpWhatIsGone = () => new Promise<void>((resolve) => { answer = resolve; });
  const { places, isPart } = await ask();
  assert.deepEqual([places.length, isPart], [3, undefined], "nothing is missing");
  assert.match(await tracesInWords(), /"wait for wikipedia"/, "so that nobody thinks it was Google");
  await eventually(async () => assert.ok((await savedSquare()).some(({ ids }) => ids?.[510]))); // Google's IDs don't wait for Wikipedia
  answer();
  await eventually(async () => assert.ok((await savedSquare()).some(({ gone }) => gone?.[510])));
  assert.deepEqual((await ask()).places.map((p: any) => p.name), ["Belém Tower", "National Coach Museum"]);
  assert.equal(askedIfGone.length, 1);
});

test("the two seconds are for all that a map asks about what's gone", options, async (t) => {
  const { token } = await newGuest();
  articles = BELEM;
  tornDown = [504, 510];
  let answer = () => {}; // to the second question, about what comes in place of those
  t.after(() => answer());
  whileLookingUpWhatIsGone = () => new Promise<void>((resolve) => { if (askedIfGone.length > 1) answer = resolve; else setTimeout(resolve, 1_200); });
  const beganAt = Date.now();
  const { json } = await call("/knownPlaces", { ...belem, radius: 1_500, max: 1 }, token);
  const tookMs = Date.now() - beganAt;
  assert.deepEqual(json.places.map((p: any) => p.name), ["National Coach Museum"], "for now");
  assert.deepEqual(askedIfGone, [[504, 510], [540]], "a few more than are shown, but not everything around");
  assert.ok(tookMs > 1_900 && tookMs < 2_900, `it took ${tookMs} ms`); // and not 1.2 seconds and then two more
});

test("what's gone makes room for the next one in the list", options, async () => {
  const { token } = await newGuest();
  const towers = Array.from({ length: 50 }, (_, i) => article(i + 1, `Tower ${i + 1}`, "Tower in Lisbon, Portugal"));
  articles = towers;
  idsAtGoogle = Object.fromEntries(towers.map(({ title, pageid }) => [title, `ChIJ-${pageid}`]));
  tornDown = [...towers.slice(0, 25), towers[39]].map(({ pageid }) => pageid); // more than are looked up at the same time
  whileGoogleAnswers = () => new Promise((resolve) => setTimeout(resolve, google.length % 5 * 10)); // some take longer than others
  const { json } = await call("/knownPlaces", { ...belem, max: 20 }, token);
  assert.deepEqual(json.places.map((p: any) => p.name), [...towers.slice(25, 39), ...towers.slice(40, 46)].map(({ title }) => title));
});

test("while Google is down there are the places it was asked about before", options, async () => {
  const { token } = await newGuest();
  const near = async (radius: number) => (await call("/knownPlaces", { ...belem, radius }, token)).json.places.map((p: any) => p.name);
  articles = BELEM;
  assert.deepEqual(await near(500), ["Belém Tower"]);
  googleIsDown = true;
  assert.deepEqual(await near(1_500), ["Belém Tower"]);
  googleIsDown = false;
  assert.equal((await near(1_500)).length, 3);
});

test("what is known is shown when something didn't answer, and the app hears that there can be more", options, async () => {
  const { token } = await newGuest();
  const near = async (more: object = {}) => {
    const { json } = await call("/knownPlaces", { ...belem, radius: 1_500, ...more }, token);
    return [json.places.length, json.isPart];
  };
  // Wikipedia doesn't answer about the square next door.
  articles = (asked) => (asked.get("gsrsearch")!.endsWith("38.75,-9.25") ? new Response("no", { status: 500 }) : Response.json({ query: { pages: BELEM } }));
  assert.deepEqual(await near({ interest: "food" }), [0, true], "no error, so that Discover offers to ask Google");
  forgetSquares();
  assert.deepEqual(await near(), [3, true]);
  assert.deepEqual(await near({ interest: "museums" }), [1, true]);
  assert.deepEqual(await near({ max: 2 }), [2, true], "the best-known ones could be next door");
  // Walk mode asks again only after 500 meters. So it gets the sights as well, and not just what Google has.
  Object.assign(FOUND, { id: "ChIJ-cafe", displayName: { text: "Café" } });
  const walk = async (...interests: string[]) => (await call("/walkNearby", { ...belem, interests }, token)).json.places.map((p: any) => p.name);
  assert.deepEqual(await walk("sightseeing", "food"), ["Belém Tower", "Jerónimos Monastery", "Café"]);
  assert.deepEqual(await walk("sightseeing"), ["Belém Tower", "Jerónimos Monastery"]);
  articles = BELEM;
  assert.deepEqual(await near(), [3, undefined]);

  let missing = /^National/;
  whileGoogleAnswers = async () => { if (missing.test(google.at(-1)!.body.textQuery)) throw new Error("no connection"); };
  await daysPass(91);
  assert.deepEqual(await near({ max: 2 }), [2, undefined], "nobody asked for more");
  assert.deepEqual(await near(), [2, true]);
  missing = /^(Belém|National)/;
  await daysPass(91);
  assert.deepEqual(await near({ max: 1 }), [1, true], "the best-known one isn't there");
  missing = /^nothing/;
  assert.deepEqual(await near({ max: 1 }), [1, undefined]);

  await daysPass(91);
  googleIsDown = true;
  assert.deepEqual(await near({ interest: "food" }), [0, undefined], "there was nothing to ask Google about");
  assert.deepEqual((await call("/knownPlaces", { ...belem, radius: 1_500 }, token)).json.error, "places_unavailable");
});

test("when nothing can be shown because something failed, it's an error, and not an empty map", options, async () => {
  const { token } = await newGuest();
  const near = async () => {
    forgetSquares();
    const { status, json } = await call("/knownPlaces", { ...belem, radius: 1_500 }, token);
    return status === 200 ? json.places.length : `${status} ${json.error}`;
  };
  // Wikipedia doesn't answer about one of the four squares, and that's where the places are.
  articles = (asked) => (asked.get("gsrsearch")!.endsWith("38.65,-9.25") ? new Response("no", { status: 500 }) : Response.json({ query: { pages: BELEM } }));
  assert.equal(await near(), "502 places_unavailable");
  articles = BELEM;
  googleIsDown = true;
  assert.equal(await near(), "502 places_unavailable");
  googleIsDown = false;
  assert.equal(await near(), 3);
  // That really is all there is.
  articles = [];
  await daysPass(91);
  assert.equal(await near(), 0);
});

test("when Google takes long, the map gets what came in time, and the rest the next time", options, async (t) => {
  const { token } = await newGuest();
  const museums = Array.from({ length: 30 }, (_, i) => `Museum ${i}`);
  articles = [BELEM[0], ...museums.map((name, i) => article(i + 2, name, "Museum in Lisbon, Portugal", i))];
  for (const name of museums) idsAtGoogle[name] = `ChIJ-${name}`;
  const near = async () => {
    const { json } = await call("/knownPlaces", { ...belem, radius: 1_500 }, token);
    return [json.places.length, json.isPart, google.length];
  };
  const { now } = Date;
  let later = 0;
  t.mock.method(Date, "now", () => now() + later);
  whileGoogleAnswers = async () => { await new Promise((resolve) => setImmediate(resolve)); later = 7_000; };
  assert.deepEqual(await near(), [20, true, 40]);
  whileGoogleAnswers = async () => undefined;
  assert.deepEqual(await near(), [30, undefined, 60]);

  // When Wikipedia took all that time, the first ones still come.
  await daysPass(91);
  const pages = articles;
  articles = () => { later += 7_000; return Response.json({ query: { pages } }); };
  assert.deepEqual(await near(), [20, true, 100]);
  assert.deepEqual(await near(), [30, undefined, 120]);
});

test("when it's late already, nobody asks Google about what could take the place of one that's gone", options, async (t) => {
  const { token } = await newGuest();
  const near = async (radius: number) => {
    forgetSquares();
    const { json } = await call("/knownPlaces", { ...belem, radius, max: 2 }, token);
    return [json.places.map((p: any) => p.name), json.isPart];
  };
  articles = BELEM;
  tornDown = null; // Wikipedia only says it the next time
  assert.deepEqual(await near(800), [["Belém Tower", "Jerónimos Monastery"], undefined]);
  const { now } = Date;
  let later = 0;
  t.mock.method(Date, "now", () => now() + later);
  tornDown = [504];
  whileLookingUpWhatIsGone = async () => { later = 7_000; };
  assert.deepEqual(await near(1_500), [["Jerónimos Monastery"], true]);
  assert.deepEqual(await near(1_500), [["Jerónimos Monastery", "National Coach Museum"], undefined]);
});

test("two servers that read the same square at once keep each other's IDs", options, async () => {
  const [ann, bob] = [await newGuest(), await newGuest()];
  const near = async ({ token }: { token: string }, more: object = {}) =>
    (await call("/knownPlaces", { ...belem, radius: 500, ...more }, token)).json.places.map((p: any) => p.name);
  const answers: (() => void)[] = [];
  articles = () => new Promise((resolve) => { answers.push(() => resolve(Response.json({ query: { pages: BELEM } }))); });
  const forAnn = near(ann);
  await eventually(async () => assert.equal(answers.length, 1));
  forgetSquares(); // the other server knows nothing of it
  const forBob = near(bob, { interest: "outdoors" });
  await eventually(async () => assert.equal(answers.length, 2));
  answers[0]();
  assert.deepEqual(await forAnn, ["Belém Tower"]);
  answers[1]();
  assert.deepEqual(await forBob, []);
  assert.deepEqual((await savedSquare()).map(({ ids }) => ids), [{ 504: "ChIJ-tower", 550: "" }]);
});

test("half a list from Wikipedia is only good for a day, and then keeps its IDs", options, async () => {
  const { token } = await newGuest();
  const near = async () => (await call("/knownPlaces", { ...belem, radius: 1_500 }, token)).json.places.map((p: any) => p.name);
  let isDown = true;
  articles = (asked) => {
    if (!asked.has("gsroffset")) return Response.json({ continue: { gsroffset: 500 }, query: { pages: BELEM.slice(0, 3) } });
    return isDown ? new Response("no", { status: 500 }) : Response.json({ query: { pages: BELEM.slice(3) } });
  };
  assert.deepEqual(await near(), ["Belém Tower", "Jerónimos Monastery"]);
  isDown = false;
  forgetSquares();
  assert.equal((await near()).length, 2);
  await daysPass(1);
  google = [];
  assert.deepEqual(await near(), ["Belém Tower", "Jerónimos Monastery", "National Coach Museum"]);
  assert.equal(google.length, 4, "only the museum and the garden are new");
  await daysPass(80);
  askedWikipedia = [];
  assert.equal((await near()).length, 3);
  assert.equal(askedWikipedia.length, 0, "a whole list is good for three months");
});

test("nobody can use up the new areas that everyone else may look at", options, async () => {
  const [script, ana, ben] = [await newGuest(), await newGuest(), await newGuest()];
  const look = async ({ token }: { token: string }, at: object) => {
    const { status, json } = await call("/knownPlaces", { radius: 5_000, ...at }, token);
    return status === 200 ? 200 : `${status} ${json.error}`;
  };
  let running = 0, most = 0;
  articles = async () => {
    most = Math.max(most, ++running);
    await new Promise((resolve) => setImmediate(resolve));
    running--;
    return Response.json({ query: { pages: BELEM } });
  };
  everyoneIsLimited = true;
  // Squares are narrow up there, so each of these has six new ones. Those are more than all of us may look at in a minute.
  const looks = [];
  for (let lng = 10; lng <= 110; lng += 10) looks.push(await look(script, { lat: 80, lng }));
  assert.deepEqual(looks, [...Array(6).fill(200), ...Array(5).fill("429 rate_limited")]);
  assert.deepEqual([await look(ana, belem), await look(script, belem)], [200, 200]);
  // Ana's were four, and Ben gets the rest.
  assert.deepEqual([await look(ben, { lat: -80, lng: 10 }), await look(ben, { lat: -80, lng: 20 })], [200, 200]);
  assert.equal(await look(ben, { lat: -80, lng: 30 }), "503 places_unavailable");
  assert.equal(most, 3, "Wikimedia allows no more at once");
});

test("two articles about one place are one pin", options, async () => {
  const { token } = await newGuest();
  articles = [...BELEM.slice(0, 3), article(20, "Church of Santa Maria", "Church in Lisbon, Portugal", 710)];
  idsAtGoogle["Church of Santa Maria"] = "ChIJ-monastery";
  const { json } = await call("/knownPlaces", { ...belem, radius: 1_500 }, token);
  assert.deepEqual(json.places.map((p: any) => p.name), ["Belém Tower", "Jerónimos Monastery"]);
});

/** Someone in the same street, whom Google takes for a known place. */
const lawFirm = (): Record<string, unknown> => ({ ...FOUND, id: "ChIJ-office", displayName: { text: "Silva & Partners" }, types: ["lawyer"],
  location: { latitude: belem.lat, longitude: belem.lng } });

test("a known place that turns out to be another one at Google gets no guide, and isn't shown again", options, async () => {
  const { uid, token } = await newGuest();
  articles = [...BELEM.slice(0, 3), article(20, "House of Beaks", "Historic house in Lisbon, Portugal", 100),
    article(30, "Stable of Beaks", "Historic building in Lisbon, Portugal", 110)]; // with the same ID, so it's the same pin
  idsAtGoogle["House of Beaks"] = idsAtGoogle["Stable of Beaks"] = "ChIJ-office";
  const near = async () => (await call("/knownPlaces", { ...belem, radius: 1_500 }, token)).json.places.map((p: any) => p.name);
  assert.deepEqual(await near(), ["Belém Tower", "Jerónimos Monastery", "House of Beaks"]);
  PLACES["ChIJ-office"] = lawFirm();
  const fromApp = { place_id: "ChIJ-office", name: "House of Beaks", lat: belem.lat, lng: belem.lng };
  const { status, json } = await call("/getPlaceContent", fromApp, token);
  assert.deepEqual([status, json.error], [404, "unknown_place"]);
  await eventually(async () => assert.deepEqual((await user(uid).get()).get("usedDays"), [])); // the day is given back
  assert.equal(await monthOf(uid), undefined);
  assert.deepEqual(await near(), ["Belém Tower", "Jerónimos Monastery"]);

  // A phone still shows it, and someone else's, too. After three months Google says the same again.
  whileClaudeAnswers = async () => undefined;
  const statuses = async () => Promise.all([token, (await newGuest()).token].map(async (theirs) => (await call("/getPlaceContent", fromApp, theirs)).status));
  assert.deepEqual(await statuses(), [404, 404]);
  await daysPass(91);
  google = [];
  assert.deepEqual(await near(), ["Belém Tower", "Jerónimos Monastery"]);
  assert.equal(google.length, 8);
  assert.deepEqual(await statuses(), [404, 404]);

  // After three more it has the right one. The office still isn't the house.
  idsAtGoogle["House of Beaks"] = "ChIJ-the-right-one";
  await daysPass(91);
  assert.deepEqual(await near(), ["Belém Tower", "Jerónimos Monastery", "House of Beaks"]);
  assert.deepEqual(await statuses(), [404, 404]);
  // Nor is it once the house isn't among the best-known places any more.
  articles = BELEM.slice(0, 3);
  await daysPass(91);
  assert.deepEqual(await near(), ["Belém Tower", "Jerónimos Monastery"]);
  assert.deepEqual(await statuses(), [404, 404]);
  assert.deepEqual(await all("places"), []);
  whileClaudeAnswers = undefined;

  // The same office under its own name is a place like any other. Without Claude it only fails later.
  assert.notEqual((await call("/getPlaceContent", { ...fromApp, name: "Silva & Partners" }, token)).json.error, "unknown_place");
  // And someone who makes up a name for a place can't take it off the map.
  const madeUp = { place_id: "ChIJ-tower", name: "Zzz", lat: 40, lng: 5 };
  assert.notEqual((await call("/getPlaceContent", madeUp, token)).json.error, "unknown_place");
  assert.deepEqual(await near(), ["Belém Tower", "Jerónimos Monastery"]);
});

test("a known place in someone's list may still have the ID of another one, which nobody has noticed", options, async () => {
  const { token } = await newGuest();
  articles = [...BELEM.slice(0, 3), article(20, "House of Beaks", "Historic house in Lisbon, Portugal", 100)];
  idsAtGoogle["House of Beaks"] = "ChIJ-office";
  PLACES["ChIJ-office"] = lawFirm();
  const near = async () => (await call("/knownPlaces", { ...belem, radius: 1_500 }, token)).json.places;
  const { id: place_id, name, lat, lng } = (await near()).find((p: any) => p.name === "House of Beaks");
  assert.equal(place_id, "ChIJ-office");
  idsAtGoogle["House of Beaks"] = "ChIJ-house";
  await daysPass(91);
  assert.equal((await near()).find((p: any) => p.name === "House of Beaks").id, "ChIJ-house");

  const { status, json } = await call("/getPlaceContent", { place_id, name, lat, lng }, token);
  assert.deepEqual([status, json.error], [404, "unknown_place"]);
  assert.equal((await near()).length, 3, "the house with its own ID stays");
  const elsewhere = { place_id, name, lat: lat - 0.02, lng }; // two kilometers away, but in the same square
  assert.notEqual((await call("/getPlaceContent", elsewhere, token)).json.error, "unknown_place", "another place can have that name too");
});

test("two known places can have the same wrong ID, and both go off the map", options, async () => {
  const { token } = await newGuest();
  tornDown = null; // Wikipedia doesn't say what's gone, and that makes no difference here
  articles = [...BELEM.slice(0, 2), article(20, "House of Beaks", "Historic house in Lisbon, Portugal", 100),
    article(30, "Stable of Beaks", "Historic building in Lisbon, Portugal", 900)];
  idsAtGoogle["House of Beaks"] = idsAtGoogle["Stable of Beaks"] = "ChIJ-office";
  PLACES["ChIJ-office"] = lawFirm();
  const near = async (radius: number) => (await call("/knownPlaces", { ...belem, radius }, token)).json.places;
  const tap = async ({ id: place_id, name, lat, lng }: any) => (await call("/getPlaceContent", { place_id, name, lat, lng }, token)).status;
  const [tower, house] = await near(300);
  assert.deepEqual([house.name, await tap(house)], ["House of Beaks", 404]);
  const [, stable] = await near(1_500); // Google is asked about this one only now
  assert.deepEqual([stable.name, await tap(stable)], ["Stable of Beaks", 404]);
  assert.deepEqual((await near(1_500)).map((p: any) => p.name), [tower.name]);
});

test("a known place keeps its guide when a neighbor has the same ID by mistake, and the neighbor goes off the map", options, async () => {
  const { token } = await newGuest();
  articles = [...BELEM.slice(0, 2), article(20, "Champalimaud Garden", "Garden in Lisbon, Portugal", 300),
    article(30, "House of Beaks", "Historic house in Lisbon, Portugal", 700)];
  idsAtGoogle["Champalimaud Garden"] = idsAtGoogle["House of Beaks"] = "ChIJ-office";
  // Nearer to the garden, and a garden's pin can be anywhere in it.
  PLACES["ChIJ-office"] = { ...FOUND, displayName: { text: "Jardim Vasco" }, types: ["park"], location: { latitude: belem.lat + 480 / 111_320, longitude: belem.lng } };
  const near = async () => (await call("/knownPlaces", { ...belem, radius: 1_500 }, token)).json.places;
  const [, { id: place_id, name, lat, lng }, ...others] = await near();
  assert.deepEqual([name, others], ["Champalimaud Garden", []]);
  const isOpened = async (from: object) =>
    !["unknown_place", "places_unavailable"].includes((await call("/getPlaceContent", { place_id, ...from }, token)).json.error);
  const wrong = async () => (await savedSquare()).find(({ places }) => places.length).wrong;
  const bySearch = { name: "Jardim Vasco", lat: lat + 180 / 111_320, lng }; // which has Google's name
  alsoCalled = null;
  assert.ok(await isOpened(bySearch), "that Wikipedia doesn't say what else the house is called doesn't matter to the garden");
  assert.equal(await wrong(), undefined);
  alsoCalled = {};
  for (const from of [bySearch, { name, lat, lng }]) {
    assert.ok(await isOpened(from));
    assert.deepEqual(await wrong(), { 530: "ChIJ-office" }, "only the house doesn't have that ID");
  }
  assert.equal((await near()).length, 2);
});

test("another name at Google is fine when Wikipedia has it too, and without an answer nothing is settled", options, async () => {
  const { token } = await newGuest();
  articles = [...BELEM.slice(0, 2), article(20, "Old Town Hall", "Historic building in Lisbon, Portugal", 100)];
  idsAtGoogle["Old Town Hall"] = "ChIJ-office";
  PLACES["ChIJ-office"] = { ...FOUND, displayName: { text: "Paços do Concelho" }, location: { latitude: belem.lat + 400 / 111_320, longitude: belem.lng } };
  const near = async () => (await call("/knownPlaces", { ...belem, radius: 1_500 }, token)).json.places;
  const [, { id: place_id, name, lat, lng }] = await near();
  const tap = async () => (await call("/getPlaceContent", { place_id, name, lat, lng }, token)).json.error;
  alsoCalled = null;
  assert.equal(await tap(), "places_unavailable", "so that the app offers to try again");
  assert.equal((await near()).length, 2);
  for (const names of [["Altes Rathaus", "Paços do Concelho (Belém)"], ["Paços do Concelho", "City hall"]]) {
    alsoCalled = { 520: names };
    assert.ok(!["unknown_place", "places_unavailable"].includes(await tap()));
  }
  alsoCalled = { 520: ["Altes Rathaus"] };
  assert.equal(await tap(), "unknown_place");
  assert.equal((await near()).length, 1);
});

test("Walk mode finds sights for free and asks Google about food, and doesn't record who asked or where", options, async () => {
  await db.collection("places").doc("ChIJ-tower").set({ notification_blurb: "It once stood in the river.", richness_score: 91, history: "Long" });
  articles = BELEM.slice(0, 3);
  Object.assign(FOUND, { id: "ChIJ-cafe", displayName: { text: "Café" }, types: ["cafe"], primaryTypeDisplayName: { text: "Café" } });
  const { uid, token } = await newGuest();
  assert.equal((await call("/walkNearby", { ...belem, interests: [] }, token)).status, 400);
  const walk = async (...interests: string[]) => (await call("/walkNearby", { ...belem, interests }, token)).json;

  const { places } = await walk("sightseeing", "museums");
  const unknown = { rating: null, rating_count: null, open_now: null, opens_at: null, closes_at: null, notify_worthy: null };
  assert.deepEqual(places, [
    { ...unknown, place_id: "ChIJ-tower", name: "Belém Tower", lat: 38.6916, lng: -9.216, types: ["historical_landmark"], type_label: "Fortified tower",
      blurb: "It once stood in the river.", richness: 91 },
    { ...unknown, place_id: "ChIJ-monastery", name: "Jerónimos Monastery", lat: belem.lat + 700 / 111_320, lng: -9.216, types: ["church"], type_label: "Monastery",
      blurb: null, richness: 64 },
  ]);
  assert.deepEqual([await all("usage_events"), await monthOf(uid)], [[], undefined]);

  assert.deepEqual((await walk("sightseeing", "food")).places.map((p: any) => [p.name, p.rating]), [["Belém Tower", null], ["Jerónimos Monastery", null], ["Café", 4.6]]);
  assert.deepEqual((await walk("coffee")).places.map((p: any) => p.name), ["Café"]);
  assert.deepEqual((await all("usage_events")).map((e) => [e.operation, e.model]), Array(2).fill(["walk_nearby", "places-nearby-enterprise"]));
  assert.deepEqual((await callsOf(uid).get()).data(), { [today]: { known_places: 2, walk_nearby: 2 } });
  assert.doesNotMatch(await tracesInWords() + JSON.stringify(await all("usage_events")), new RegExp(`${uid}|38\\.69|ChIJ-tower`));

  // Without tokens there are still the sights.
  await hasUsed(uid, 50, 250);
  assert.deepEqual((await walk("sightseeing", "food")).places.map((p: any) => p.name), ["Belém Tower", "Jerónimos Monastery"]);
  assert.equal((await walk("food")).error, "monthly_limit_reached");
});

test("each kind of lookup asks Google the right question and is billed as what it is", options, async () => {
  const { token } = await newGuest();
  const at = { lat: 38.71234, lng: -9.14321 };
  const tower = { id: "ChIJ-tower", name: "Belém Tower", lat: 38.69, lng: -9.21, types: ["historical_landmark"], typeLabel: "Landmark" };
  const circle = (radius: number) => ({ circle: { center: { latitude: 38.712, longitude: -9.143 }, radius } });

  const pins = await call("/mapPins", { ...at, radius: 900, interest: "museums" }, token);
  assert.deepEqual(pins.json, { places: [{ ...tower, address: null, rating: null, ratingCount: null }] });
  const popular = await call("/popularPlaces", { ...at, interest: "food" }, token);
  assert.deepEqual(popular.json, { places: [{ ...tower, address: null, rating: 4.6, ratingCount: 90_000 }] });
  const found = await call("/searchPlaces", { query: "belem", ...at }, token);
  assert.deepEqual(found.json, { places: [{ ...tower, address: "Av. Brasília, Lisbon", rating: null, ratingCount: null }] });
  const to = { lat: 38.6916, lng: -9.216 };
  const route = await call("/transitRoute", { from: at, to }, token);
  assert.deepEqual(route.json, { minutes: 25, polyline: "abc", lines: ["15E"] });

  assert.deepEqual(google.map((g) => g.path),
    ["/v1/places:searchNearby", "/v1/places:searchNearby", "/v1/places:searchText", "/directions/v2:computeRoutes"]);
  const [asked, best, text, transit] = google.map((g) => g.body);
  assert.deepEqual([asked.locationRestriction, asked.rankPreference, asked.includedTypes.includes("museum")], [circle(900), "POPULARITY", true]);
  assert.deepEqual([best.locationRestriction, best.rankPreference], [circle(4000), "POPULARITY"]);
  assert.deepEqual(text, { textQuery: "belem", locationBias: circle(20_000) });
  const point = (p: { lat: number; lng: number }) => ({ location: { latLng: { latitude: p.lat, longitude: p.lng } } });
  assert.deepEqual(transit, { origin: point(at), destination: point(to), travelMode: "TRANSIT" });

  const rows = (await all("usage_events")).map((e) => `${e.operation} ${e.model} ${e.costUsd}`).sort();
  assert.deepEqual(rows, [
    "map_pins places-nearby-pro 0.032", "place_search places-text-search-pro 0.032",
    "popular_places places-nearby-enterprise 0.035", "transit_route routes-essentials 0.005",
  ]);
});

test("a call nobody can answer is still a clean one", options, async () => {
  const { token } = await newGuest();
  ROUTE.duration = undefined;
  const line = ROUTE["polyline.encodedPolyline"];
  ROUTE["polyline.encodedPolyline"] = undefined;
  const { status, json } = await call("/transitRoute", { from: lisbon, to: { lat: 0, lng: 0 } }, token);
  Object.assign(ROUTE, { duration: "1500s", "polyline.encodedPolyline": line });
  assert.deepEqual([status, json.error], [404, "no_route"]);
  assert.equal((await call("/nowhere", {}, token)).status, 404);
  assert.equal((await call("/mapPins/", lisbon, token)).status, 200);
});

test("past the daily cap, a person is refused and stops costing anything", options, async () => {
  const { uid, token } = await newGuest();
  await callsOf(uid).set({ "2026-01-01": { map_pins: 9 }, [today]: { map_pins: 249 } });
  assert.equal((await call("/mapPins", lisbon, token)).status, 200);
  assert.deepEqual((await callsOf(uid).get()).data(), { [today]: { map_pins: 250 } }); // old days are cleared out
  assert.deepEqual([(await call("/mapPins", lisbon, token)).status, google.length], [429, 2]);
  assert.deepEqual([(await call("/mapPins", lisbon, token)).json.error, google.length], ["daily_cap_reached", 2]);
  assert.equal((await call("/searchPlaces", { query: "x" }, token)).status, 200); // that has a cap of its own
});

test("calls made at the same moment are all counted, and don't wait for each other", options, async (t) => {
  const { uid, token } = await newGuest();
  t.mock.method(db, "runTransaction", async () => { throw new Error("they would, in a transaction"); });
  const rows = await Promise.all(Array.from({ length: 12 }, () => call("/popularPlaces", { ...lisbon, interest: "food" }, token)));
  assert.deepEqual(rows.map((r) => r.status), Array(12).fill(200));
  assert.deepEqual((await callsOf(uid).get()).data(), { [today]: { popular_places: 12 } });
});

test("reports are counted exactly, so nobody can fill the day's totals", options, async () => {
  const { token } = await newGuest();
  const report = () => call("/walkReport", { sessions: 1, minutes_on: 30, settings: { distance: "near" } }, token);
  const statuses = (await Promise.all(Array.from({ length: 9 }, report))).map((r) => r.status).sort();
  assert.deepEqual(statuses, [200, 200, 200, 200, 200, 200, 429, 429, 429]);
  const [day] = await all("alert_stats");
  assert.deepEqual([day.sessions, day.usersOn], [6, 1]);
});

test("a script is slowed down within a minute", options, async () => {
  const { token } = await newGuest();
  const ask = () => call("/walkHighlights", { place_ids: [guide.place_id] }, token);
  const statuses = (await Promise.all(Array.from({ length: 41 }, ask))).map((r) => r.status);
  assert.deepEqual([statuses.filter((s) => s === 200).length, statuses.filter((s) => s === 429).length], [40, 1]);
  assert.equal((await ask()).json.error, "rate_limited");
});

test("one network can't use up the day's money, however many accounts it makes", options, async () => {
  process.env.GOOGLE_DAILY_USD = "0.32"; // half of it is five map searches
  const from = (ip: string) => async () => {
    const { token } = await newGuest();
    return (await call("/mapPins", lisbon, token, { "X-Forwarded-For": `1.2.3.4, ${ip}` })).json.error ?? "fine";
  };
  const one = from("203.0.113.9");
  assert.deepEqual([await one(), await one(), await one(), await one(), await one(), await one()], [...Array(5).fill("fine"), "network_limit"]);
  assert.equal(await from("203.0.113.10")(), "fine");
  assert.doesNotMatch(JSON.stringify(await all("traces")), /203\.0\.113/);
});

test("requests that can't show they come from the real app get half of the money", options, async () => {
  const { token } = await newGuest();
  const ask = async (headers = {}) => (await call("/mapPins", lisbon, token, headers)).json.error ?? "fine";
  await spent({ ...FREE_CALLS_GONE, days: { [today.slice(8)]: { google: 10 } } });
  assert.deepEqual([await ask(), await ask({ "X-Firebase-AppCheck": "copied" })], ["budget_reached", "budget_reached"]);
  assert.equal(await ask({ "X-Firebase-AppCheck": "real-app" }), "fine");
});

test("the month has a ceiling too", options, async () => {
  const { token } = await newGuest();
  await spent({ total: { google: 200, ai: 200 } });
  const { status, json } = await call("/mapPins", lisbon, token, { "X-Firebase-AppCheck": "real-app" });
  assert.deepEqual([status, json.error, /this month/.test(json.message)], [503, "budget_reached", true]);
  assert.equal((await call("/streamPlaceContent", guide, token)).status, 503);
});

test("map searches that start at the same moment don't all fit under the same last dollar, and one that fails costs nothing", options, async () => {
  process.env.GOOGLE_DAILY_USD = "0.32"; // half of it is five searches at 0.032
  await spent(FREE_CALLS_GONE);
  const { token } = await newGuest();
  const spentToday = async () => (await budget.budgetStatus()).google.day.spentUsd;
  googleIsDown = true;
  assert.equal((await call("/mapPins", lisbon, token)).json.error, "places_unavailable");
  await eventually(async () => assert.equal(await spentToday(), 0));

  googleIsDown = false;
  google = [];
  const answers = await Promise.all(Array.from({ length: 30 }, () => call("/mapPins", lisbon, token)));
  assert.deepEqual([answers.filter((a) => a.status === 200).length, google.length], [5, 5]);
  await eventually(async () => assert.equal(await spentToday(), 0.16));
});

test("nobody pays for a guide to a place that doesn't exist, or for one they may not have", options, async () => {
  const { uid, token } = await newGuest();
  const madeUp = { place_id: "ChIJ_made_up_place", name: "Atlantis" };
  const { status, json } = await call("/getPlaceContent", madeUp, token);
  assert.deepEqual([status, json.error, google.length], [404, "unknown_place", 1]);
  assert.deepEqual((await call("/streamPlaceContent", madeUp, token)).status, 404);
  assert.deepEqual((await user(uid).get()).get("usedDays"), []); // no guide, so no free day either

  await user(uid).set({ usedDays: ["1", "2", "3", "4", "5"] });
  assert.equal((await call("/getPlaceContent", madeUp, token)).json.error, "free_limit_reached");
  assert.equal((await call("/itineraryChat", { messages: [{ role: "user", content: "hi" }] }, token)).status, 402);
  assert.equal(google.length, 2);
  assert.deepEqual([(await all("usage_events")).length, (await budget.budgetStatus()).ai.day.spentUsd], [0, 0]);
});

test("a guide that fails gives its free day back, unless something else was opened that day", options, async () => {
  const { consume } = await import("./metering");
  const { uid } = await newGuest();
  const open = async () => {
    const admission = consume(uid, { tzOffsetMinutes: 0, isCacheMiss: true });
    await admission.recorded;
    return admission;
  };
  const daysUsed = async () => (await user(uid).get()).get("usedDays");
  await (await open()).giveBackDay();
  assert.deepEqual(await daysUsed(), []);
  assert.equal((await user(uid).get()).get("dailyGenerations").count, 1); // it did cost us something

  const [failed, other] = [await open(), await open()];
  await failed.giveBackDay();
  await other.giveBackDay(); // found the day already started
  assert.deepEqual(await daysUsed(), [today]);
});

for (const [what, route, question, ending] of [
  ["a new guide", "/streamPlaceContent", tower, /"type":"complete"/],
  ["a trip plan", "/itineraryChat", { messages: [{ role: "user", content: "hi" }] }, /"type":"done"/],
] as const) {
  test(`the reply to ${what} begins before the first words, so the app knows that its connection works`, options, async () => {
    const { token } = await newGuest();
    let answer!: () => void, hasAnswered = false;
    const words = new Promise<void>((resolve) => { answer = resolve; });
    whileClaudeAnswers = async () => { await words; hasAnswered = true; };
    claudeSays = TOWER_TEXT;
    const giveUp = setTimeout(answer, 5_000);

    const reply = await realFetch(base + route, {
      method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` }, body: JSON.stringify(question),
    });
    const pieces = reply.body!.pipeThrough(new TextDecoderStream()).getReader();
    const { value: first } = await pieces.read();
    assert.deepEqual([reply.status, reply.headers.get("content-type"), first, hasAnswered], [200, "text/event-stream", ": started\n\n", false]);
    clearTimeout(giveUp);
    answer();
    let rest = "";
    for (let piece = await pieces.read(); !piece.done; piece = await pieces.read()) rest += piece.value;
    assert.match(rest, ending);
    await allSaved();
  });
}

test("a new guide takes tokens. Opening it again takes none, and what it would have cost is written down", options, async () => {
  await withStorage();
  whileClaudeAnswers = async () => undefined;
  claudeSays = TOWER_TEXT;
  const [ana, ben] = [await newGuest(), await newGuest()];
  assert.match((await call("/streamPlaceContent", tower, ana.token)).text, /"source":"generated"/);
  // Google's first thousand details a month are free, so they aren't in it.
  const cost = (await all("usage_events")).filter((e) => e.provider !== "google").reduce((sum, e) => sum + e.costUsd, 0);
  const { updatedAt, ...hers } = (await monthOf(ana.uid))!;
  assert.ok(updatedAt);
  const use = { new: 1, saved: 0, tokens: 38, costUsd: hers.costUsd, savedUsd: 0 };
  assert.deepEqual(hers, {
    uid: ana.uid, month: today.slice(0, 7), tokens: 38, costUsd: hers.costUsd, savedUsd: 0, days: { [today]: 38 }, actions: { famous_guide: use },
  });
  assert.ok(cost > 0 && Math.abs(hers.costUsd! - cost) < 1e-6, `${hers.costUsd} and ${cost}`);
  const { expiresAt, ...purse } = (await purseOf(ana.uid))!;
  assert.deepEqual(purse, { owner: ana.uid, tokens: 38, costUsd: hers.costUsd, holds: {}, actions: { famous_guide: { times: 1, tokens: 38 } } });
  assert.ok(expiresAt!.toMillis() > Date.now() + 35 * DAY_MS);

  for (const route of ["/streamPlaceContent", "/getPlaceContent"]) assert.match((await call(route, tower, ben.token)).text, /"source":"cache"/);
  const his = (await monthOf(ben.uid))!;
  assert.deepEqual([his.tokens, his.costUsd, his.savedUsd, his.days, his.updatedAt], [0, 0, 0.76, undefined, undefined]);
  assert.deepEqual(his.actions, { famous_guide: { new: 0, saved: 2, tokens: 0, costUsd: 0, savedUsd: 0.76 } });
  assert.equal((await all("token_purses")).length, 1);
});

test("a guide with a text from a batch only takes the tokens for its voice", options, async (t) => {
  await withStorage();
  const noInternet = globalThis.fetch;
  t.after(() => { globalThis.fetch = noInternet; });
  globalThis.fetch = (async (url: string, init?: RequestInit) => {
    const { hostname, pathname, searchParams } = new URL(url);
    if (hostname !== "en.wikipedia.org") return noInternet(url, init);
    if (pathname.includes("/media-list/")) return Response.json({ items: [] });
    if (searchParams.get("generator") === "geosearch" || searchParams.get("list") === "geosearch" || searchParams.has("titles") || searchParams.has("gsrsearch")) {
      return Response.json({ query: { pages: [{ pageid: 1, index: 1, title: "Belém Tower", extract: "A tower in Lisbon.", fullurl: "https://en.wikipedia.org/wiki/Bel%C3%A9m_Tower", coordinates: [{ lat: 38.69, lon: -9.21 }] }] } });
    }
    return Response.json({ query: { pages: [] } });
  }) as typeof fetch;
  await db.collection("prepared_guides").doc(encodeURIComponent("Belém_Tower")).set({ title: "Belém Tower", reply: TOWER_TEXT, pages: [], model: "claude-sonnet-5-6", promptVersion: "4.4.1" });
  const { uid, token } = await newGuest();
  assert.match((await call("/streamPlaceContent", { ...tower, lat: 38.69, lng: -9.21 }, token)).text, /"source":"generated"/);
  const { tokens, actions } = (await monthOf(uid))!;
  assert.deepEqual([tokens, Object.keys(actions!)], [29, ["famous_ready_guide"]]);
});

test("a guide whose recording fails only takes the tokens for its text", options, async () => {
  await withStorage();
  whileClaudeAnswers = async () => undefined;
  claudeSays = TOWER_TEXT;
  elevenLabsIsDown = true;
  const { uid, token } = await newGuest();
  assert.match((await call("/streamPlaceContent", tower, token)).text, /"source":"generated"/);
  const { tokens, actions } = (await monthOf(uid))!;
  assert.deepEqual([tokens, actions!.famous_guide!.new], [11, 1]);
});

test("a trip plan takes a token, and one that fails takes none", options, async () => {
  const { uid, token } = await newGuest();
  const plan = () => call("/itineraryChat", { messages: [{ role: "user", content: "hi" }] }, token);
  assert.match((await plan()).text, /"type":"error"/); // Claude can't be reached
  assert.deepEqual([await monthOf(uid), (await purseOf(uid))!.tokens, (await purseOf(uid))!.holds], [undefined, 0, {}]);
  whileClaudeAnswers = async () => undefined;
  assert.match((await plan()).text, /"type":"done"/);
  assert.equal((await monthOf(uid))!.actions!.trip_plan!.new, 1);
  assert.deepEqual([(await purseOf(uid))!.tokens, (await purseOf(uid))!.holds], [1, {}]);
});

test("a guide that fails takes no tokens, but what it cost us by then counts", options, async () => {
  await spent({ calls: { "places-details-enterprise": 1_000 } }); // so Google's details have to be paid
  const { uid, token } = await newGuest();
  assert.match((await call("/streamPlaceContent", tower, token)).text, /"type":"error"/);
  const [{ tokens, actions }, purse] = [(await monthOf(uid))!, (await purseOf(uid))!];
  assert.deepEqual([tokens, actions], [0, { famous_guide: { new: 0, saved: 0, tokens: 0, costUsd: 0.02, savedUsd: 0 } }]);
  assert.deepEqual([purse.tokens, purse.costUsd, purse.holds, purse.actions], [0, 0.02, {}, undefined]);
});

/** Asks for a guide and reads the reply bit by bit. */
async function read({ token }: { token: string }, place: object = tower) {
  const connection = new AbortController();
  const reply = await realFetch(`${base}/streamPlaceContent`, {
    method: "POST", signal: connection.signal,
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` }, body: JSON.stringify(place),
  });
  const pieces = reply.body!.pipeThrough(new TextDecoderStream()).getReader();
  const events: any[] = [];
  let begun = "", isOver = false;
  const more = async () => {
    const { value = "", done } = await pieces.read();
    isOver = done;
    const parts = (begun + value).split("\n\n");
    begun = parts.pop()!;
    events.push(...parts.filter((part) => part.startsWith("data: ")).map((part) => JSON.parse(part.slice(6))));
  };
  return {
    /** The first event that is like this. */
    async until(isIt: (event: any) => boolean) {
      while (!events.some(isIt)) { assert.ok(!isOver, "the reply is over"); await more(); }
      return events.find(isIt);
    },
    async last() { while (!isOver) await more(); return events.at(-1); },
    hangUp: () => connection.abort(),
  };
}
const hasIntro = ({ content }: any) => content?.tour_guide_intro === "Ships passed here.";
const hasAllText = ({ type }: any) => type === "complete";
/** Something to wait for until the test ends it, which it can also do with an error. */
function pause(): [over: Promise<void>, end: (err?: Error) => void] {
  let end!: (err?: Error) => void;
  const over = new Promise<void>((resolve, reject) => { end = (err) => (err ? reject(err) : resolve()); });
  over.catch(() => undefined);
  endPauses.push(end);
  return [over, end];
}
/** Claude writes the beginning at once, and the rest when the test calls what this returns. */
function claudeThinks() {
  const [thought, goOn] = pause();
  claudeSays = TOWER_TEXT;
  whileClaudeAnswers = async (question) => { if (question.includes("Ships passed here.")) await thought; };
  return goOn;
}

test("a new guide is written once for everyone who asks for it meanwhile, and only one of them pays", options, async () => {
  await withStorage();
  const goOn = claudeThinks();
  const guests = [await newGuest(), await newGuest(), await newGuest(), await newGuest()];
  const [, , late, old] = guests;
  await hasUsed(late.uid, 50, 250); // all of them, but this takes none
  const [bothAsked, letIn] = pause();
  let asked = 0;
  whileLettingIn = async () => { if (++asked === 2) letIn(); await bothAsked; };
  const friends = await Promise.all(guests.slice(0, 2).map((guest) => read(guest))); // let in at the same moment, each as the first one
  await Promise.all(friends.map((friend) => friend.until(hasIntro)));
  const readers = [...friends, await read(late)];
  await readers[2].until(hasIntro); // what came before
  const [isDone, letOldIn] = pause();
  whileLettingIn = () => isDone;
  const inOnePiece = call("/getPlaceContent", tower, old.token);
  await eventually(async () => assert.ok((await user(old.uid).get()).get("usedDays")));
  goOn();
  const [{ content }, ...others] = await Promise.all(readers.map((reader) => reader.last()));
  assert.equal(content.history, "It is old.");
  assert.match(content.audio_url, /\.mp3$/);
  for (const other of others) assert.deepEqual(other.content, content);
  letOldIn(); // to read along, but by now the guide is done
  assert.deepEqual((await inOnePiece).json, { source: "generated", content });

  assert.deepEqual([google.length, new Set(spoken).size], [1, spoken.length]);
  const [payer, ...more] = new Set((await all("usage_events")).map((row) => row.uid));
  assert.deepEqual([guests.slice(0, 2).some(({ uid }) => uid === payer), more], [true, []]);
  for (const { uid } of guests) {
    const [{ tokens, savedUsd }, { tokens: used = 0, holds = {} } = {}] = [(await monthOf(uid))!, await purseOf(uid)];
    assert.deepEqual([tokens, savedUsd, used, holds], uid === payer ? [38, 0, 38, {}] : [0, 0.38, uid === late.uid ? 50 : 0, {}]);
    assert.deepEqual((await user(uid).get()).get("usedDays"), [today]); // as with any other guide
  }
  assert.deepEqual((await all("traces")).map((trace) => trace.cache).sort(), ["along", "along", "along", "miss"]);
});

test("a phone that loses its connection and asks again gets all of its guide, and pays once", options, async (t) => {
  await withStorage();
  const noInternet = globalThis.fetch;
  t.after(() => { globalThis.fetch = noInternet; });
  globalThis.fetch = (async (url: string, init?: RequestInit) => {
    const { hostname } = new URL(url);
    if (hostname === "en.wikipedia.org") return Response.json({ query: { pages: [] } });
    if (hostname !== "commons.wikimedia.org") return noInternet(url, init);
    const imageinfo = [{ url: "https://example.com/tower.jpg", width: 2000, height: 1500, mime: "image/jpeg" }];
    return Response.json({ query: { pages: [{ title: "File:Belém Tower.jpg", imageinfo }] } });
  }) as typeof fetch;
  const goOn = claudeThinks();
  const guest = await newGuest();
  const lost = await read(guest);
  await lost.until(hasIntro);
  lost.hangUp();
  const again = await read(guest);
  await again.until(hasIntro);
  await again.until(({ type, audio_intro_ms }) => type === "audio" && audio_intro_ms > 0); // while Claude is still thinking
  await again.until(({ type, photos }) => type === "photos" && photos.length === 1);
  goOn();
  const { content } = await again.last();
  assert.deepEqual([content.history, Boolean(content.audio_url)], ["It is old.", true]);
  await allSaved();
  assert.equal(new Set((await all("usage_events")).map((row) => row.requestId)).size, 1);
  const [{ tokens, holds }, { actions }] = [(await purseOf(guest.uid))!, (await monthOf(guest.uid))!];
  assert.deepEqual([tokens, holds, actions!.famous_guide!.new, actions!.famous_guide!.saved], [38, {}, 1, 1]);
});

test("someone who reads along is counted before their reply is over, and gets their guide also when that fails", options, async () => {
  const goOn = claudeThinks(), [counted, fail] = pause();
  const first = await read(await newGuest());
  await first.until(hasIntro);
  whileCounting = () => counted;
  const second = await read(await newGuest());
  goOn();
  await first.last();
  const last = second.last();
  const aMoment = new Promise((resolve) => setTimeout(resolve, 200));
  assert.equal(await Promise.race([last, aMoment]), undefined); // once it's over, Google may freeze the server
  fail(new Error("the database is busy"));
  assert.equal((await last).content.history, "It is old.");
});

test("when a guide breaks off, everyone who reads it hears so and gets the free day back, and the next one starts anew", options, async () => {
  const goOn = claudeThinks(), [spoken, goOnToo] = pause();
  whileSpeaking = () => spoken;
  const [ana, ben, cleo] = [await newGuest(), await newGuest(), await newGuest()];
  const readers = [await read(ana)];
  await readers[0].until(hasIntro);
  readers.push(await read(ben));
  goOn(new Error("Claude can't go on"));
  await eventually(async () => assert.ok(!beingWritten(tower.place_id, false))); // though it's still being spoken
  whileClaudeAnswers = async () => undefined;
  const next = await read(cleo);
  await next.until(hasAllText);
  goOnToo();
  for (const reader of readers) assert.deepEqual(await reader.last(), { type: "error" });
  assert.ok((await next.last()).content.summary);
  await allSaved();
  for (const { uid } of [ana, ben]) assert.deepEqual((await user(uid).get()).get("usedDays"), []);
  assert.deepEqual([(await monthOf(ana.uid))!.tokens, await monthOf(ben.uid)], [0, undefined]);
});

test("a guide that's written from what an app said is only for that app", options, async () => {
  const [asked, giveUp] = pause();
  whileGoogleAnswers = () => asked;
  googleIsDown = true;
  const goOn = claudeThinks();
  const names = ["Ana's tower", "Ben's tower", "Cleo's tower"];
  const guests = [await newGuest(), await newGuest(), await newGuest()];
  const open = (i: number) => read(guests[i], { ...tower, name: names[i] });
  const first = open(0);
  await eventually(async () => assert.equal(google.length, 1));
  const second = open(1); // Google hasn't answered, so this one may need a guide of its own, and has to be let in for that
  await eventually(async () => assert.ok((await purseOf(guests[1].uid))!.holds));
  giveUp();
  const readers = [await first, await second];
  await readers[0].until(hasIntro);
  readers.push(await open(2));
  goOn();
  assert.deepEqual((await Promise.all(readers.map((reader) => reader.last()))).map(({ content }) => content.name), names);
  assert.deepEqual(await all("places"), []);
});

test("someone who comes when only the recording is missing gets the text at once, and then the recording", options, async () => {
  await withStorage();
  const [spoken, goOn] = pause();
  whileSpeaking = () => spoken;
  claudeSays = TOWER_TEXT;
  whileClaudeAnswers = async () => undefined;
  const [ana, ben, cleo, dan] = [await newGuest(), await newGuest(), await newGuest(), await newGuest()];
  const first = await read(ana);
  await first.until(hasAllText);
  await eventually(async () => assert.equal((await all("places")).length, 1));
  const [second, third] = [await read(ben), await read(dan)];
  for (const reader of [second, third]) assert.equal((await reader.until(hasAllText)).content.audio_url, null);
  const { source, content } = (await call("/getPlaceContent", tower, cleo.token)).json; // a reply in one piece doesn't wait for the recording
  assert.deepEqual([source, content.audio_url], ["cache", null]);
  await db.recursiveDelete(user(ben.uid)); // and this account is deleted meanwhile
  goOn();
  const { content: hers } = await first.last();
  assert.match(hers.audio_url, /\.mp3$/);
  for (const reader of [second, third]) assert.deepEqual((await reader.last()).content, hers);
  await allSaved();
  assert.deepEqual([(await monthOf(cleo.uid))!.savedUsd, (await monthOf(dan.uid))!.savedUsd, await monthOf(ben.uid)], [0.38, 0.38, undefined]);
  const uids = (cache: string) => all("traces").then((traces) => traces.filter((trace) => trace.cache === cache).map((trace) => trace.uid));
  assert.deepEqual([await uids("miss"), await uids("hit"), new Set(await uids("along"))], [[ana.uid], [cleo.uid], new Set(["deleted", dan.uid])]);
});

test("without tokens nothing new is made until the next month, and everything that's there still opens", options, async () => {
  const { uid, token } = await newGuest();
  await hasUsed(uid, 34, 250); // 16 are left, and a guide takes 17 at least
  const refused = await call("/streamPlaceContent", tower, token);
  assert.deepEqual([refused.status, refused.json.error, google.length], [429, "monthly_limit_reached", 0]);
  assert.match(refused.json.message, /New ones come on [A-Z][a-z]+ 1\./);
  assert.equal((await user(uid).get()).exists, false); // no free day either
  const { limitReachedAt } = (await monthOf(uid))!;
  assert.ok(limitReachedAt instanceof Timestamp);
  await call("/streamPlaceContent", tower, token);
  assert.deepEqual((await monthOf(uid))!.limitReachedAt, limitReachedAt); // it says when it was the first time

  await hasUsed(uid, 50, 250);
  for (const [path, body] of [["/itineraryChat", { messages: [{ role: "user", content: "hi" }] }], ["/mapPins", lisbon]] as const) {
    assert.equal((await call(path, body, token)).json.error, "monthly_limit_reached");
  }
  assert.equal(google.length, 0);
  await db.collection("places").doc(tower.place_id).set({ ...tower, tier: "standard", photos: [{ url: "https://example.com/a.jpg" }] });
  assert.equal((await call("/streamPlaceContent", tower, token)).status, 200);
  assert.deepEqual([(await monthOf(uid))!.savedUsd, (await purseOf(uid))!.tokens], [0.17, 50]);
});

/** With a plan, that's the day it renews. "Look it up" leaves out who asked, but not when. */
test("a trace doesn't say when someone gets new tokens, nor that the database failed when they were refused", options, async () => {
  const { uid, token } = await newGuest();
  await user(uid).set(PLUS);
  await hasUsed(uid, 400, 250);
  const plan = { messages: [{ role: "user", content: "hi" }] };
  for (const [path, body] of [["/placeEvents", { place_id: tower.place_id }], ["/streamPlaceContent", tower], ["/itineraryChat", plan]] as const) {
    assert.match((await call(path, body, token)).text, /New ones come on/);
    const traces = (await all("traces")).filter((trace) => trace.route === path);
    assert.deepEqual(traces.map((trace) => trace.errorCount), [0], path);
    assert.doesNotMatch(JSON.stringify(traces), /New ones come/);
  }
});

test("the last tokens are only given out once, and what a dead server held comes back", options, async () => {
  const { consume } = await import("./metering");
  const { Tab } = await import("./tokens");
  const { uid } = await newGuest();
  await hasUsed(uid, 30, 210, { holds: { died: { tokens: 20, until: Timestamp.fromMillis(Date.now() - 60_000) } } });
  const tabs = Array.from({ length: 5 }, () => new Tab(uid, "guide", { most: 38 }));
  const opened = await Promise.allSettled(tabs.map((tab) => consume(uid, { tzOffsetMinutes: 0, isCacheMiss: true, tab }).recorded));
  assert.deepEqual(opened.map((o) => (o.status === "fulfilled" ? "fine" : o.reason.code)).sort(), ["fine", "fine", ...Array(3).fill("monthly_limit_reached")]);
  const held = async (which?: string) => Object.values((await purseOf(uid, which))!.holds!).map((hold) => hold.tokens).sort();
  assert.deepEqual([await held(), await held("extra")], [[0, 20], [18, 22]]); // the month's go first

  tabs.filter((_, i) => opened[i].status === "fulfilled").forEach((tab) => tab.done());
  await Promise.all(tabs.map((tab) => tab.close()));
  const [month, extra] = [(await purseOf(uid))!, (await purseOf(uid, "extra"))!];
  assert.deepEqual([month.tokens, month.holds, extra.tokens, extra.holds], [47, {}, 227, {}]);
  assert.deepEqual([month.actions, extra.actions], [{ guide: { times: 2, tokens: 34 } }, undefined]);
});

test("what someone really costs counts once it's more than their tokens", options, async () => {
  const { uid, token } = await newGuest();
  await hasUsed(uid, 20, 250, { costUsd: 0.4 });
  assert.equal((await call("/streamPlaceContent", tower, token)).json.error, "monthly_limit_reached");
});

test("without a plan calls to Google always take tokens, and with one only once the month's free ones are gone", options, async () => {
  const [ana, ben] = [await newGuest(), await newGuest()];
  await user(ana.uid).set({ ...PLUS, tokenLimitUsd: 0.05 });
  await hasUsed(ana.uid, 0, 250);
  await hasUsed(ben.uid, 45, 250);
  const pins = async ({ uid, token }: { uid: string; token: string }) => {
    const { status, json } = await call("/mapPins", lisbon, token);
    return status === 200 ? (await monthOf(uid))!.actions : json.error;
  };
  const free = { saved: 0, costUsd: 0, savedUsd: 0 };
  assert.deepEqual([await pins(ana), await pins(ben)], [{ map_pins: { new: 1, tokens: 0, ...free } }, { map_pins: { new: 1, tokens: 3, ...free } }]);
  await budget.forgetTotals();
  await spent(FREE_CALLS_GONE);
  assert.deepEqual(await pins(ana), { map_pins: { ...free, new: 2, tokens: 3, costUsd: 0.032 } });
  assert.deepEqual([await pins(ana), await pins(ben), google.length], ["monthly_limit_reached", "monthly_limit_reached", 3]);
  await eventually(async () => assert.equal((await budget.budgetStatus()).google.day.spentUsd, 0.032)); // the refused ones are given back
});

test("nothing says when someone was out walking", options, async () => {
  const { uid, token } = await newGuest();
  assert.equal((await call("/walkNearby", { lat: 38.6916, lng: -9.216, interests: ["museums", "food"] }, token)).status, 200);
  assert.deepEqual(await monthOf(uid), {
    uid, month: today.slice(0, 7), tokens: 4, costUsd: 0, savedUsd: 0, actions: { walk_nearby: { new: 1, saved: 0, tokens: 4, costUsd: 0, savedUsd: 0 } },
  });
  const { expiresAt, ...purse } = (await purseOf(uid))!;
  assert.deepEqual(purse, { owner: uid, tokens: 4, costUsd: 0, actions: { walk_nearby: { times: 1, tokens: 4 } } });
  assert.match(expiresAt!.toDate().toISOString(), /T00:00:00\.000Z$/);
});

test("the app can show how many tokens are left, what they went to and what there is to buy", options, async () => {
  const { uid, token } = await newGuest();
  const fresh = await tokensOf(token);
  assert.deepEqual([fresh.used, fresh.limit, fresh.extra, fresh.used_for], [0, 50, 250, {}]);
  assert.deepEqual([fresh.prices.guide, fresh.plans["worldguide.plus.monthly"], fresh.packs["worldguide.tokens.500"]], [17, 400, 500]);
  assert.match(fresh.resets_at, /^\d{4}-\d{2}-01T00:00:00\.000Z$/);
  assert.ok(Date.parse(fresh.resets_at) > Date.now());

  await hasUsed(uid, 34, 100, { costUsd: 0.4, actions: { guide: { times: 2, tokens: 34 }, map_pins: { times: 9, tokens: 0 } } });
  const { used, extra, used_for } = await tokensOf(token);
  assert.deepEqual([used, extra, used_for], [40, 150, { guide: { times: 2, tokens: 34 } }]);
  assert.equal((await call("/tokens", {})).status, 401);
});

test("the console reads everyone's months and the prices, and can give one person another limit", options, async () => {
  const { uid, token } = await newGuest();
  const read = async (path: string, key = "test-admin-key") => (await realFetch(`${base}/adminApi${path}`, { headers: { Authorization: `Bearer ${key}` } })).json() as any;
  const month = today.slice(0, 7);
  await db.collection("token_months").doc("2026-10_old").set({ uid: "old", month: "2026-10", tokens: 20, costUsd: 0.1, savedUsd: 0 });
  await db.collection("token_months").doc("2026-11_old").set({ uid: "old", month: "2026-11", tokens: 0, costUsd: 0.11, savedUsd: 0 });
  assert.equal((await call("/mapPins", lisbon, token)).status, 200);

  const first = await read("/tokens?limit=1");
  assert.deepEqual([first.months.map((m: any) => [m.month, m.used]), first.nextCursor], [[["2026-10", 20]], "2026-10_old"]);
  const now = await read("/tokens?cursor=2026-11"); // all of November, and what came after
  for (const { months } of [now, await read(`/tokens?cursor=${first.nextCursor}`)]) {
    assert.deepEqual(months.map((m: any) => [m.month, m.uid, m.used]), [["2026-11", "old", 11], [month, uid, 3]]);
  }
  assert.equal((await read("/tokens?cursor=a/b")).error, "bad_cursor");
  assert.equal((await read("/tokens", "wrong")).error, "unauthorized");

  const prices = await read("/token-prices");
  assert.deepEqual([prices.usdPerToken, prices.startTokens], [0.01, 250]);
  assert.deepEqual(prices.actions.map((a: any) => [a.action, a.tokens, a.usd]).slice(0, 5),
    [["guide", 17, 0.17], ["famous_guide", 38, 0.38], ["ready_guide", 11, 0.11], ["famous_ready_guide", 29, 0.29], ["venue_search", 12, 0.12]]);
  assert.ok(prices.actions.every((a: any) => a.label && a.basis && a.basis.length <= 60));
  assert.deepEqual(prices.plans[1], { plan: "plus", name: "World Guide Plus", tokens: 400, usd: 4.99 });
  assert.deepEqual(prices.packs[1], { product: "worldguide.tokens.500", name: "500 tokens", tokens: 500, usd: 6.99 });

  /** Where the console says someone stands, and what the app shows them. */
  const standing = async () => {
    const { users } = await read("/users");
    const { limit, used, extra, resets_at } = await tokensOf(token);
    const { plan, ...rest } = users.find((u: any) => u.uid === uid).tokens;
    assert.deepEqual(rest, { used, limit, extra, resetsAt: resets_at });
    return [plan, used, limit, extra];
  };
  assert.deepEqual(await standing(), ["free", 3, 50, 250]);
  const set = (body: object, who = uid) => call(`/adminApi/users/${who}/token-limit`, body, "test-admin-key");
  const actor = { id: "cole" };
  assert.equal((await set({ limitUsd: 5 })).json.error, "actor_required");
  assert.deepEqual([(await set({ actor, limitUsd: -1 })).status, (await set({ actor, limitUsd: "5" })).status, (await set({ actor })).status], [400, 400, 400]);
  assert.equal((await set({ actor, limitUsd: 5 }, "nobody")).json.error, "user_not_found");
  assert.deepEqual((await set({ actor, limitUsd: 5, reason: "Tests a lot" })).json, { ok: true, limitUsd: 5, previousLimitUsd: null });
  assert.deepEqual(await standing(), ["free", 3, 500, 250]);
  assert.deepEqual((await set({ actor, limitUsd: null })).json, { ok: true, limitUsd: null, previousLimitUsd: 5 });
  assert.deepEqual([await standing(), (await user(uid).get()).get("tokenLimitUsd")], [["free", 3, 50, 250], undefined]);
  const entries = (await all("audit_log")).filter((e) => e.action === "tokens.limit").sort((a, b) => a.occurredAt.toMillis() - b.occurredAt.toMillis());
  assert.deepEqual(entries.map((e) => [e.actor.id, e.targetUid, e.details]), [
    ["cole", uid, { limitUsd: 5, previousLimitUsd: null, reason: "Tests a lot" }], ["cole", uid, { limitUsd: null, previousLimitUsd: 5, reason: null }],
  ]);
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

test("an old guide without photos gets its article's, but never those of a chain", options, async (t) => {
  let coordinates: object[] | undefined, isDown = false;
  const noInternet = globalThis.fetch;
  t.after(() => { globalThis.fetch = noInternet; });
  globalThis.fetch = (async (url: string, init?: RequestInit) => {
    const { hostname, pathname, searchParams } = new URL(url);
    if (hostname !== "en.wikipedia.org") return noInternet(url, init);
    if (isDown) return new Response("busy", { status: 503 });
    if (pathname.includes("/media-list/")) return Response.json({ items: [{ title: "File:Doughnut shop.jpg", type: "image", leadImage: true }] });
    if (searchParams.get("prop") === "coordinates") return Response.json({ query: { pages: [{ title: "Voodoo Doughnut", coordinates }] } });
    const imageinfo = [{ url: "https://example.com/shop.jpg", width: 2000, height: 1500, mime: "image/jpeg" }];
    return Response.json({ query: { pages: [{ title: "File:Doughnut shop.jpg", imageinfo }] } });
  }) as typeof fetch;

  const { token } = await newGuest();
  const place = db.collection("places").doc(guide.place_id);
  const open = async () => {
    await place.set({ name: "Voodoo Doughnut", photos: [], meta: { sources: ["https://en.wikipedia.org/wiki/Voodoo_Doughnut"] } });
    assert.equal((await call("/streamPlaceContent", guide, token)).status, 200);
    const saved = await place.get();
    return [saved.get("photos").map((p: { url: string }) => p.url), saved.get("meta.photos_check_version") !== undefined];
  };
  assert.deepEqual(await open(), [[], true]);
  coordinates = [{ lat: 45.52, lon: -122.67 }];
  assert.deepEqual(await open(), [["https://example.com/shop.jpg"], true]);
  isDown = true; // so the next visit looks again
  assert.deepEqual(await open(), [[], false]);
});

// Without that the caller would get a bare 500, or no end to the answer.
test("a refusal that is there before the limits are read is still handled", options, async () => {
  const { admit } = await import("./gate");
  const { HttpError } = await import("./auth");
  const isCacheMiss = Promise.reject(new HttpError(503, "budget_reached", "Full"));
  const req = { get: () => undefined } as unknown as Parameters<typeof admit>[0];
  await assert.rejects(admit(req, "someone", { tzOffsetMinutes: 0, isCacheMiss }).allowed, { status: 503 });
});

test("using up a ceiling is written to the audit log once", options, async () => {
  process.env.GOOGLE_DAILY_USD = "0.03";
  await spent(FREE_CALLS_GONE);
  const { token } = await newGuest();
  assert.equal((await call("/mapPins", lisbon, token)).status, 200); // $0.032: this one uses it up
  assert.equal((await call("/mapPins", lisbon, token)).json.error, "budget_reached");
  await budget.forgetTotals(); // another instance
  assert.equal((await call("/mapPins", lisbon, token)).json.error, "budget_reached");
  const entries = (await all("audit_log")).map((e) => [e.action, e.details.purse, e.details.period]);
  assert.deepEqual(entries, [["budget.reached", "google", "day"]]);
  assert.deepEqual((await budget.budgetStatus()).google,
    { day: { spentUsd: 0.032, limitUsd: 0.03 }, month: { spentUsd: 0.032, limitUsd: 200 } });
});

test("guides for places nearby come ahead of time, whole only on a day already used", options, async () => {
  const { uid, token } = await newGuest();
  await db.collection("places").doc(guide.place_id).set({
    place_id: guide.place_id, name: "Eiffel Tower", summary: "Iron lace.", history: "It was meant to stand for twenty years. ".repeat(80),
    photos: [{ url: "https://example.com/a.jpg" }], meta: { sources: ["x"], generated_at: Timestamp.now() },
  });
  const ask = () => call("/nearbyGuides", { place_ids: [guide.place_id, "ChIJ_no_guide_here"], tz_offset_minutes: 0 }, token);

  const early = await ask();
  assert.equal(early.status, 200);
  assert.deepEqual(early.json, {
    guides: [], included_until: null,
    previews: [{ place_id: guide.place_id, summary: "Iron lace.", photo: { url: "https://example.com/a.jpg" } }],
  });
  assert.equal((await user(uid).get()).get("usedDays"), undefined); // looking ahead costs no free day

  assert.equal((await call("/streamPlaceContent", guide, token)).status, 200);
  const later = await ask();
  assert.deepEqual([later.json.guides.length, later.json.previews.length], [1, 0]);
  assert.match(later.json.guides[0].history, /twenty years/);
  assert.equal(later.json.guides[0].meta, undefined);
  assert.equal(new Date(later.json.included_until).getUTCHours(), 0);
  assert.equal(later.encoding, "gzip");

  const [trace] = (await all("traces")).filter((t) => t.route === "/nearbyGuides");
  assert.equal(trace.uid, null);
  assert.doesNotMatch(JSON.stringify(trace), new RegExp(`${uid}|${guide.place_id}`));
});

test("timings from phones are stored without anything about the person, and the console can read them", options, async () => {
  const { uid, token } = await newGuest();
  const report = { app_version: "1.1.0", timings: [{ action: "tap_to_guide", ms: 9, cache: "hit" }, { action: "launch_to_pins", ms: 640, network: "wifi" }] };
  assert.equal((await call("/timings", report)).status, 401);
  assert.equal((await call("/timings", report, token)).status, 200);

  const read = async (query: string) => (await realFetch(`${base}/adminApi/timings${query}`, { headers: { Authorization: "Bearer test-admin-key" } })).json() as any;
  const first = await read("?limit=1");
  const second = await read(`?limit=1&cursor=${first.nextCursor}`);
  const events = [...first.events, ...second.events];
  assert.deepEqual(events.map((e) => [e.action, e.durationMs, e.cache, e.network, e.release]).sort(),
    [["launch_to_pins", 640, null, "wifi", "1.1.0"], ["tap_to_guide", 9, "hit", null, "1.1.0"]]);
  assert.doesNotMatch(JSON.stringify(events), new RegExp(uid));
  // The guide was on the phone already. That's all that is kept about the person.
  assert.deepEqual((await monthOf(uid))!.actions, { guide: { new: 0, saved: 1, tokens: 0, costUsd: 0, savedUsd: 0.17 } });
  assert.equal((await realFetch(`${base}/adminApi/timings`)).status, 401);
});

test("what someone does in the app is stored without who it was or when, until they delete their account", options, async () => {
  const mine = "3f0c1d5e-8a51-4c1a-9a57-0f6f2f1f7a10", another = "9b2e4c66-1d0f-4b7e-8d35-c2a4f0e9d871";
  const { uid, token } = await newGuest();
  const step = { n: 1, at: 0, visit: 1, day: 0, used: 0, screen: "setup_welcome", step: "app.opened" };
  const report = (journey: string, steps: object[]) => ({ app_version: "2.3", journey, began: "new", age: 60, steps });
  const send = async (body: object) => (await call("/journey", body, token)).status;
  assert.equal((await call("/journey", report(mine, [step]))).status, 401);
  assert.equal(await send(report(mine, [step, { ...step, n: 2, at: 9, step: "setup.started" }])), 200);
  assert.equal(await send(report(mine, [{ ...step, n: 3, at: 30, step: "search.submitted" }])), 200);
  assert.equal(await send(report(another, [step])), 200);
  assert.equal(await send(report(mine, [])), 200);
  assert.equal(await send({ ...report(mine, [step]), journey: uid }), 400);

  const url = `${base}/adminApi/journeys`;
  const read = async () => {
    const reply = await realFetch(url, { headers: { Authorization: "Bearer test-admin-key" } });
    return ((await reply.json()) as any).events as any[];
  };
  const reports = await read();
  assert.deepEqual(reports.map((r) => [r.journey, r.steps.length]).sort(), [[mine, 1], [mine, 2], [another, 1]]);
  const first = reports.find((r) => r.steps.length === 2);
  assert.deepEqual(first.steps[1], { ...step, n: 2, at: 9, step: "setup.started", detail: null });
  // Neither the person nor the time of day, and the call left no trace.
  assert.deepEqual(Object.keys(first).sort(), ["began", "expiresAt", "id", "journey", "occurredAt", "release", "startedOn", "steps"]);
  assert.match(first.occurredAt, /T00:00:00\.000Z$/);
  assert.doesNotMatch(JSON.stringify(reports), new RegExp(uid));
  assert.deepEqual((await all("traces")).filter((t) => t.route === "/journey"), []);
  assert.equal((await realFetch(url)).status, 401);

  assert.equal((await call("/deleteUserData", { deleteLogin: true, journey: mine }, token)).status, 200);
  const gone = { journey: mine, deleted: true };
  const left = async () => (await read()).map(({ journey, deleted }) => (deleted ? { journey, deleted } : journey)).sort();
  assert.deepEqual(await left(), [another, gone]);
  assert.doesNotMatch(JSON.stringify(await all("audit_log")), new RegExp(mine));
  // One that was on its way.
  const { token: next } = await newGuest();
  assert.equal((await call("/journey", report(mine, [step]), next)).status, 200);
  assert.deepEqual(await left(), [another, gone]);

  // Turning it off in the app deletes the steps too, and leaves the account alone.
  assert.equal((await call("/journey", { forget: true }, next)).status, 400);
  assert.equal((await call("/journey", { journey: another, forget: true }, next)).status, 200);
  assert.deepEqual(await left(), [gone, { journey: another, deleted: true }].sort());
});

test("requests without App Check are refused only once it's enforced", options, async () => {
  const { token } = await newGuest();
  assert.equal((await call("/mapPins", lisbon, token)).status, 200);
  process.env.APP_CHECK = "enforce";
  const { status, json } = await call("/mapPins", lisbon, token);
  assert.deepEqual([status, json.error], [401, "missing_app_check"]);
});

test("when Google's keys for App Check don't come, the app doesn't wait for them", options, async () => {
  const { token } = await newGuest();
  const askedAt = Date.now();
  assert.equal((await call("/mapPins", lisbon, token, { "X-Firebase-AppCheck": "no-answer" })).status, 200);
  assert.ok(Date.now() - askedAt < 4_000);
  assert.match(JSON.stringify(await all("traces")), /"wg.app_check":"invalid"/);
});

test("deleting an account removes everything about the person, and the login", options, async () => {
  process.env.APP_CHECK = "enforce"; // builds from before December 2026 send no App Check token here
  const { uid, token } = await newGuest();
  await user(uid).set({ usedDays: ["2026-12-24"] });
  await Promise.all(["a", "b", "c"].map((id) => user(uid).collection("lists").doc(id).set({ name: id })));
  await db.collection("usage_events").doc("u1").set({ uid, costUsd: 1 });
  await db.collection("traces").doc("t1").set({ uid, spans: [{ attributes: { "user.id": uid } }] });
  await db.collection("risk").doc(uid).set({ days: {} });
  for (const month of ["2026-11", today.slice(0, 7)]) await db.collection("token_months").doc(`${month}_${uid}`).set({ uid, month, tokens: 17 });
  await hasUsed(uid, 17, 0);

  assert.equal((await call("/deleteUserData", { deleteLogin: true }, token)).status, 200);
  assert.deepEqual([await all("token_months"), await all("token_purses"), await all("risk")], [[], [], []]);
  assert.equal((await user(uid).get()).exists, false);
  assert.equal((await user(uid).collection("lists").get()).size, 0);
  assert.equal((await db.collection("usage_events").doc("u1").get()).get("uid"), "deleted");
  assert.doesNotMatch(JSON.stringify((await db.collection("traces").doc("t1").get()).data()), new RegExp(uid));
  await assert.rejects(getAuth().getUser(uid), { code: "auth/user-not-found" });
  const [entry] = await all("audit_log");
  assert.deepEqual([entry.action, entry.targetUid, entry.details.listsDeleted], ["account.delete", uid, 3]);
});

test("the login stays for builds of the app that delete it themselves", options, async () => {
  const { uid, token } = await newGuest();
  await user(uid).set({ usedDays: ["2026-12-24"] });
  assert.equal((await call("/deleteUserData", {}, token)).status, 200);
  assert.equal((await user(uid).get()).exists, false);
  assert.equal((await getAuth().getUser(uid)).uid, uid);
});

test("a call that was under way while its account was deleted isn't tied to it either", options, async () => {
  const { unlinkIfDeleted } = await import("./account");
  await user("here").set({ usedDays: [] });
  const unlinked: string[] = [];
  for (const uid of ["here", "gone"]) {
    await db.collection("usage_events").doc(uid).set({ uid, costUsd: 1 });
    await unlinkIfDeleted(uid, { setAttribute: (name: string, value: string) => unlinked.push(`${uid}: ${name}=${value}`) } as unknown as Span);
  }
  assert.deepEqual((await all("usage_events")).map((row) => row.uid).sort(), ["deleted", "here"]);
  assert.deepEqual(unlinked, ["gone: user.id=deleted"]);
});

test("a trip plan that was being written while its account was deleted isn't tied to it", options, async () => {
  const { uid, token } = await newGuest();
  whileClaudeAnswers = () => db.recursiveDelete(user(uid));
  const { status, text } = await call("/itineraryChat", { messages: [{ role: "user", content: "hi" }] }, token);
  assert.equal(status, 200);
  assert.match(text, /Start at the river\./);
  assert.deepEqual((await all("usage_events")).map((row) => [row.operation, row.uid]), [["itinerary_chat", "deleted"]]);
  assert.deepEqual(await all("token_months"), []);
  const [trace] = await all("traces");
  assert.equal(trace.uid, "deleted");
  assert.doesNotMatch(JSON.stringify(trace), new RegExp(uid));
});

test("a new guest's first calls, all at once, are counted without a failed step", options, async () => {
  const { uid, token } = await newGuest();
  const replies = await Promise.all(["/mapPins", "/popularPlaces", "/mapPins", "/popularPlaces"].map((path) => call(path, lisbon, token)));
  assert.deepEqual(replies.map((r) => r.status), [200, 200, 200, 200]);
  assert.deepEqual((await callsOf(uid).get()).data(), { [today]: { map_pins: 2, popular_places: 2 } });
  assert.deepEqual(Object.keys((await user(uid).get()).data()!), ["createdAt"]);
  const failed = (await all("traces")).flatMap((t) => t.spans.filter((s: { status: string }) => s.status === "error"));
  assert.deepEqual(failed, []);
});

test("a call that counts itself while its account is being deleted leaves nothing behind", options, async (t) => {
  const { countCall } = await import("./metering");
  const { uid, token } = await newGuest();
  const auth = getAuth(), { deleteUser } = auth;
  t.mock.method(auth, "deleteUser", async (id: string) => {
    await deleteUser.call(auth, id);
    await countCall(id, "timings");
  });
  assert.equal((await call("/deleteUserData", { deleteLogin: true }, token)).status, 200);
  assert.deepEqual([(await user(uid).get()).exists, (await callsOf(uid).get()).exists], [false, false]);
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

test("a subscription moves along when it's restored on another account", options, async () => {
  const [old, now] = [(await newGuest()).uid, (await newGuest()).uid];
  await applyEvent({ type: "RENEWAL", app_user_id: old, event_timestamp_ms: 2000, expiration_at_ms: Date.now() + 86_400_000, product_id: "plus" });
  const transfer = { type: "TRANSFER", event_timestamp_ms: 3000, transferred_from: ["$RCAnonymousID:abc", old], transferred_to: [now] };
  assert.equal(await applyEvent(transfer), "applied");
  const [before, after] = await Promise.all([old, now].map(async (uid) => (await user(uid).get()).get("subscription")));
  assert.deepEqual([before.active, after.active, after.productId, after.lastEvent], [false, true, "plus", "TRANSFER"]);
  assert.equal(await applyEvent(transfer), "ignored"); // sent again
  assert.equal(await applyEvent({ ...transfer, transferred_to: ["deletedLongAgo"] }), "unknown person");
});

test("a subscription that moves never replaces a better one, whichever event comes first", options, async () => {
  const inDays = (days: number) => Date.now() + days * 86_400_000;
  const monthly = { type: "RENEWAL", event_timestamp_ms: 1000, expiration_at_ms: inDays(21), product_id: "monthly", environment: "PRODUCTION" };
  const yearly = { type: "RENEWAL", event_timestamp_ms: 2000, expiration_at_ms: inDays(365), product_id: "yearly", environment: "PRODUCTION" };
  const planAfter = async (...events: ("yearly" | "move")[]) => {
    const [old, now] = [(await newGuest()).uid, (await newGuest()).uid];
    await applyEvent({ ...monthly, app_user_id: old });
    for (const event of events) {
      await applyEvent(event === "yearly" ? { ...yearly, app_user_id: now }
        : { type: "TRANSFER", event_timestamp_ms: 2001, transferred_from: [old], transferred_to: [now] });
    }
    const [before, after] = await Promise.all([old, now].map(async (uid) => (await user(uid).get()).get("subscription")));
    return [before.active, after.active, after.productId];
  };
  assert.deepEqual(await planAfter("yearly", "move"), [false, true, "yearly"]);
  assert.deepEqual(await planAfter("move", "yearly"), [false, true, "yearly"]);

  const [tester, real] = [(await newGuest()).uid, (await newGuest()).uid];
  await applyEvent({ ...yearly, app_user_id: tester, environment: "SANDBOX" });
  await applyEvent({ ...monthly, app_user_id: real });
  await applyEvent({ type: "TRANSFER", event_timestamp_ms: 3000, transferred_from: [tester], transferred_to: [real] });
  assert.equal((await user(real).get()).get("subscription").productId, "monthly");
});

/** What RevenueCat says about someone's plan. Each payment is for 30 days, and `day` says when it was, counted from today. */
const aboutPlan = (uid: string, type: string, day: number, more: object = {}) => applyEvent({
  type, app_user_id: uid, product_id: "worldguide.plus.monthly", store: "APP_STORE", environment: "PRODUCTION", original_transaction_id: "plan",
  event_timestamp_ms: Date.now() + day * DAY_MS, purchased_at_ms: Date.now() + day * DAY_MS, expiration_at_ms: Date.now() + (day + 30) * DAY_MS, ...more,
});
const PRO = { product_id: "worldguide.pro.monthly" };
/** Someone used that many tokens of the month they paid for. */
const usesOfPlan = async (uid: string, tokens: number) => {
  const { Tab } = await import("./tokens");
  const tab = new Tab(uid, "guide", { tokens });
  await tab.open();
  tab.done();
  await tab.close();
};
/** The limit says which plan it is: 50 without one, 400 with Plus, 800 with Pro. */
const plan = async (token: string) => {
  const { used, limit, extra } = await tokensOf(token);
  return [used, limit, extra];
};

test("a paid month comes with its tokens once, whatever RevenueCat says about it later", options, async () => {
  const { uid, token } = await newGuest();
  await call("/mapPins", lisbon, token); // 3 of the calendar month's
  assert.equal(await aboutPlan(uid, "INITIAL_PURCHASE", -10), "applied");
  assert.deepEqual(await plan(token), [0, 400, 250]);
  assert.equal(Math.round((Date.parse((await tokensOf(token)).resets_at) - Date.now()) / DAY_MS), 20);
  await usesOfPlan(uid, 130);
  for (const type of ["CANCELLATION", "UNCANCELLATION"]) {
    await aboutPlan(uid, type, -10, { event_timestamp_ms: Date.now(), cancel_reason: "UNSUBSCRIBE" });
    assert.deepEqual(await plan(token), [130, 400, 250], type);
  }
  await aboutPlan(uid, "RENEWAL", 0);
  assert.deepEqual(await plan(token), [0, 400, 250]);
  await aboutPlan(uid, "EXPIRATION", 0, { event_timestamp_ms: Date.now() + DAY_MS });
  assert.deepEqual(await plan(token), [3, 50, 250]);
});

test("someone who changes to a bigger plan can't use up both", options, async () => {
  const [ana, ben, cat] = [await newGuest(), await newGuest(), await newGuest()];
  for (const [i, { uid }] of [ana, ben, cat].entries()) await aboutPlan(uid, "INITIAL_PURCHASE", -15, { original_transaction_id: String(i) });
  await usesOfPlan(ana.uid, 390);
  await usesOfPlan(ben.uid, 120);
  await usesOfPlan(cat.uid, 390);
  // Apple gives back the money for the 15 days that are left, but Ana has used more than 15 days' tokens.
  for (const [i, { uid }] of [ana, ben].entries()) await aboutPlan(uid, "RENEWAL", 0, { ...PRO, original_transaction_id: String(i) });
  assert.deepEqual([await plan(ana.token), await plan(ben.token)], [[190, 800, 250], [0, 800, 250]]);
  // All of the money goes back, and she buys it again.
  await aboutPlan(cat.uid, "CANCELLATION", -15, { original_transaction_id: "2", event_timestamp_ms: Date.now() - DAY_MS, expiration_at_ms: Date.now() - DAY_MS, cancel_reason: "CUSTOMER_SUPPORT" });
  assert.equal((await plan(cat.token))[1], 50);
  await aboutPlan(cat.uid, "INITIAL_PURCHASE", 0, { original_transaction_id: "2" });
  assert.deepEqual(await plan(cat.token), [390, 400, 250]);
});

test("a paid month goes on where it was after someone deletes their account and restores the purchase", options, async () => {
  const ana = await newGuest();
  await aboutPlan(ana.uid, "INITIAL_PURCHASE", -10);
  await usesOfPlan(ana.uid, 300);
  assert.equal((await call("/deleteUserData", { deleteLogin: true }, ana.token)).status, 200);
  const [left, ...others] = await all("token_purses");
  assert.deepEqual([Object.keys(left).sort(), left.tokens, others], [["costUsd", "expiresAt", "holds", "tokens"], 300, []], "nothing says whose it was");

  const back = await newGuest();
  await aboutPlan(back.uid, "INITIAL_PURCHASE", -10);
  assert.deepEqual(await plan(back.token), [300, 400, 250]);
  await usesOfPlan(back.uid, 20);
  assert.equal((await tokensOf(back.token)).used, 320);
});

/** Someone buys a pack of tokens. */
const buys = (uid: string, more: object = {}) => applyEvent({
  type: "NON_RENEWING_PURCHASE", app_user_id: uid, product_id: "worldguide.tokens.500", store: "APP_STORE", environment: "PRODUCTION",
  transaction_id: "pack-1", event_timestamp_ms: 1_000, ...more,
});
const REFUND = { type: "CANCELLATION", cancel_reason: "CUSTOMER_SUPPORT", event_timestamp_ms: 2_000 };

test("bought tokens are added once, and go when the store gives the money back", options, async () => {
  const { uid, token } = await newGuest();
  const extra = async () => (await tokensOf(token)).extra;
  assert.deepEqual([await buys(uid), await buys(uid), await extra()], ["applied", "ignored", 750]);
  assert.deepEqual([await buys(uid, { transaction_id: "pack-2", product_id: "worldguide.tokens.200" }), await extra()], ["applied", 950]);
  assert.deepEqual([await buys(uid, REFUND), await buys(uid, { event_timestamp_ms: 1_500 }), await extra()], ["applied", "ignored", 450]);
  assert.deepEqual([await buys(uid, { type: "REFUND_REVERSED", event_timestamp_ms: 3_000 }), await extra()], ["applied", 950]);
  assert.deepEqual([await buys(uid, { ...REFUND, transaction_id: "pack-3" }), await buys(uid, { transaction_id: "pack-3" }), await extra()], ["applied", "ignored", 950], "told in the wrong order");
  assert.deepEqual([await buys(uid, { transaction_id: "pack-4", product_id: "worldguide.tokens.9" }), await buys(uid, { transaction_id: undefined })], ["ignored", "ignored"]);
  assert.equal(await buys("deletedLongAgo"), "unknown person");

  assert.equal((await user(uid).get()).get("subscription"), undefined, "a pack isn't a plan");
  assert.doesNotMatch(JSON.stringify([await all("token_purses"), await all("audit_log")]), /pack-\d/);
  const entries = (await all("audit_log")).map(({ action, targetUid, details: { tokens, productId } }) => [action, targetUid, tokens, productId]).sort();
  const [small, big] = ["worldguide.tokens.200", "worldguide.tokens.500"];
  assert.deepEqual(entries, [["tokens.buy", uid, 200, small], ["tokens.buy", uid, 500, big], ["tokens.buy", uid, 500, big], ["tokens.refund", uid, 500, big], ["tokens.refund", uid, 500, big]]);
});

test("the month's tokens go first, and those that were used and paid back have to be made up for", options, async () => {
  await withStorage();
  whileClaudeAnswers = async () => undefined;
  claudeSays = TOWER_TEXT;
  const { uid, token } = await newGuest();
  await user(uid).set(PLUS);
  await hasUsed(uid, 390, 250);
  await buys(uid);
  assert.match((await call("/streamPlaceContent", tower, token)).text, /"source":"generated"/); // it takes 38
  assert.deepEqual(await plan(token), [400, 400, 472]);
  assert.deepEqual((await tokensOf(token)).used_for, { famous_guide: { times: 1, tokens: 38 } });
  assert.equal(Math.round(((await purseOf(uid, "extra"))!.costUsd! / (await monthOf(uid))!.costUsd!) * 38), 28);

  await buys(uid, REFUND);
  assert.deepEqual(await plan(token), [400, 400, 0]);
  await buys(uid, { transaction_id: "pack-2", product_id: "worldguide.tokens.200" });
  assert.deepEqual(await plan(token), [400, 400, 172]);
});

test("a guide can be written ahead: found first, narrated, billed to nobody, and not written twice by accident", options, async () => {
  await withStorage();
  whileClaudeAnswers = async () => undefined;
  claudeSays = TOWER_TEXT;
  await db.collection("usage_events").doc("earlier").set({ uid: "system", costUsd: 0 });
  const key = "test-admin-key", actor = { id: "cole" };

  assert.equal((await call("/adminApi/guides/find", { query: "Belém Tower" })).status, 401);
  assert.equal((await call("/adminApi/guides", { actor, ...guide })).status, 401);
  assert.equal(google.length, 0);

  const found = await call("/adminApi/guides/find", { query: "Belém Tower" }, key);
  assert.deepEqual(found.json, { place_id: "ChIJ-tower", name: "Belém Tower", address: "Av. Brasília, Lisbon", famous: true, saved: false });
  const { place_id, name } = found.json;
  assert.equal((await call("/adminApi/guides", { place_id, name }, key)).json.error, "actor_required");

  const { status, json } = await call("/adminApi/guides", { actor, place_id, name }, key);
  assert.equal(status, 200);
  const characters = spoken.join("").length;
  assert.ok(characters > 0);
  assert.deepEqual([json.name, json.tier, json.narrated, json.characters, json.credits], [name, "premium", true, characters, characters / 2]);
  assert.equal(json.guide.meta, undefined);
  assert.equal((await db.collection("places").doc(place_id).get()).get("audio_url"), json.guide.audio_url);
  assert.deepEqual([...new Set((await all("usage_events")).map((row) => row.uid))], ["system"]); // the earlier row too
  const [entry] = (await all("audit_log")).filter((e) => e.action === "guide.write");
  assert.deepEqual([entry.actor.id, entry.details], ["cole", { placeId: place_id, replacing: false, tier: "premium", narrated: true, characters, credits: characters / 2 }]);

  assert.equal((await all("guide_drafts")).length, 0);

  spoken = [];
  assert.equal((await call("/adminApi/guides", { actor, place_id, name }, key)).status, 409);
  assert.equal((await call("/adminApi/guides/find", { query: "Belém Tower" }, key)).json.saved, true);
  assert.deepEqual(spoken, []);
});

test("a guide is replaced only when all of the new one is ready, and the old one is kept", options, async () => {
  await withStorage();
  const ref = db.collection("places").doc("ChIJ-tower");
  const old = { name: "Belém Tower", summary: "The old one.", audio_url: "https://old.mp3" };
  await ref.set(old);
  claudeSays = "[tone] neutral\n[summary]\nThe new one.\n[intro]\nShips passed here.\n[worthy] yes\n[score] 80\n[tags] tower\n[confidence] high";
  let whileWriting: unknown;
  whileClaudeAnswers = async () => { whileWriting = (await ref.get()).data(); };
  const replace = () => call("/adminApi/guides", { actor: { id: "cole" }, place_id: "ChIJ-tower", name: "Belém Tower", replace: true }, "test-admin-key");

  elevenLabsIsDown = true;
  assert.equal((await replace()).json.error, "not_narrated");
  assert.deepEqual((await ref.get()).data(), old);

  elevenLabsIsDown = false;
  assert.equal((await replace()).status, 200);
  assert.deepEqual(whileWriting, old);
  const now = (await ref.get()).data()!;
  assert.equal(now.summary, "The new one.");
  assert.match(now.audio_url, /^https:\/\/storage/);
  assert.deepEqual(await all("guides_replaced"), [old]);
  assert.equal((await all("guide_drafts")).length, 0);
});

test("writing ahead stops at the spending ceiling, before anything is paid for", options, async () => {
  process.env.AI_DAILY_USD = "0";
  const { status } = await call("/adminApi/guides", { actor: { id: "cole" }, place_id: "ChIJ-tower", name: "Belém Tower" }, "test-admin-key");
  assert.ok(status === 429 || status === 503, String(status));
  assert.deepEqual([google.length, spoken.length, (await all("places")).length], [0, 0, 0]);
});

test("a batch's texts are handed in, and then what it made and cost, which the console reads", options, async () => {
  const key = "test-admin-key", actor = { id: "cole" };
  const read = async (token: string) => {
    const res = await realFetch(`${base}/adminApi/guides/batches`, { headers: { Authorization: `Bearer ${token}` } });
    return { status: res.status, json: (await res.json()) as any };
  };
  const reply = "[tone] neutral\n[summary]\nA tower.\n[intro]\nLook up.\n[history]\nIt was built twice.\n[score] 80\n[confidence] high";
  const text = { title: "Belém Tower", reply, pages: [], model: "claude-sonnet-5-6", promptVersion: "4.4.1" };
  assert.deepEqual((await call("/adminApi/guides/prepare", { actor, guides: [text] }, key)).json, { saved: 1 });
  assert.deepEqual((await read(key)).json, { batches: [], nextCursor: null });

  const batch = {
    id: "world-guide-batch", startedAt: "2026-12-25T23:00:12.000Z", endedAt: "2026-12-25T23:44:51.000Z", guides: 1, leftOut: 1, failed: 0,
    costUsd: 0.16, model: "claude-sonnet-5-6", promptVersion: "4.4.1", cities: [{ city: "Lisbon, Portugal", guides: 1 }],
  };
  assert.equal((await call("/adminApi/guides/batches", { actor, batch }, "wrong-key")).status, 401);
  assert.equal((await call("/adminApi/guides/batches", { batch }, key)).json.error, "actor_required");
  assert.equal((await call("/adminApi/guides/batches", { actor, batch: { ...batch, guides: "1" } }, key)).status, 400);
  assert.deepEqual((await call("/adminApi/guides/batches", { actor, batch }, key)).json, { ok: true });
  await call("/adminApi/guides/batches", { actor, batch: { ...batch, costUsd: 0.17 } }, key); // sent again, it takes the first one's place
  await call("/adminApi/guides/batches", { actor, batch: { ...batch, id: "the-one-before", startedAt: "2026-12-24T10:00:00.000Z" } }, key);

  assert.equal((await read("wrong-key")).status, 401);
  const { json } = await read(key);
  assert.deepEqual(json, { batches: [{ ...batch, id: "the-one-before", startedAt: "2026-12-24T10:00:00.000Z" }, { ...batch, costUsd: 0.17 }], nextCursor: null });
  const rows = (await all("audit_log")).filter((e) => e.action === "guide.batch" && e.details.costUsd === 0.17);
  assert.deepEqual(rows.map((e) => [e.actor.id, e.details]), [["cole", { batch: "world-guide-batch", count: 1, costUsd: 0.17 }]]);
});

// ---- One person, several accounts (people.ts) ----------------------------------------------------

const EARLIER = ["2026-01-01", "2026-01-02", "2026-01-03", "2026-01-04", "2026-01-05"];
const daysOf = async (uid: string) => (await user(uid).get()).get("usedDays");
const personOf = async (uid: string): Promise<string> => (await user(uid).get()).get("person");
/** The App Store says which Apple account a phone's app belongs to. */
const comesWith = (appleAccount: unknown, token?: string) => call("/appStoreAccount", { app_transaction: appleAccount }, token);
/** A guest on a phone with this Apple account, who may have used some things already. */
async function guestWith(appleAccount: string, { days, used }: { days?: string[]; used?: [month: number, extra: number, more?: Purse] } = {}) {
  const guest = await newGuest();
  if (days) await user(guest.uid).set({ usedDays: days });
  if (used) await hasUsed(guest.uid, ...used);
  assert.deepEqual((await comesWith(appleAccount, guest.token)).json, { ok: true });
  return guest;
}
const saveGuide = () => db.collection("places").doc(guide.place_id).set({ ...guide, photos: [{ url: "https://example.com/a.jpg" }] });
const open = async ({ token }: { token: string }) => (await call("/streamPlaceContent", guide, token)).status;

test("all accounts of one Apple account share the free days", options, async () => {
  await saveGuide();
  const ana = await guestWith("apple-1", { days: EARLIER.slice(0, 3) });
  const later = await guestWith("apple-1");
  const ben = await guestWith("apple-2");
  assert.deepEqual([await daysOf(later.uid), await daysOf(ben.uid)], [EARLIER.slice(0, 3), []]);

  assert.equal(await open(later), 200);
  const four = [...EARLIER.slice(0, 3), today];
  assert.deepEqual([await daysOf(ana.uid), await daysOf(later.uid), await daysOf(ben.uid)], [four, four, []]);
  assert.equal(await open(ana), 200); // the day has begun already
  assert.deepEqual(await daysOf(ana.uid), four);

  // Whoever is behind learns what the others know.
  await Promise.all([user(ana.uid).update({ usedDays: EARLIER }), user(later.uid).update({ usedDays: [] })]);
  assert.equal(await open(later), 402);
  assert.equal(await open(await guestWith("apple-1")), 402);
  assert.equal(await open(ben), 200);
  const [saved] = (await all("users")).filter((row) => row.person);
  assert.match(saved.person, /^[0-9a-f]{64}$/); // not Apple's ID itself
});

test("a new guest wins nothing by being quicker than the App Store", options, async () => {
  await saveGuide();
  await guestWith("apple-1", { days: EARLIER });
  const quick = await newGuest();
  assert.equal(await open(quick), 200);
  await comesWith("apple-1", quick.token);
  assert.deepEqual([await daysOf(quick.uid), await open(quick)], [EARLIER, 402]);
});

test("two phones of one person that start a new day at the same moment use up one", options, async () => {
  await saveGuide();
  const phones = [await guestWith("apple-1", { days: EARLIER.slice(0, 4) }), await guestWith("apple-1")];
  assert.deepEqual(await Promise.all(phones.map(open)), [200, 200]);
  for (const { uid } of phones) assert.deepEqual(await daysOf(uid), [...EARLIER.slice(0, 4), today]);
});

test("a guide that fails gives the free day back to all accounts, unless one of them used it", options, async () => {
  const { consume } = await import("./metering");
  const [phone, tablet] = [await guestWith("apple-1"), await guestWith("apple-1")];
  const start = async (uid: string) => {
    const admission = consume(uid, { tzOffsetMinutes: 0, isCacheMiss: true });
    await admission.recorded;
    return admission;
  };
  const failed = await start(phone.uid);
  assert.deepEqual(await daysOf(tablet.uid), [today]);
  await failed.giveBackDay();
  assert.deepEqual([await daysOf(phone.uid), await daysOf(tablet.uid)], [[], []]);

  const again = await start(phone.uid);
  await start(tablet.uid);
  await again.giveBackDay();
  assert.deepEqual([await daysOf(phone.uid), await daysOf(tablet.uid)], [[today], [today]]);
});

test("all accounts of one Apple account share the tokens", options, async () => {
  const guides = (times: number): Purse => ({ actions: { guide: { times, tokens: 17 * times } } });
  const ana = await guestWith("apple-1", { used: [17, 200, guides(1)] });
  const later = await guestWith("apple-1", { used: [18, 50, guides(1)] });
  const ben = await guestWith("apple-2", { used: [34, 200] });
  for (const { token } of [ana, later]) {
    const { used, limit, extra, used_for } = await tokensOf(token);
    assert.deepEqual([used, limit, extra, used_for], [35, 50, 0, { guide: { times: 2, tokens: 34 } }]);
    assert.equal((await call("/streamPlaceContent", tower, token)).json.error, "monthly_limit_reached"); // 15 are left, and a guide takes 17
  }
  assert.deepEqual(await plan(ben.token), [34, 50, 50]);
  whileClaudeAnswers = async () => undefined;
  assert.match((await call("/itineraryChat", { messages: [{ role: "user", content: "hi" }] }, later.token)).text, /"type":"done"/); // this takes 1
  assert.deepEqual([(await tokensOf(ana.token)).used, (await monthOf(later.uid))!.tokens, (await monthOf(ana.uid))!.tokens], [36, 1, undefined]); // each month is an account's
  assert.deepEqual([await purseOf(ana.uid), await purseOf(later.uid, "extra"), (await all("token_purses")).length], [undefined, undefined, 4]);

  await hasUsed(await personOf(ana.uid), 48, 250);
  assert.equal((await call("/mapPins", lisbon, later.token)).json.error, "monthly_limit_reached"); // also for what's only checked beforehand
});

test("two accounts of one person can't both have the last tokens", options, async () => {
  const { consume } = await import("./metering");
  const { Tab } = await import("./tokens");
  const accounts = [await guestWith("apple-1", { used: [30, 240] }), await guestWith("apple-1")];
  const ask = ({ uid }: { uid: string }) => consume(uid, { tzOffsetMinutes: 0, isCacheMiss: true, tab: new Tab(uid, "guide") }).recorded;
  const asked = await Promise.allSettled(accounts.map(ask));
  assert.deepEqual(asked.map((a) => (a.status === "fulfilled" ? "fine" : a.reason.code)).sort(), ["fine", "monthly_limit_reached"]);
  for (const account of accounts) await assert.rejects(ask(account), { code: "monthly_limit_reached" }); // at once, with nothing to wait for
});

test("tokens that a person's accounts bought are for all of them, and new accounts bring no new ones for a start", options, async () => {
  const ana = await guestWith("apple-1", { used: [0, 250] });
  const later = await newGuest();
  await buys(later.uid);
  await usesOfPlan(later.uid, 60); // 50 of the month's, and 10 more
  await comesWith("apple-1", later.token);
  for (const { token } of [ana, later]) assert.deepEqual(await plan(token), [50, 50, 490]);
  // Whoever used up a start on each account doesn't pay for that with tokens they buy.
  const third = await guestWith("apple-1", { used: [50, 250] });
  const fourth = await guestWith("apple-1", { used: [50, 250] });
  await buys(fourth.uid, { transaction_id: "pack-2" });
  const { used, extra } = await tokensOf(third.token);
  assert.deepEqual([used, extra], [150, 500]);
});

test("a paid month is for all of the person's accounts that have the plan, and stays with the purchase", options, async () => {
  const [phone, tablet] = [await newGuest(), await guestWith("apple-1")];
  await aboutPlan(phone.uid, "INITIAL_PURCHASE", -10);
  await usesOfPlan(phone.uid, 100);
  await comesWith("apple-1", phone.token);
  await usesOfPlan(phone.uid, 20);
  assert.deepEqual([await plan(phone.token), await plan(tablet.token)], [[120, 400, 250], [0, 50, 250]]);
  assert.equal((await all("token_purses")).find((purse) => purse.tokens === 120)!.owner, await personOf(phone.uid));
});

test("a guide that's under way when the App Store says whose account it is takes that person's tokens", options, async () => {
  const { consume } = await import("./metering");
  const { Tab } = await import("./tokens");
  for (const extraUsed of [250, 215]) { // out of the month's tokens, and out of both
    const { uid, token } = await newGuest();
    await hasUsed(uid, 40, extraUsed);
    const tab = new Tab(uid, "guide", { tokens: 10, most: 38 });
    await consume(uid, { tzOffsetMinutes: 0, isCacheMiss: true, tab }).recorded;
    const apple = `apple-${extraUsed % 10 + 1}`;
    await comesWith(apple, token);
    const person = await personOf(uid);
    assert.deepEqual(Object.values((await purseOf(person))!.holds!).map((hold) => hold.tokens), [10]);
    tab.done(17);
    await tab.close();
    const [month, extra] = [(await purseOf(person))!, (await purseOf(person, "extra"))!];
    assert.deepEqual([month.tokens, month.holds, extra.tokens, extra.holds ?? {}], extraUsed === 250 ? [57, {}, 250, {}] : [50, {}, 222, {}]);
    assert.equal(await purseOf(uid), undefined);
  }
});

test("what an admin changes for one account holds for all of the person's, also for new ones", options, async () => {
  const read = async (path: string) => (await realFetch(`${base}/adminApi${path}`, { headers: { Authorization: "Bearer test-admin-key" } })).json() as any;
  const actor = { id: "cole" };
  const [ana, later] = [await guestWith("apple-1", { days: EARLIER }), await guestWith("apple-1")];
  const ben = await guestWith("apple-2", { days: EARLIER });
  await hasUsed(await personOf(ana.uid), 50, 280); // calls to Google at the same moment can take more than they had
  assert.equal((await call(`/adminApi/users/${later.uid}/token-limit`, { actor, limitUsd: 5 }, "test-admin-key")).status, 200);
  const newest = await guestWith("apple-1");
  const limits = await Promise.all([ana, later, newest, ben].map(async ({ token }) => (await call("/tokens", {}, token)).json.limit));
  assert.deepEqual(limits, [500, 500, 500, 50]);

  const reset = await call(`/adminApi/users/${newest.uid}/reset-trial`, { actor }, "test-admin-key");
  assert.deepEqual(reset.json, { ok: true, previousUsedDays: EARLIER });
  assert.deepEqual(await Promise.all([ana, later, newest, ben].map(({ uid }) => daysOf(uid))), [[], [], [], EARLIER]);
  assert.deepEqual((await tokensOf(ana.token)).extra, 250, "the free days come with the tokens for a start");
  await call(`/adminApi/users/${ana.uid}/reset-trial`, { actor }, "test-admin-key");
  assert.deepEqual((await tokensOf(ana.token)).extra, 250, "which don't add up");

  const { users } = await read("/users");
  const person = (uid: string) => users.find((row: { uid: string }) => row.uid === uid).person;
  assert.equal(new Set([ana, later, newest].map(({ uid }) => person(uid))).size, 1);
  assert.notEqual(person(ben.uid), person(ana.uid));
});

test("an account stays with its person, and only the App Store can say who that is", options, async () => {
  const ana = await guestWith("apple-1", { days: EARLIER });
  const person = (await user(ana.uid).get()).get("person");
  assert.equal((await comesWith("apple-2", ana.token)).status, 200);
  assert.equal((await user(ana.uid).get()).get("person"), person);
  assert.equal((await comesWith("apple-1")).status, 401);
  const { uid, token } = await newGuest();
  for (const madeUp of [undefined, "a.b.c", { id: "apple-1" }]) assert.equal((await comesWith(madeUp, token)).json.error, "bad_app_transaction");
  assert.equal((await user(uid).get()).exists, false);
});

/** On the live server, the sign-in token of a deleted account stays good for up to an hour. The emulator would refuse it at once. */
const tokensOutliveAccounts = (t: TestContext) => t.mock.method(getAuth(), "verifyIdToken", async (token: string) =>
  ({ uid: JSON.parse(Buffer.from(token.split(".")[1], "base64url").toString()).sub }));

test("a deleted account doesn't come back when another phone says whose it was", options, async (t) => {
  tokensOutliveAccounts(t);
  const { deleteAccount } = await import("./account");
  const nothingIsLeft = async () => assert.deepEqual([await all("users"), await all("token_months"), await all("token_purses"), await all("risk")], [[], [], [], []]);
  const { uid, token } = await guestWith("apple-1", { days: EARLIER.slice(0, 2), used: [17, 0] });
  await deleteAccount(uid, { login: true });
  const changes = t.mock.method(db, "runTransaction").mock;
  const { status, json } = await comesWith("apple-1", token);
  assert.deepEqual([status, json.error], [401, "invalid_token"]); // the error that makes the app get a new one
  assert.equal(changes.callCount(), 0, "it isn't there for a moment either");
  await nothingIsLeft();

  const guest = await newGuest();
  const auth = getAuth(), { getUser } = auth;
  t.mock.method(auth, "getUser", async (id: string) => {
    const found = await getUser.call(auth, id);
    await deleteAccount(id, { login: true }); // right after the backend has looked
    return found;
  }, { times: 1 });
  assert.equal((await comesWith("apple-1", guest.token)).status, 401);
  await nothingIsLeft();
});

/** A new guest opens the app on this iPhone. */
async function startsOn(phone: string) {
  const guest = await newGuest();
  assert.deepEqual((await call("/appStoreAccount", { app_transaction: "apple-1", device_token: phone }, guest.token)).json, { ok: true });
  return guest;
}
async function leaves({ uid, token }: { uid: string; token: string }, phone: string, appleAccount = "apple-1") {
  assert.equal((await call("/deleteUserData", { deleteLogin: true, app_transaction: appleAccount, device_token: phone }, token)).status, 200);
  assert.equal((await user(uid).get()).exists, false);
}

test("deleting the account doesn't start the free days over", options, async (t) => {
  tokensOutliveAccounts(t);
  await saveGuide();
  const ana = await startsOn("iphone");
  assert.equal(await open(ana), 200);
  await leaves(ana, "iphone");
  await comesWith("apple-1", ana.token); // her iPad doesn't know yet
  const back = await startsOn("iphone");
  assert.deepEqual([(await daysOf(back.uid)).length, await open(back)], [5, 402]);
  assert.deepEqual(await plan(back.token), [0, 0, 0], "nor the tokens");
  const denied = (await all("audit_log")).filter((entry) => entry.action === "trial.deny");
  assert.deepEqual(denied.map(({ targetUid, actor }) => [targetUid, actor.id]), [[back.uid, "backend"]]);

  const reset = await call(`/adminApi/users/${back.uid}/reset-trial`, { actor: { id: "cole" } }, "test-admin-key");
  assert.deepEqual([reset.status, await open(back)], [200, 200]);
  assert.equal((await tokensOf(back.token)).extra, 250);
});

test("an iPhone is only marked for a free day that was used, and never keeps anyone from deleting", options, async () => {
  await leaves(await startsOn("iphone"), "iphone");
  assert.equal(marked.size, 0);
  assert.deepEqual(await daysOf((await startsOn("iphone")).uid), []);

  const ana = await guestWith("apple-1", { days: EARLIER });
  await leaves(ana, "iphone", "not from the App Store");
  assert.equal(marked.size, 0);
});

test("what the person's other accounts say counts more than the mark", options, async () => {
  await saveGuide();
  const [ana, ipad] = [await startsOn("iphone"), await startsOn("ipad")];
  assert.equal(await open(ana), 200);
  await leaves(ana, "iphone");
  assert.deepEqual([...marked.keys()], ["iphone"]);
  const back = await startsOn("iphone");
  assert.deepEqual([await daysOf(back.uid), await daysOf(ipad.uid)], [[today], [today]]);
});

test("the new owner of a used iPhone has their free days, and the risk score knows", options, async () => {
  await saveGuide();
  marked.set("iphone", "2025-05");
  const ben = await startsOn("iphone");
  assert.equal(await open(ben), 200);
  assert.deepEqual(await daysOf(ben.uid), [today]);
  const rules = { points: { used_phone: { "1": 7 } }, most: {}, levels: { check: 20, block: 50, review: 80 }, blockNeeds: 30 };
  assert.equal((await call("/adminApi/risk/rules", { actor: { id: "cole" }, rules }, "test-admin-key")).status, 200);
  assert.deepEqual((await adminRisk()).accounts.map((a: any) => [a.uid, a.score]), [[ben.uid, 7]]);
});

test("deleting one account takes nothing from the person's others", options, async () => {
  const [ana, later] = [await guestWith("apple-1", { days: EARLIER, used: [30, 200] }), await guestWith("apple-1")];
  assert.equal((await call("/deleteUserData", { deleteLogin: true }, ana.token)).status, 200);
  assert.deepEqual([(await user(ana.uid).get()).exists, await daysOf(later.uid)], [false, EARLIER]);
  assert.deepEqual(await plan(later.token), [30, 50, 50]);
  const { join } = await import("./people");
  await join(ana.uid, "someone"); // a call that was still under way
  assert.equal((await user(ana.uid).get()).exists, false);
});

// ---- The risk score (risk/) ----------------------------------------------------------------------

const signsOf = async (uid: string) => (await db.collection("risk").doc(uid).get()).data() as import("./risk/signs").Signs;
const notesSaved = async () => (await import("./risk/signs")).notesSaved();
const adminRisk = async () => (await realFetch(`${base}/adminApi/risk`, { headers: { Authorization: "Bearer test-admin-key" } })).json() as any;

test("the risk score takes note of who asks for guides and how, but not of the place or the address", options, async () => {
  await saveGuide();
  const [ana, ben, cat] = [await newGuest(), await newGuest(), await newGuest()];
  await user(cat.uid).set({ createdAt: Timestamp.fromMillis(Date.now() - 40 * DAY_MS), usedDays: [] });
  await call("/mapPins", lisbon, ana.token);
  assert.deepEqual(await all("risk"), []); // that says where someone is

  const phone = (address: string) => ({ "X-Forwarded-For": `1.2.3.4, ${address}`, "X-Firebase-AppCheck": "real-app" });
  for (const { token } of [ana, ben, cat]) assert.equal((await call("/streamPlaceContent", guide, token, phone("73.158.64.10"))).status, 200);
  const [a, b, c] = [await signsOf(ana.uid), await signsOf(ben.uid), await signsOf(cat.uid)];
  const { hours, copies, ...day } = a.days[today];
  assert.deepEqual(day, { asked: 1, proven: 1, hosted: 0, rushed: 0, burst: 0, even: 0, hasOwnCalls: true });
  assert.deepEqual([b.days[today].hasOwnCalls, b.days[today].copies], [false, copies]);
  assert.match(a.network!, /^[\w-]{22}$/);
  assert.deepEqual([b.network, c.network], [a.network, null]); // the third account isn't new
  assert.doesNotMatch(JSON.stringify([a, b, c]), /73\.158|1\.2\.3\.4|ChIJ|Eiffel|real-app/);

  const dan = await newGuest();
  whileClaudeAnswers = async () => undefined;
  await call("/itineraryChat", { messages: [{ role: "user", content: "hi" }] }, dan.token, { "X-Forwarded-For": "73.158.64.11" });
  const d = await signsOf(dan.uid);
  assert.deepEqual([d.days[today].asked, d.days[today].proven, d.network === a.network], [1, 0, false]);
});

test("a flood of requests is written down together, and those that were refused count too", options, async (t) => {
  await notesSaved(); // what the tests before this one left to write
  await saveGuide();
  const { uid, token } = await newGuest();
  const statuses: number[] = [];
  for (let i = 0; i < 13; i++) statuses.push((await call("/streamPlaceContent", guide, token)).status);
  assert.deepEqual(statuses, [...Array(10).fill(200), 429, 429, 429]);
  assert.equal((await signsOf(uid)).days[today].asked, 1); // the others have to wait
  const [reads, locks] = [t.mock.method(db, "getAll"), t.mock.method(db, "runTransaction")];
  await notesSaved();
  await notesSaved();
  const own = ({ mock }: typeof reads | typeof locks) => // others, such as the tokens', can still be under way
    mock.calls.filter(({ stack }) => stack.stack?.includes("/risk/signs.js")).length;
  assert.deepEqual([own(reads), own(locks)], [1, 0], "a server that is frozen in a transaction would leave the person's documents locked");
  const { asked, rushed } = (await signsOf(uid)).days[today];
  assert.deepEqual([asked, rushed], [13, 3]);
});

/** Lets something happen once, right after the backend has read what it knows about someone. */
const onceRead = (t: TestContext, happens: () => Promise<unknown>) => {
  const getAll = db.getAll.bind(db);
  t.mock.method(db, "getAll", async (...refs: Parameters<typeof getAll>) => {
    const read = await getAll(...refs);
    await happens();
    return read;
  }, { times: 1 });
};
const aRequest = () => ({ at: Date.now(), localDay: today, isNew: false, refused: null, proof: null, forwardedFor: undefined });

test("requests that reach two servers at the same moment are both noted", options, async (t) => {
  const { addNotes, noteRequest } = await import("./risk/signs");
  await notesSaved();
  const { uid } = await newGuest();
  await user(uid).set({ createdAt: Timestamp.now(), usedDays: [] });
  const onTheOtherServer = async () => {
    const note = { at: Date.now(), localDay: today, isNew: false, refused: null, copy: null, isHosted: false, network: null };
    await db.collection("risk").doc(uid).set(addNotes((await signsOf(uid)) ?? {}, [note], { madeAt: null, hasOwnCalls: false }));
  };
  onceRead(t, onTheOtherServer);
  await noteRequest(uid, aRequest());
  assert.equal((await signsOf(uid)).days[today].asked, 2, "their first ones");
  onceRead(t, onTheOtherServer);
  await noteRequest(uid, aRequest());
  await notesSaved();
  assert.equal((await signsOf(uid)).days[today].asked, 4);
});

test("a request that is noted late doesn't bring back a deleted account", options, async () => {
  await saveGuide();
  const { token } = await newGuest();
  assert.equal((await call("/streamPlaceContent", guide, token)).status, 200);
  assert.equal((await call("/streamPlaceContent", guide, token)).status, 200); // this one waits
  assert.equal((await call("/deleteUserData", { deleteLogin: true }, token)).status, 200);
  await notesSaved();
  assert.deepEqual([await all("risk"), await all("users")], [[], []]);
});

test("nor does one that is being noted while the account is deleted", options, async (t) => {
  const { noteRequest } = await import("./risk/signs");
  await notesSaved();
  for (const earlier of [0, 1]) {
    const { uid } = await newGuest();
    await user(uid).set({ createdAt: Timestamp.now(), usedDays: [] });
    if (earlier) await noteRequest(uid, aRequest());
    onceRead(t, () => Promise.all([user(uid).delete(), db.collection("risk").doc(uid).delete()]));
    await noteRequest(uid, aRequest());
    await notesSaved();
    assert.deepEqual([await all("risk"), await all("users")], [[], []], `after ${earlier} earlier requests`);
  }
});

test("the console sees everyone's score, once an admin has said what the signs give", options, async () => {
  await saveGuide();
  const [ana, ben] = [await guestWith("apple-1"), await guestWith("apple-1")];
  for (const { token } of [ana, ben]) await call("/streamPlaceContent", guide, token, { "X-Forwarded-For": "73.158.64.10" });
  assert.deepEqual(await adminRisk(), { accounts: [], rules: null, nextCursor: null });

  const rules = {
    points: { apple_account: { "2": 20 }, same_network: { "2": 15 }, regular: { "30": -5 } }, most: { network: 10 },
    levels: { check: 20, block: 50, review: 80 }, blockNeeds: 30,
  };
  const set = (body: object, key = "test-admin-key") => call("/adminApi/risk/rules", body, key);
  const actor = { id: "cole" };
  assert.equal((await set({ actor, rules }, "wrong")).status, 401);
  assert.equal((await set({ rules })).json.error, "actor_required");
  assert.equal((await set({ actor, rules: { ...rules, levels: {} } })).status, 400);
  assert.deepEqual((await set({ actor, rules, reason: "First try" })).json, { ok: true });

  const seen = await adminRisk();
  assert.deepEqual(seen.rules, rules);
  assert.deepEqual(seen.accounts.map((a: any) => a.uid), [ben.uid, ana.uid]); // the latest first
  const [{ seenAt, highest, ...now }] = seen.accounts;
  assert.ok(Date.now() - Date.parse(seenAt) < 60_000);
  assert.deepEqual(now, {
    uid: ben.uid, score: 30, level: "check", reasons: [
      { sign: "apple_account", points: 20, text: "2 accounts made with the same Apple Account within 30 days", on: null },
      { sign: "same_network", points: 15, text: "2 new accounts came from the same network on the day it was made", on: today },
    ],
  });
  assert.deepEqual([highest.score, highest.on], [30, today]);
  const [entry] = (await all("audit_log")).filter((e) => e.action === "risk.rules");
  assert.deepEqual([entry.actor.id, entry.details], ["cole", { rules, reason: "First try" }]);

  // Trying other points needs no new requests.
  await set({ actor, rules: { ...rules, points: { apple_account: { "2": 90 } } } });
  assert.deepEqual((await adminRisk()).accounts.map((a: any) => [a.score, a.level]), [[90, "check"], [90, "check"]]);
});

// Tests for the place lookups (places.ts): what goes to Google, what comes back, and bad input.
// Google itself is replaced by a stub. Run: npm test

import { afterEach, test } from "node:test";
import assert from "node:assert/strict";
import { HttpError } from "./auth";
import { PLACE_TYPES, SIGHT_TYPES } from "./interests";
import {
  findPlaceId, findTransitRoute, parsePinSearch, parsePoint, parseQuery, searchNearby, searchText, toFoundPlaces, toTransitRoute,
} from "./places";
import { configureTracing } from "./tracing";

process.env.GOOGLE_API_KEY = "test-key";
configureTracing({ sink: async () => {}, register: false });

const realFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = realFetch; });

/** Answers Google's calls in order and remembers what was asked. */
function stubGoogle(...answers: { status?: number; body: unknown }[]) {
  const calls: { url: string; fields: string; body: any }[] = [];
  globalThis.fetch = (async (url: string, init: RequestInit) => {
    const headers = init.headers as Record<string, string>;
    calls.push({ url: String(url), fields: headers["X-Goog-FieldMask"], body: JSON.parse(String(init.body)) });
    const { status = 200, body } = answers[calls.length - 1];
    return new Response(JSON.stringify(body), { status });
  }) as typeof fetch;
  return calls;
}

const code = async (work: () => unknown) => {
  try { await work(); } catch (e) { return e instanceof HttpError ? `${e.status} ${e.code}` : String(e); }
  return "fine";
};

const tower = {
  id: "ChIJ-tower", displayName: { text: " Belém Tower " }, location: { latitude: 38.6916, longitude: -9.216 },
  types: ["historical_landmark"], primaryTypeDisplayName: { text: "Historical landmark" }, businessStatus: "OPERATIONAL",
};

test("pins ask Google only for fields at the cheaper Pro price", async () => {
  const calls = stubGoogle({ body: { places: [tower] } });
  const places = await searchNearby(parsePinSearch({ lat: 38.69163, lng: -9.21597, radius: 900 }), undefined);
  assert.deepEqual(places, [{
    id: "ChIJ-tower", name: "Belém Tower", lat: 38.6916, lng: -9.216, types: ["historical_landmark"],
    typeLabel: "Historical landmark", address: null, rating: null, ratingCount: null,
  }]);
  assert.equal(calls.length, 1);
  assert.doesNotMatch(calls[0].fields, /rating|Rating/);
  assert.deepEqual(calls[0].body.includedTypes, SIGHT_TYPES);
});

test("Google gets a rounded position and a radius it accepts", async () => {
  const calls = stubGoogle({ body: {} }, { body: {} });
  await searchNearby({ lat: 38.691634, lng: -9.215971, radius: 5, types: ["park"] }, undefined);
  await searchNearby({ lat: 0, lng: 0, radius: 9e9, types: ["park"], max: 500 }, undefined);
  assert.deepEqual(calls[0].body.locationRestriction.circle,
    { center: { latitude: 38.692, longitude: -9.216 }, radius: 200 });
  assert.equal(calls[1].body.locationRestriction.circle.radius, 50_000);
  assert.equal(calls[1].body.maxResultCount, 20);
});

test("a place type Google dropped falls back to the long-standing ones, once", async () => {
  const calls = stubGoogle({ status: 400, body: { error: {} } }, { body: { places: [{ ...tower, rating: 4.6, userRatingCount: 9 }] } });
  const [place] = await searchNearby({ ...parsePinSearch({ lat: 1, lng: 2, interest: "drinks" }), ratings: true }, undefined);
  assert.deepEqual([place.rating, place.ratingCount], [4.6, 9]);
  assert.deepEqual(calls.map((c) => c.body.includedTypes), [PLACE_TYPES.drinks.types, PLACE_TYPES.drinks.fallback]);
  assert.match(calls[0].fields, /places\.rating,places\.userRatingCount/);

  const castle = { lat: 1, lng: 2, radius: 900, types: ["castle"] };
  const again = stubGoogle({ status: 400, body: {} }, { body: { places: [tower] } });
  assert.equal((await searchNearby(castle, undefined)).length, 1, "it may have dropped one of those to leave out");
  assert.deepEqual(again.map((c) => [c.body.includedTypes, c.body.excludedPrimaryTypes.length > 0]), [[["castle"], true], [["castle"], false]]);
  stubGoogle({ status: 400, body: {} }, { status: 400, body: {} });
  assert.equal(await code(() => searchNearby(castle, undefined)), "502 places_unavailable");
});

test("tour agencies are never suggested, and hotels only when they are a sight", async () => {
  const calls = stubGoogle({ body: {} }, { body: {} }, { body: {} });
  await searchNearby(parsePinSearch({ lat: 1, lng: 2 }), undefined);
  await searchNearby(parsePinSearch({ lat: 1, lng: 2, interest: "sightseeing" }), undefined);
  await searchNearby(parsePinSearch({ lat: 1, lng: 2, interest: "food" }), undefined);
  assert.deepEqual(calls.map((c) => ["tour_agency", "visitor_center", "hotel"].map((type) => c.body.excludedPrimaryTypes.includes(type))),
    [[true, true, false], [true, true, false], [true, true, true]]);

  // As Google answered in Austin on December 26, 2026, although it was asked not to.
  const boats = { ...tower, id: "ChIJ-boats", primaryType: "tour_agency", types: ["tourist_attraction", "tour_agency", "travel_agency"] };
  const inn = { ...tower, id: "ChIJ-inn", primaryType: "hotel", types: ["hotel", "restaurant", "tourist_attraction"] };
  const suggested = async (interest: string, ...answers: Parameters<typeof stubGoogle>) => {
    stubGoogle(...answers);
    return (await searchNearby(parsePinSearch({ lat: 1, lng: 2, interest }), undefined)).map((p) => p.id);
  };
  const body = { places: [boats, tower, inn] };
  assert.deepEqual(await suggested("sightseeing", { body }), ["ChIJ-tower", "ChIJ-inn"]);
  assert.deepEqual(await suggested("food", { body }), ["ChIJ-tower"]);
  assert.deepEqual(await suggested("food", { status: 400, body: {} }, { body }), ["ChIJ-tower"], "also when Google wasn't asked to leave them out");
});

test("a sight is called what it is, not who runs it", async () => {
  const label = async (primaryType: string, text: string, types: string[]) => {
    const calls = stubGoogle({ body: { places: [{ ...tower, primaryType, primaryTypeDisplayName: { text }, types }] } });
    const [place] = await searchText("whatever", null, undefined);
    assert.ok(calls[0].fields.split(",").includes("places.primaryType"));
    return place.typeLabel;
  };
  const office = ["local_government_office", "government_office"];
  assert.equal(await label("local_government_office", "Local Government Office", ["historical_landmark", "tourist_attraction", ...office]), "Historical Landmark");
  assert.equal(await label("local_government_office", "Local Government Office", office), "Local Government Office");
  assert.equal(await label("city_hall", "City Hall", ["city_hall", "historical_landmark", ...office]), "City Hall");
});

test("opening hours are asked for only when wanted, and at the price of ratings", async () => {
  const bar = { ...tower, currentOpeningHours: { openNow: false, nextOpenTime: "2026-12-24T17:00:00Z" } };
  const square = { ...tower, currentOpeningHours: { openNow: true } };
  const calls = stubGoogle({ body: { places: [bar, square, tower] } }, { body: {} });
  const found = await searchNearby({ lat: 1, lng: 2, radius: 900, types: ["bar"], ratings: true, hours: true }, undefined);
  assert.deepEqual(found.map((p) => p.hours), [
    { openNow: false, opensAt: "2026-12-24T17:00:00Z", closesAt: null }, { openNow: true, opensAt: null, closesAt: null }, undefined,
  ]);
  assert.match(calls[0].fields, /places\.currentOpeningHours\.openNow,places\.currentOpeningHours\.nextOpenTime,places\.currentOpeningHours\.nextCloseTime$/);
  await searchNearby({ lat: 1, lng: 2, radius: 900, types: ["bar"], ratings: true }, undefined);
  assert.doesNotMatch(calls[1].fields, /OpeningHours/);
});

test("trouble at Google is a 502, never its own error", async () => {
  stubGoogle({ status: 403, body: { error: { message: "API key test-key is not allowed" } } });
  assert.equal(await code(() => searchText("Lisbon", null, undefined)), "502 places_unavailable");
  globalThis.fetch = async () => { throw new TypeError("fetch failed"); };
  assert.equal(await code(() => searchText("Lisbon", null, undefined)), "502 places_unavailable");
});

test("our key is never in the log, not even when Google repeats it", async (t) => {
  const lines: string[] = [];
  t.mock.method(process.stderr, "write", (line: string) => lines.push(line) > 0);
  stubGoogle({ status: 403, body: { error: { message: "Permission denied: Consumer 'api_key:AIza-made_up' has been suspended." } } });
  assert.equal(await code(() => searchText("Lisbon", null, undefined)), "502 places_unavailable");
  assert.match(lines.join(""), /Consumer 'api_key:\(hidden\)' has been suspended/);
  assert.doesNotMatch(lines.join(""), /AIza/);
});

test("text search is biased to where the person is looking, not to the server", async () => {
  const calls = stubGoogle({ body: {} }, { body: {} });
  await searchText("pastel de nata", { lat: 38.7101, lng: -9.1399 }, undefined);
  await searchText("Lisbon", null, undefined);
  assert.deepEqual(calls[0].body.locationBias.circle.center, { latitude: 38.71, longitude: -9.14 });
  assert.equal(calls[1].body.locationBias, undefined);
  assert.match(calls[0].fields, /places\.formattedAddress/);
});

test("places we couldn't show are left out", () => {
  assert.deepEqual(toFoundPlaces({}), []);
  assert.deepEqual(toFoundPlaces({
    places: [
      { ...tower, businessStatus: "CLOSED_PERMANENTLY" }, { ...tower, id: undefined },
      { ...tower, displayName: { text: " " } }, { ...tower, location: undefined },
    ],
  }), []);
});

test("a place that's closed for months, or not open yet, is found by name but never suggested", async () => {
  const places = ["CLOSED_TEMPORARILY", "FUTURE_OPENING", "OPERATIONAL", undefined]
    .map((businessStatus, i) => ({ ...tower, id: `ChIJ-${i}`, businessStatus }));
  stubGoogle({ body: { places } }, { body: { places } });
  assert.deepEqual((await searchNearby({ lat: 1, lng: 2, radius: 900, types: ["museum"] }, undefined)).map((p) => p.id), ["ChIJ-2", "ChIJ-3"]);
  assert.equal((await searchText("Belém Tower", null, undefined)).length, 4);
});

test("a transit route gives minutes, the line to draw and what to ride", async () => {
  const legs = [{ steps: [
    { transitDetails: { transitLine: { name: "Linha Azul", nameShort: "Azul" } } }, {},
    { transitDetails: { transitLine: { name: "Elevador da Bica" } } },
  ] }];
  const calls = stubGoogle({ body: { routes: [{ duration: "1234s", polyline: { encodedPolyline: "_p~iF" }, legs }] } });
  const route = await findTransitRoute({ lat: 38.71234, lng: -9.1 }, { lat: 38.7, lng: -9.2 }, undefined);
  assert.deepEqual(route, { minutes: 21, polyline: "_p~iF", lines: ["Azul", "Elevador da Bica"] });
  assert.equal(calls[0].body.origin.location.latLng.latitude, 38.71234); // a route needs the real start
  assert.equal(toTransitRoute({}), null);
  assert.equal(toTransitRoute({ routes: [{ duration: "60s" }] }), null);
});

test("bad input is a 400", async () => {
  for (const point of [null, {}, { lat: "38", lng: 9 }, { lat: 91, lng: 0 }, { lat: 0, lng: NaN }]) {
    assert.equal(await code(() => parsePoint(point)), "400 bad_request");
  }
  assert.equal(await code(() => parsePinSearch({ lat: 1, lng: 2, interest: "constructor" })), "400 bad_request");
  assert.equal(await code(() => parseQuery("  \n ")), "400 bad_request");
  assert.equal(parseQuery(" café \n\t central "), "café central");
  assert.equal(parseQuery("x".repeat(999)).length, 200);
});

test("an ID counts when the best match for the name is also one of those right there", async () => {
  const ids = (...found: string[]) => ({ body: { places: found.map((id) => ({ id })) } });
  const capitol = { lat: 30.2747, lng: -97.7404 };
  const find = () => findPlaceId("Texas State Capitol", "Texas State Capitol, Austin", capitol, 500);
  const calls = stubGoogle(ids("ChIJ-shop", "ChIJ-capitol"), ids("ChIJ-capitol"));
  assert.equal(await find(), "ChIJ-capitol");
  assert.deepEqual(calls.map((c) => c.fields), ["places.id", "places.id"], "anything else costs money");
  const [here, best] = calls.map((c) => c.body);
  assert.deepEqual([here.textQuery, best.textQuery], ["Texas State Capitol", "Texas State Capitol, Austin"]);
  const { low, high } = here.locationRestriction.rectangle;
  assert.ok(low.latitude < 30.2747 && high.latitude > 30.2747 && Math.abs(high.latitude - low.latitude - 0.00898) < 1e-4);
  assert.ok(Math.abs(high.longitude - low.longitude - 0.0104) < 1e-4, "a kilometer is more degrees that way");

  stubGoogle(ids("ChIJ-shop"), ids("ChIJ-capitol-of-another-state"));
  assert.equal(await find(), null);
  stubGoogle(ids(), ids("ChIJ-capitol"));
  assert.equal(await find(), null);
  stubGoogle(ids("ChIJ-shop"), { body: {} });
  assert.equal(await find(), null);
  stubGoogle(ids("ChIJ-capitol"), { status: 429, body: {} });
  assert.equal(await code(find), "502 places_unavailable", "not the same as a place that Google doesn't know");
});

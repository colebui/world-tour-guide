// Tests for the places we know from Wikipedia: which ones, in which order, and what they're called.
// The route itself is tested in backend.emulator.test.ts. Run: npm test

import { test } from "node:test";
import assert from "node:assert/strict";
import { couldBe, parseSquare, toFoundPlace } from "./knownPlaces";
import { cellOf } from "./trending/cells";

/** What Wikipedia says about an article: its place in the results, then its title, description, size and number of languages. */
const article = (index: number, title: string, description: string | undefined, length: number, langlinkscount?: number, [lat, lon] = [30.27, -97.74]) =>
  ({ pageid: 100 + index, ns: 0, index, title, description, length, langlinkscount, coordinates: [{ lat, lon }] });
const austin = cellOf({ lat: 30.27, lng: -97.74 });

test("a square has the places in it, with what the app needs to show them", () => {
  const { city, places } = parseSquare(austin, [
    article(1, "Austin, Texas", "Capital city of Texas, United States", 257_139, 155),
    article(2, "Oracle Corporation", "American multinational computer corporation", 129_245, 73),
    article(12, "Texas State Capitol", "State capitol of the U.S. state of Texas", 29_695, 19),
    article(60, "Paramount Theatre (Austin, Texas)", "Theater and movie theater in Austin, Texas", 14_000, 1),
    article(13, "Pennybacker Bridge", "Bridge in Austin, Texas", 9_000, 5, [30.351, -97.797]), // in the next square
  ]);
  assert.equal(city, "Austin, Texas");
  assert.deepEqual(places.map((p) => p.title), ["Texas State Capitol", "Paramount Theatre (Austin, Texas)"]);
  const [capitol, theater] = places;
  assert.deepEqual([capitol.page, capitol.lat, capitol.lng, capitol.interest, capitol.label], [112, 30.27, -97.74, "sightseeing", "State capitol"]);
  assert.deepEqual([theater.interest, theater.label], ["activities", "Theater and movie theater"]);
  assert.deepEqual(toFoundPlace({ ...theater, id: "ChIJ-paramount" }), {
    id: "ChIJ-paramount", name: "Paramount Theatre", lat: 30.27, lng: -97.74, types: ["tourist_attraction"],
    typeLabel: "Theater and movie theater", address: null, rating: null, ratingCount: null,
  });
});

test("the best known come first, even when Wikipedia puts something small on top", () => {
  const { places } = parseSquare(cellOf({ lat: 40.77, lng: -73.97 }), [
    article(8, "Central Park Carousel", "Carousel in Central Park, New York", 9_000, undefined, [40.77, -73.97]),
    article(11, "Central Park", "Public park in Manhattan, New York", 284_000, 78, [40.77, -73.97]),
    article(5, "Metropolitan Museum of Art", "Art museum in New York City", 213_000, 85, [40.77, -73.97]),
    article(120, "Loeb Boathouse", "Restaurant in Central Park, New York", 12_000, 1, [40.77, -73.97]),
  ]);
  assert.deepEqual(places.map((p) => p.title), ["Metropolitan Museum of Art", "Central Park", "Central Park Carousel", "Loeb Boathouse"]);
  const richness = Object.fromEntries(places.map((p) => [p.title, p.richness]));
  assert.deepEqual([richness["Central Park"], richness["Loeb Boathouse"], richness["Central Park Carousel"]], [100, 55, 50]);
});

test("a stub about a place says little, and that's never less than nothing", () => {
  const [stub] = parseSquare(austin, [article(400, "Old Mill", "Watermill in Austin, Texas", 300)]).places;
  assert.deepEqual([stub.richness, Number.isFinite(stub.fame)], [12, true]);
});

test("each kind gets the icon that people know from Google's places", () => {
  const typesOf = (description: string, title = "It") => parseSquare(austin, [article(3, title, description, 5_000)]).places[0]?.types[0];
  assert.equal(typesOf("Art museum in Austin, Texas"), "museum");
  assert.equal(typesOf("Urban park in Austin, Texas"), "park");
  assert.equal(typesOf("Restaurant in Austin, Texas"), "restaurant");
  assert.equal(typesOf("Catholic cathedral in Texas, US"), "church");
  assert.equal(typesOf("Mosque in Paris, France"), "mosque");
  assert.equal(typesOf("Shinto shrine in Kyoto, Japan"), "place_of_worship");
  assert.equal(typesOf("Historic house in Texas, United States"), "historical_landmark");
  assert.equal(typesOf("Clock tower in London, England"), "historical_landmark");
  assert.equal(typesOf("Zoo in San Diego, California"), "zoo");
  assert.equal(typesOf("Skyscraper in Austin, Texas"), "tourist_attraction");
});

test("a mix-up is a place far away, or one with another name that nobody goes to see", () => {
  const house = { name: "Hirshfeld House", lat: 30.2719, lng: -97.7437 };
  const facts = (name: string, types: string[], lat: number | null = 30.2719) => ({ name, types, lat, lng: -97.7437 });
  assert.ok(couldBe(house, facts("Hirshfeld House and Cottage", ["point_of_interest"])));
  assert.ok(couldBe(house, facts("Henry's home", ["historical_landmark"])));
  assert.ok(couldBe(house, facts("Hirshfeld House", [], null)));
  assert.ok(couldBe({ ...house, name: "The House" }, facts("The House", ["lawyer"])));
  assert.ok(!couldBe(house, facts("Smith & Partners", ["lawyer", "point_of_interest"])));
  assert.ok(!couldBe(house, facts("Hirshfeld House", ["museum"], 30.31)));
  // "House" is in many names, so it doesn't count.
  assert.ok(!couldBe(house, facts("House of Law", ["lawyer"])));
  // Google may name a palace after who works there.
  assert.ok(couldBe({ ...house, name: "Palais Bourbon" }, facts("Assemblée nationale", ["government_office", "point_of_interest"])));
});

test("the next church down the road is a mix-up too", () => {
  const meters = (m: number) => 38.715 + m / 111_320;
  const at = { lat: 38.715, lng: -9.1247 };
  const facts = (name: string, types: string[], away: number) => ({ name, types, lat: meters(away), lng: at.lng });
  const church = { ...at, name: "Church of Santa Clara" };
  assert.ok(!couldBe(church, facts("Church of Nossa Senhora da Graça", ["church", "place_of_worship"], 600)));
  assert.ok(!couldBe(church, facts("Igreja de Nossa Senhora da Graça", ["church"], 600), ["Igreja de Santa Clara", "Klara-Kirche"]));
  assert.ok(!couldBe({ ...at, name: "Church of Nossa Senhora da Luz" }, facts("Igreja de Nossa Senhora da Graça", ["church"], 200)));
  assert.ok(!couldBe({ ...at, name: "Pantheon of the Old Kings" }, facts("National Pantheon", ["museum", "historical_landmark"], 200)));
  const wall = facts("Muslim Walls of Madrid", ["historical_landmark"], 400);
  assert.ok(!couldBe({ ...at, name: "Royal Palace of Madrid" }, { ...wall, locality: "Madrid, Community of Madrid, Spain" }));
  // One of Wikipedia's other names has to fit as a whole. This one is a sports hall next to the stadium.
  assert.ok(!couldBe({ ...at, name: "Pavilhão Fidelidade" }, facts("Estádio da Luz", ["stadium"], 190), ["Pavilhão da Luz Nº 1"]));
  // The same one can have another name at Google, or be written in another way.
  assert.ok(couldBe(church, facts("Convento das Irmãs", ["church", "place_of_worship"], 60)));
  assert.ok(couldBe(church, facts("Igreja de Santa Clara", ["church"], 400)));
  assert.ok(couldBe({ ...at, name: "Kennin-ji" }, facts("Kenninji Temple main entrance", ["buddhist_temple"], 400)));
  const town = { ...at, name: "Old Town Hall" };
  assert.ok(!couldBe(town, facts("Staroměstská radnice", ["historical_landmark"], 400)));
  assert.ok(couldBe(town, facts("Staroměstská radnice", ["historical_landmark"], 400), ["Altes Rathaus", "Staroměstská radnice"]));
  assert.ok(couldBe({ ...at, name: "Topkapı Palace" }, facts("Topkapi Sarayi", ["museum"], 400)));
  // In another alphabet, nobody can tell. Digits are in none.
  assert.ok(couldBe(church, facts("サンタ・クララ教会", ["church"], 400)));
  assert.ok(couldBe(town, facts("N서울타워", ["tourist_attraction"], 400)));
  assert.ok(!couldBe(town, facts("360", ["tourist_attraction"], 400)));
  // A park's pin can be anywhere in it, and there's hardly ever a second zoo.
  assert.ok(couldBe({ ...at, name: "Philosopher's Walk", interest: "outdoors" }, facts("Tetsugaku no Michi", ["tourist_attraction"], 700)));
  const zoo = { ...at, name: "Lisbon Zoo" };
  assert.ok(couldBe({ ...zoo, types: ["zoo"] }, facts("Jardim Zoológico", ["zoo", "point_of_interest"], 300)));
  assert.ok(!couldBe({ ...zoo, types: ["zoo"] }, facts("Museu da Cidade", ["museum"], 300)));
});

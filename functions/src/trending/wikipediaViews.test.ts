import { test } from "node:test";
import assert from "node:assert/strict";
import { articleName, articleUrl, categoryFor, mergeViews, parseSurroundings, toDailyCounts } from "./wikipediaViews";

test("articles about places get a category", () => {
  const kinds: [string, string, string | null][] = [
    ["Museum of Modern Art", "Art museum in Manhattan, New York", "museums"],
    ["Bryant Park", "Public park in Manhattan, New York", "outdoors"],
    ["Rockefeller Center", "Building complex in Manhattan, New York", "sightseeing"],
    ["Majestic Theatre (Broadway)", "Broadway theater in Manhattan, New York", "activities"],
    ["Katz's Delicatessen", "Restaurant in New York City", "food"],
    ["McSorley's Old Ale House", "Bar in Manhattan, New York", "drinks"],
    ["Village Vanguard", "Jazz club in New York City", "nightlife"],
    ["Strand Bookstore", "Bookstore in Manhattan, New York", "shopping"],
    ["Texas State Capitol", "State capitol building of the U.S. state of Texas", "sightseeing"],
    ["Lady Bird Lake", "Reservoir in Austin, Texas, United States", "outdoors"],
    ["Long Center for the Performing Arts", "Performing arts venue in Austin, Texas", "activities"],
    ["Sixth Street Historic District", "Historic district in Austin, Texas", "sightseeing"],
  ];
  for (const [title, description, want] of kinds) assert.equal(categoryFor(title, description), want, title);
});

test("events, transport, districts and companies are left out", () => {
  const no: [string, string][] = [
    ["2010 Times Square car bombing attempt", "Failed terrorist attack in New York City"],
    ["Times Square bombing", "Bombing in New York City"],
    ["Times Square–42nd Street station", "New York City Subway station complex"],
    ["Hell's Kitchen, Manhattan", "Neighborhood in Manhattan, New York"],
    ["42nd Street (Manhattan)", "Street in Manhattan, New York"],
    ["Paramount Global", "American media company"],
    ["Hippodrome Theatre", "Former theater in New York City"],
    ["List of museums in Manhattan", "Museum list"],
    ["Somewhere", ""],
    ["Austin, Texas", "Capital city of Texas, United States"],
    ["Texas Senate", "Upper house of the Texas Legislature"],
    ["Brackenridge Hospital", "Historic building in Austin, Texas"],
  ];
  for (const [title, description] of no) assert.equal(categoryFor(title, description), null, title);
});

test("the place decides the kind, not where it stands", () => {
  assert.equal(categoryFor("Carl Schurz Park", "Park near a museum in Manhattan"), "outdoors");
  assert.equal(categoryFor("Alice in Wonderland", "Sculpture in Central Park, New York"), "sightseeing");
});

test("a search answer becomes places and the areas they are in, best known first", () => {
  const page = (pageid: number, index: number, title: string, description?: string, coordinates: object[] | undefined = [{ lat: 40.754, lon: -73.984 }]) =>
    ({ pageid, ns: 0, index, title, description, coordinates });
  const out = parseSurroundings([
    page(1, 3, "Bryant Park", "Public park in Manhattan, New York"),
    page(2, 1, "New York City", "Most populous city in the United States"),
    page(3, 2, "Times Square", "Intersection and public square in Manhattan, New York"),
    page(4, 4, "SoHo, Manhattan", "Neighborhood in New York City"),
    page(5, 5, "Nowhere Park", "Park in New York City", []),
    page(6, 6, "Unknown"),
  ]);
  assert.deepEqual(out, {
    places: [
      { pageId: 3, title: "Times Square", lat: 40.754, lng: -73.984, category: "sightseeing" },
      { pageId: 1, title: "Bryant Park", lat: 40.754, lng: -73.984, category: "outdoors" },
    ],
    areas: ["New York City (Most populous city in the United States)", "SoHo, Manhattan (Neighborhood in New York City)"],
    city: "New York City",
  });
  assert.deepEqual(parseSurroundings([]), { places: [], areas: [], city: null });
});

test("views arrive in pieces and end with the last known day", () => {
  const views = new Map<number, Map<string, number | null>>();
  mergeViews({ query: { pages: [{ pageid: 1, pageviews: { "2026-12-21": 30, "2026-12-20": 20 } }, { pageid: 2 }] } }, views);
  mergeViews({ query: { pages: [{ pageid: 1, pageviews: { "2026-12-22": null, "2026-12-23": null, "2026-12-19": null } }] } }, views);
  assert.deepEqual([...views.keys()], [1]);
  assert.deepEqual(toDailyCounts(views.get(1)!), [null, 20, 30]);
});

test("article titles become names and safe links", () => {
  assert.deepEqual(["Bryant Park", "Majestic Theatre (Broadway)", "SoHo, Manhattan"].map(articleName), ["Bryant Park", "Majestic Theatre", "SoHo"]);
  assert.equal(articleUrl("Katz's Delicatessen"), "https://en.wikipedia.org/wiki/Katz's_Delicatessen");
  assert.equal(articleUrl("AC/DC Lane?"), "https://en.wikipedia.org/wiki/AC%2FDC_Lane%3F");
});

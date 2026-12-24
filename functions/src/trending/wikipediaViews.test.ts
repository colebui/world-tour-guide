import { test } from "node:test";
import assert from "node:assert/strict";
import { articleUrl, categoryFor, mergeViews, parseArticles, toDailyCounts } from "./wikipediaViews";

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
  ];
  for (const [title, description] of no) assert.equal(categoryFor(title, description), null, title);
});

test("the place decides the kind, not where it stands", () => {
  assert.equal(categoryFor("Carl Schurz Park", "Park near a museum in Manhattan"), "outdoors");
  assert.equal(categoryFor("Alice in Wonderland", "Sculpture in Central Park, New York"), "sightseeing");
});

test("a geosearch answer becomes articles", () => {
  const page = (over: object) => ({
    pageid: 1, ns: 0, title: "Bryant Park", description: "Public park in Manhattan, New York",
    coordinates: [{ lat: 40.754, lon: -73.984, primary: true, globe: "earth" }], ...over,
  });
  const out = parseArticles({ query: { pages: [page({}), page({ pageid: 2, coordinates: undefined }), page({ pageid: 3, description: undefined })] } });
  assert.deepEqual(out, [{ pageId: 1, title: "Bryant Park", description: "Public park in Manhattan, New York", lat: 40.754, lng: -73.984, category: "outdoors" }]);
  assert.deepEqual(parseArticles({ batchcomplete: true }), []);
});

test("views arrive in pieces and end with the last known day", () => {
  const views = new Map<number, Map<string, number | null>>();
  mergeViews({ query: { pages: [{ pageid: 1, pageviews: { "2026-12-21": 30, "2026-12-20": 20 } }, { pageid: 2 }] } }, views);
  mergeViews({ query: { pages: [{ pageid: 1, pageviews: { "2026-12-22": null, "2026-12-23": null, "2026-12-19": null } }] } }, views);
  assert.deepEqual([...views.keys()], [1]);
  assert.deepEqual(toDailyCounts(views.get(1)!), [null, 20, 30]);
});

test("article links are safe to open", () => {
  assert.equal(articleUrl("Katz's Delicatessen"), "https://en.wikipedia.org/wiki/Katz's_Delicatessen");
  assert.equal(articleUrl("AC/DC Lane?"), "https://en.wikipedia.org/wiki/AC%2FDC_Lane%3F");
});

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

// Real descriptions, as Wikipedia had them in December 2026.
test("the best-known sights count, whichever words describe them", () => {
  const kinds: [string, string, string][] = [
    ["Colosseum", "Ancient Roman amphitheater in Rome", "sightseeing"],
    ["Acropolis of Athens", "Ancient citadel above the city of Athens", "sightseeing"],
    ["Vatican Museums", "Museums of the Vatican City", "museums"],
    ["Capitoline Hill", "One of the seven hills of Rome, Italy", "outdoors"],
    ["White House", "Residence and workplace of the US president", "sightseeing"],
    ["United States Capitol", "Meeting place of the United States Congress", "sightseeing"],
    ["London Eye", "Observation wheel in London, England", "activities"],
    ["London Bridge", "1973 Thames road bridge in London", "sightseeing"],
    ["Regent Street", "Shopping street in London", "shopping"],
    ["Hagia Sophia", "Mosque and former church in Istanbul, Turkey", "sightseeing"],
    ["Les Deux Magots", "Café in the 6th arrondissement of Paris", "coffee"],
    ["Checkpoint Charlie", "Crossing point in the Berlin Wall", "sightseeing"],
    ["Prague astronomical clock", "Medieval astronomical clock in the Czech Republic", "sightseeing"],
    ["Santa Justa Lift", "Municipal elevator in Lisbon, Portugal", "sightseeing"],
    ["Temple Mount", "Religious site in Jerusalem", "sightseeing"],
    ["Philosopher's Walk", "Path in Kyoto, Japan", "outdoors"],
    ["Mission San Francisco de Asís", "18th-century Spanish mission in California", "sightseeing"],
    ["Barton Springs Pool", "Outdoor swimming pool in the United States", "outdoors"],
    ["Bellagio (resort)", "Luxury hotel and casino on the Las Vegas Strip", "nightlife"],
    ["Sydney Opera House", "Performing arts centre in Australia", "activities"],
    ["Sydney Football Stadium (2022)", "Multi-purpose stadium in Moore Park, New South Wales, Australia", "activities"],
  ];
  for (const [title, description, want] of kinds) assert.equal(categoryFor(title, description), want, title);
});

test("the name says what a place is when the description doesn't", () => {
  assert.equal(categoryFor("Times Square", "Intersection and area in Manhattan, New York"), "sightseeing");
  assert.equal(categoryFor("Union Square, Manhattan", "Intersection and neighborhood in New York City"), "sightseeing");
  assert.equal(categoryFor("Buckingham Palace", "Administrative headquarters of the British monarch"), "sightseeing");
  assert.equal(categoryFor("Strengthen the Arm of Liberty Monument (Austin, Texas)", "Replica of the Statue of Liberty in Austin, Texas, U.S."), "sightseeing");
  assert.equal(categoryFor("Petraki Monastery", ""), "sightseeing");
  // A name is only a name when the description says that it's something else.
  assert.equal(categoryFor("Alexis Park", "Hotel in Nevada, United States"), null);
  assert.equal(categoryFor("Inner Temple", "English legal professional body"), null);
  assert.equal(categoryFor("Donald Trump photo op at St. John's Church", "2020 controversial presidential photo op"), null);
  assert.equal(categoryFor("Siege of the Acropolis (1687)", "Part of the Morean War"), null);
});

test("a former place counts when it's something else now, or mostly still stands", () => {
  assert.equal(categoryFor("Tzistarakis Mosque", "Former mosque, now museum, in Athens, Greece"), "museums");
  assert.equal(categoryFor("Crissy Field", "Former U.S. Army airfield, now part of Golden Gate National Recreation Area"), "outdoors");
  assert.equal(categoryFor("SS Jeremiah O'Brien", "US cargo ship from World War II, now a museum ship"), "museums");
  assert.equal(categoryFor("Château de Vincennes", "Former fortress and royal residence in Val-de-Marne, France"), "sightseeing");
  assert.equal(categoryFor("Spanish Synagogue (Prague)", "Former synagogue in Prague, the Czech Republic"), "sightseeing");
  assert.equal(categoryFor("Carthay Circle Theatre", "Former movie palace in Los Angeles, California, USA (1926-69)"), null);
  assert.equal(categoryFor("The Mirage", "Defunct resort in Las Vegas"), null);
});

test("what is gone, only planned, or never was a place is left out", () => {
  const no: [string, string][] = [
    ["Tuileries Palace", "Royal and imperial palace in Paris (1564–1883)"],
    ["World Trade Center (1973–2001)", "Complex of buildings in New York City"],
    ["Salle Le Peletier", "Theatre of the Paris Opera from 1821 to 1873"],
    ["Crosby's Opera House", "Opera house in Chicago destroyed in 1871 great fire"],
    ["2 World Trade Center", "Planned skyscraper in Manhattan, New York"],
    ["National Stadium (Tokyo)", "Demolished stadium in Tokyo, Japan"],
    ["Notre-Dame fire", "2019 church fire in Paris, France"],
    ["MGM Grand fire", "1980 casino fire in Paradise, Nevada, US"],
    ["Chanel", "French fashion house"],
    ["House of Representatives (Japan)", "Lower house of Japan's National Diet"],
    ["Nevada's 1st congressional district", "U.S. House district for Nevada"],
    ["Hemiunu", "Ancient Egyptian prince and vizier"],
    ["Embassy of France, Berlin", "Diplomatic mission of France in Germany"],
  ];
  for (const [title, description] of no) assert.equal(categoryFor(title, description), null, title);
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

  const areasOf = (...of: [string, string][]) => parseSurroundings(of.map(([title, description], i) => page(i + 1, i + 1, title, description)));
  const louisiana = areasOf(["New Orleans", "Consolidated city-parish in Louisiana, US"], ["Gretna, Louisiana", "City in Louisiana, United States"],
    ["Storyville, New Orleans", "Former red-light district in Louisiana, US"], ["Nevada's 1st congressional district", "U.S. House district for Nevada"]);
  assert.equal(louisiana.city, "New Orleans");
  assert.deepEqual(louisiana.areas, ["New Orleans (Consolidated city-parish in Louisiana, US)", "Gretna, Louisiana (City in Louisiana, United States)"]);
  assert.equal(areasOf(["San Francisco", "City and county in California, US"]).city, "San Francisco");
  assert.deepEqual(areasOf(["Notting Hill", "Area of London, England"]).areas, ["Notting Hill (Area of London, England)"]);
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

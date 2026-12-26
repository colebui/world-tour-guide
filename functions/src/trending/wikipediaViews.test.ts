import { afterEach, test } from "node:test";
import assert from "node:assert/strict";
import { articleName, articleUrl, categoryFor, fetchSurroundings, mergeViews, parseSurroundings, toDailyCounts } from "./wikipediaViews";

const realFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = realFetch; });

const page = (pageid: number, index: number, title: string, description?: string, coordinates: object[] | undefined = [{ lat: 40.754, lon: -73.984 }]) =>
  ({ pageid, ns: 0, index, title, description, coordinates });
/** What articles with these titles and descriptions, best known first, say about where they are. */
function areasOf(...of: [string, string][]) {
  const { city, areas } = parseSurroundings(of.map(([title, description], i) => page(i + 1, i + 1, title, description)));
  return { city, areas };
}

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
    ["Café Moment bombing", "2002 Palestinian suicide bombing in Jerusalem"],
    ["Times Square–42nd Street station", "New York City Subway station complex"],
    ["Hell's Kitchen, Manhattan", "Neighborhood in Manhattan, New York"],
    ["Museum railway station", "Railway station in Sydney, Australia"],
    ["42nd Street (Manhattan)", "Street in Manhattan, New York"],
    ["Palais de Justice, Paris", "Courthouse in Paris, France"],
    ["Cambridge Tower", "Condominium in Austin, Texas"],
    ["Cabrini–Green Homes", "Public housing development in Chicago, Illinois, United States"],
    ["Paramount Global", "American media company"],
    ["Hippodrome Theatre", "Former theater in New York City"],
    ["List of museums in Manhattan", "Museum list"],
    ["Somewhere", ""],
    ["Austin, Texas", "Capital city of Texas, United States"],
    ["Miami Beach, Florida", "City in Florida, United States"],
    ["Texas Senate", "Upper house of the Texas Legislature"],
    ["Brackenridge Hospital", "Historic building in Austin, Texas"],
    ["Joralemon Street Tunnel", "Tunnel under the East River in New York City"],
    ["William Frantz Elementary School", "United States historic place"],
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
    ["Appian Way", "Ancient Roman road", "sightseeing"],
    ["The Bund", "Historical district in central Shanghai, China", "sightseeing"],
    ["Ruins of Saint Paul's", "Remnants of 17th-century church in Macau", "sightseeing"],
    ["Củ Chi tunnels", "Network of tunnels in Ho Chi Minh City, Vietnam", "sightseeing"],
    ["Philosopher's Walk", "Path in Kyoto, Japan", "outdoors"],
    ["Mission San Francisco de Asís", "18th-century Spanish mission in California", "sightseeing"],
    ["Barton Springs Pool", "Outdoor swimming pool in the United States", "outdoors"],
    ["Bellagio (resort)", "Luxury hotel and casino on the Las Vegas Strip", "nightlife"],
    ["Sydney Opera House", "Performing arts centre in Australia", "activities"],
    ["Sydney Football Stadium (2022)", "Multi-purpose stadium in Moore Park, New South Wales, Australia", "activities"],
    ["Metropolitan Opera", "Opera company in New York City", "activities"],
    ["Steppenwolf Theatre Company", "Theatre company in Chicago, Illinois, US", "activities"],
    ["Berlin Wall", "Cold War barrier around West Berlin (1961–1989)", "sightseeing"],
    ["Portuguese frigate Dom Fernando II e Glória", "Portuguese Navy sailing frigate (1843–1940)", "museums"],
    ["Notre-Dame de Paris", "Cathedral in Paris, France, built 1163–1345", "sightseeing"],
    ["Raphael Rooms", "Rooms in the Vatican frescoed by Raphael", "sightseeing"],
    ["Domus Augustana", "Part of the Palace of Domitian, Rome", "sightseeing"],
    ["Palazzo Barberini", "Palace in Rome now an art museum", "museums"],
    ["Hospital de Sant Pau", "Former hospital complex in Barcelona, Spain", "sightseeing"],
    ["1850 House", "Museum in Louisiana, United States", "museums"],
    ["Roppongi Hills", "Development project in Tokyo, Japan", "shopping"],
    ["Star Wars: Galaxy's Edge", "Themed area at Disneyland and Disney's Hollywood Studios", "activities"],
    ["Super Nintendo World", "Area in Universal theme parks", "activities"],
    ["Vail Ski Resort", "Ski resort in Vail, Colorado, US", "activities"],
    ["Uluru", "Sandstone monolith in the Northern Territory, Australia", "outdoors"],
    ["Great Barrier Reef", "Coral reef system in Queensland, Australia", "outdoors"],
    ["Wadi Rum", "Valley in southern Jordan", "outdoors"],
    ["Graceland", "Home of Elvis Presley in Memphis, Tennessee, US", "sightseeing"],
  ];
  for (const [title, description, want] of kinds) assert.equal(categoryFor(title, description), want, title);
});

test("a ruined city is a sight, not a town", () => {
  const ruins: [string, string][] = [
    ["Pompeii", "Ancient city near modern Naples, Italy"],
    ["Herculaneum", "Roman town destroyed by eruption of Mount Vesuvius"],
    ["Chichen Itza", "Pre-Columbian Maya city in Mexico"],
    ["Tikal", "Ruin of ancient Maya city in Guatemala"],
    ["Persepolis", "Ceremonial capital of the Achaemenid Empire"],
    ["Terracotta Army", "Collection of ancient Chinese military statues"],
  ];
  for (const [title, description] of ruins) {
    assert.equal(categoryFor(title, description), "sightseeing", title);
    assert.deepEqual(areasOf([title, description]), { city: null, areas: [] }, title);
  }
  assert.equal(categoryFor("Byzantium", "Ancient Greek city, forerunner of Constantinople"), null);
});

test("the name says what a place is when the description doesn't", () => {
  assert.equal(categoryFor("Times Square", "Intersection and area in Manhattan, New York"), "sightseeing");
  assert.equal(categoryFor("Union Square, Manhattan", "Intersection and neighborhood in New York City"), "sightseeing");
  assert.equal(categoryFor("Buckingham Palace", "Administrative headquarters of the British monarch"), "sightseeing");
  assert.equal(categoryFor("Marquis of Pombal Square", "Roundabout in Lisbon, Portugal"), "sightseeing");
  assert.equal(categoryFor("Church of the Pantanassa, Athens", "10th-century katholikon in Athens, Greece"), "sightseeing");
  assert.equal(categoryFor("Piccadilly Circus", "Road junction and public place in London, England"), "sightseeing");
  assert.equal(categoryFor("Palacio de la Autonomía", ""), "sightseeing");
  assert.equal(categoryFor("Petraki Monastery", ""), "sightseeing");
  assert.equal(categoryFor("Museo Nacional de San Carlos", ""), "museums");
  assert.equal(categoryFor("Rohm Theatre Kyoto", ""), "activities");
  assert.equal(categoryFor("National Museum of Archaeology, Lisbon", "Building in Lisbon, Lisbon District, Portugal"), "museums");
  assert.equal(categoryFor("Barton Springs", "United States historic place"), "outdoors");
  assert.equal(categoryFor("Hosomi Museum", "Mosque in Kyoto, Japan"), "museums"); // the name knows better
  assert.equal(categoryFor("Bondi Beach", "Suburb of Sydney, New South Wales, Australia"), "outdoors");
  assert.equal(categoryFor("Taksim Square", "District in Beyoğlu, Istanbul, Turkey"), "sightseeing");
  // A name is only a name when the description says that it's something else.
  assert.equal(categoryFor("Alexis Park", "Hotel in Nevada, United States"), null);
  assert.equal(categoryFor("Inner Temple", "English legal professional body"), null);
  assert.equal(categoryFor("Chatham House", "British think tank"), null);
  assert.equal(categoryFor("Donald Trump photo op at St. John's Church", "2020 controversial presidential photo op"), null);
  assert.equal(categoryFor("Siege of the Acropolis (1687)", "Part of the Morean War"), null);
});

test("a former place counts when it's something else now, or mostly still stands", () => {
  assert.equal(categoryFor("Tzistarakis Mosque", "Former mosque, now museum, in Athens, Greece"), "museums");
  assert.equal(categoryFor("Crissy Field", "Former U.S. Army airfield, now part of Golden Gate National Recreation Area"), "outdoors");
  assert.equal(categoryFor("SS Jeremiah O'Brien", "US cargo ship from World War II, now a museum ship"), "museums");
  assert.equal(categoryFor("Château de Vincennes", "Former fortress and royal residence in Val-de-Marne, France"), "sightseeing");
  assert.equal(categoryFor("Spanish Synagogue (Prague)", "Former synagogue in Prague, the Czech Republic"), "sightseeing");
  assert.equal(categoryFor("Carthay Circle Theatre", "Former movie palace in Los Angeles, California"), null);
  assert.equal(categoryFor("Tropicana Las Vegas", "Defunct casino and hotel in Nevada, United States"), null);
});

test("what is gone, only planned, or never was a place is left out", () => {
  const no: [string, string][] = [
    ["Tuileries Palace", "Royal and imperial palace in Paris (1564–1883)"],
    ["World Trade Center (1973–2001)", "Complex of buildings in New York City"],
    ["Salle Le Peletier", "Theatre of the Paris Opera from 1821 to 1873"],
    ["White City Stadium", "Stadium in London, England, 1908 to 1985"],
    ["Grand Guignol", "1897–1962 theatre in Paris, France"],
    ["Sands Hotel and Casino", "Historic hotel and casino in Nevada, United States"],
    ["Crosby's Opera House", "Opera house in Chicago destroyed in 1871 great fire"],
    ["2 World Trade Center", "Planned skyscraper in Manhattan, New York"],
    ["National Stadium (Tokyo)", "Demolished stadium in Tokyo, Japan"],
    ["St. Frances Cabrini Church (New Orleans)", "Roman Catholic Church, no longer extant"],
    ["Notre-Dame fire", "2019 church fire in Paris, France"],
    ["MGM Grand fire", "1980 casino fire in Paradise, Nevada, US"],
    ["Chanel", "French fashion house"],
    ["House of Representatives (Japan)", "Lower house of Japan's National Diet"],
    ["Nevada's 1st congressional district", "U.S. House district for Nevada"],
    ["Hemiunu", "Ancient Egyptian prince and vizier"],
    ["Embassy of France, Berlin", "Diplomatic mission of France in Germany"],
    ["French School at Athens", "Archaeological institute operating in Athens, Greece"],
    ["Prague Stock Exchange", "Czech Republic securities market organizer"],
  ];
  for (const [title, description] of no) assert.equal(categoryFor(title, description), null, title);
});

test("a search answer becomes places and the areas they are in, best known first", () => {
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

test("towns, the parts of a city and which city it is", () => {
  const louisiana = areasOf(["New Orleans", "Consolidated city-parish in Louisiana, US"], ["Gretna, Louisiana", "City in Louisiana, United States"],
    ["Harvey, Louisiana", "Census-designated place in Louisiana, United States"], ["Storyville, New Orleans", "Former red-light district in Louisiana, US"], ["Nevada's 1st congressional district", "U.S. House district for Nevada"]);
  assert.equal(louisiana.city, "New Orleans");
  assert.deepEqual(louisiana.areas, ["New Orleans (Consolidated city-parish in Louisiana, US)", "Gretna, Louisiana (City in Louisiana, United States)"]);

  const towns: [string, string][] = [["San Francisco", "City and county in California, US"], ["Üsküdar", "District and municipality in Istanbul, Turkey"],
    ["Boulogne-Billancourt", "Subprefecture and commune in Île-de-France, France"], ["Nice", "Prefecture of Alpes-Maritimes, Southern France"],
    ["Siena", "Comune in Tuscany, Italy"], ["Zermatt", "Place in Valais, Switzerland"], ["Delhi", "Megacity and union territory of India"],
    ["Hong Kong", "Special administrative region of China"], ["Vatican City", "Enclaved Holy See's independent city-state"],
    ["Key West", "Island and city in Florida, United States"], ["Key Largo, Florida", "Census-designated place in Florida, United States"],
    ["Gettysburg, Pennsylvania", "Borough in Pennsylvania, United States"], ["Red Bank, New Jersey", "Borough in Monmouth County, New Jersey, US"]];
  for (const [title, description] of towns) assert.equal(areasOf([title, description]).city, title);

  const parts: [string, string][] = [["Notting Hill", "Area of London, England"], ["Trastevere", "Rione of Rome in Lazio, Italy"],
    ["Coyoacán", "Borough in Mexico City, Mexico"], ["San Ángel", "Colonia in Mexico City, Mexico"], ["Lower Manhattan", "Southern part of Manhattan, New York City"], ["Union Square, San Francisco", "Neighborhood of San Francisco in California, United States"]];
  for (const [title, description] of parts) assert.deepEqual(areasOf([title, description]), { city: null, areas: [`${title} (${description})`] });

  const none = areasOf(["Greater Austin", "Metropolitan statistical area in Texas, United States"], ["Zócalo", "Plaza de la Constitución, Mexico City"],
    ["Constantinople", "Capital of the Byzantine and Ottoman Empires"], ["Heian-kyō", "Imperial capital of Japan from 794 to 1869"],
    ["Pege", "Town of ancient Thrace"], ["Chalcedon", "Town in Bithynia"], ["Troy", "Ancient city in northwest Asia Minor"],
    ["Deir Yassin", "Place in Jerusalem, Mandatory Palestine"], ["Ferndale Park", "Place in New South Wales, Australia"]);
  assert.deepEqual(none, { city: null, areas: [] });
});

test("where the city's own article is out of reach, its neighborhoods say which city it is", () => {
  const cityOf = (...of: [string, string][]) => areasOf(...of).city;
  const [hollywood, beverlyHills]: [string, string][] = [["Hollywood, Los Angeles", "Neighborhood in Los Angeles, California, US"], ["Beverly Hills, California", "City in California, United States"]];
  const losFeliz: [string, string] = ["Los Feliz, Los Angeles", "Neighborhood of Los Angeles in California, United States"];
  assert.equal(cityOf(hollywood, beverlyHills, losFeliz), "Los Angeles");
  assert.equal(cityOf(beverlyHills, hollywood, losFeliz), "Beverly Hills, California");
  // One alone can be wrong: "District of Portugal".
  assert.equal(cityOf(["Lisbon District", "District of Portugal"], ["Almada", "Municipality in Lisbon, Portugal"]), "Almada");
  assert.equal(cityOf(["Rosedale, Austin, Texas", "Neighborhood of Austin, Texas"], ["Wheatville, Austin", "Place in Texas, United States"]), null);
  assert.equal(cityOf(["Koreatown, Los Angeles", "Neighborhood in California, US"], ["Thai Town, Los Angeles", "Neighborhood in California, United States"]), null);
  // A province, the county of two small towns and a country aren't cities. A city stays one when it has a town for a district.
  assert.equal(cityOf(["Fish Hoek", "Suburb in Western Cape, South Africa"], ["Muizenberg", "Coastal town in the Western Cape, South Africa"],
    ["Marina da Gama", "Suburb in Western Cape, South Africa"]), "Muizenberg");
  assert.equal(cityOf(["Morningside Heights", "Neighborhood in New York City"], ["Edgewater, New Jersey", "Borough in Bergen County, New Jersey, US"],
    ["Cliffside Park, New Jersey", "Borough in Bergen County, New Jersey, US"]), "Edgewater, New Jersey");
  assert.equal(cityOf(["London Borough of Southwark", "London borough in United Kingdom"], ["London Borough of Lambeth", "London borough in the United Kingdom"]), null);
  assert.equal(cityOf(["Beşiktaş", "District of Istanbul, Turkey"], ["Şişli", "District and municipality in Istanbul, Turkey"], ["Ortaköy", "District in Istanbul, Turkey"]), "Istanbul");
});

test("a big city's articles are read only as far as they are needed", async () => {
  /** Neighborhoods and three parks. Every answer has more after it. */
  const answer = (n: number, whole: boolean, areas: number) => ({
    batchcomplete: whole || undefined,
    continue: { gsroffset: 500 * n },
    query: { pages: Array.from({ length: areas + 3 }, (_, i) => ({
      pageid: 100 * n + i, index: 100 * n + i, coordinates: [{ lat: 40.75, lon: -73.98 }],
      ...(i < areas ? { title: `Area ${n}.${i}`, description: "Neighborhood in New York City" } : { title: `Park ${n}.${i}`, description: "Park in New York City" }),
    })) },
  });
  /** Answers one request after the other. From the `fails`th on, Wikipedia is down. */
  const read = async (maxPlaces: number, { whole = (n: number): boolean => n > 0, areas = 8, fails = Infinity } = {}) => {
    let asked = 0;
    globalThis.fetch = (async () => ++asked < fails
      ? new Response(JSON.stringify(answer(asked, whole(asked), areas)), { headers: { "content-type": "application/json" } })
      : new Response("down", { status: 500 })) as typeof fetch;
    const found = await fetchSurroundings({ lat: 40.75, lng: -73.98 }, 8_000, maxPlaces);
    return [asked, found.places.length, found.areas.length];
  };
  assert.deepEqual(await read(3), [1, 3, 8]);
  assert.deepEqual(await read(4), [2, 4, 8]);
  assert.deepEqual(await read(3, { areas: 4 }), [2, 3, 8]);
  assert.deepEqual(await read(3, { whole: (n) => n > 1 }), [2, 3, 8], "an answer that isn't whole can lack a famous place's coordinates");
  assert.deepEqual(await read(4, { fails: 2 }), [2, 3, 8], "the best-known ones are there already");
  await assert.rejects(read(4, { fails: 1 }));
  await assert.rejects(read(4, { fails: 2, whole: () => false }));
});

test("an answer that comes in parts is put together", async () => {
  const parts = [
    { continue: { descriptioncontinue: "|" }, query: { pages: [page(1, 2, "Bryant Park"), page(2, 1, "New York City")] } },
    { batchcomplete: true, query: { pages: [{ pageid: 1, description: "Public park in Manhattan, New York" }, { pageid: 2, description: "Most populous city in the United States" }] } },
  ];
  globalThis.fetch = (async () => new Response(JSON.stringify(parts.shift()), { headers: { "content-type": "application/json" } })) as typeof fetch;
  const found = await fetchSurroundings({ lat: 40.75, lng: -73.98 }, 8_000, 200);
  assert.deepEqual([found.city, found.places.map((p) => p.title)], ["New York City", ["Bryant Park"]]);
});

test("when Wikipedia's search is too busy, it's asked again a little later", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let asked = 0;
  globalThis.fetch = (async () => ++asked < 6
    ? new Response('{"error":{"code":"cirrussearch-too-busy-error"}}', { headers: { "content-type": "application/json", "mediawiki-api-error": "cirrussearch-too-busy-error" } })
    : new Response(JSON.stringify({ batchcomplete: true, query: { pages: [page(1, 1, "New York City", "Most populous city in the United States")] } }), { headers: { "content-type": "application/json" } })) as typeof fetch;
  let done = false;
  const looking = fetchSurroundings({ lat: 40.75, lng: -73.98 }, 8_000, 200).finally(() => { done = true; });
  while (!done) { await new Promise((r) => setImmediate(r)); t.mock.timers.tick(15_000); }
  assert.deepEqual([(await looking).city, asked], ["New York City", 6]);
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

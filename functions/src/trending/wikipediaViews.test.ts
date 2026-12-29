import { afterEach, test } from "node:test";
import assert from "node:assert/strict";
import { articleName, articleUrl, categoryFor, fetchSurroundings, labelFrom, mergeViews, parseSurroundings, toDailyCounts } from "./wikipediaViews";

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
    ["Singapore", "Island country in Southeast Asia"],
    ["Fynbos", "Shrubland and heathland ecoregion of southwestern South Africa"],
    ["Fort Kinnaird", "Retail park in south-east Edinburgh, Scotland"],
    ["Joint Base San Antonio", "US military joint service installation near San Antonio, Texas, United States"],
    ["Fort de Romainville", "French fort used as a Nazi concentration camp in World War II"],
    ["William Frantz Elementary School", "United States historic place"],
    ["Samuda Estate", "Housing estate in Cubitt Town, London"],
    ["Sheung Chui Court", "Home Ownership Scheme housing estate in Hong Kong"],
    ["Isabella Stewart Gardner Museum theft", "1990 art theft in Boston, US"],
    ["2005 Toyota Grand Prix of Long Beach", "Motor car race"],
    ["Baldwin Hills Dam disaster", "1963 dam failure in Los Angeles, California"],
    ["Kampong Kapor Constituency", "Historical constituency in Singapore"],
    ["Mercatus Center", "American free-market-oriented think tank"],
    ["Charles River Bridge v. Warren Bridge", "1837 United States Supreme Court case"],
    ["Gillespie County Historical Society", "Historical society in Texas, United States"],
    ["Atlantic International University", "United States degree mill"],
    ["Little India", "Subzone of Rochor Planning Area in Singapore"],
    ["Hale Koa Hotel", "Armed Forces Recreation Center (AFRC) resort in Hawaii"],
  ];
  for (const [title, description] of no) assert.equal(categoryFor(title, description), null, title);
});

test("a label says what a place is, in a word or two", () => {
  const labels: [string, string | null][] = [
    ["Art museum in Manhattan, New York", "Art museum"],
    ["Stadium at the University of Texas", "Stadium"],
    ["Café in Vienna, Austria", "Café"],
    ["Historic site, exhibition hall in Paris, France", "Historic site, exhibition hall"],
    ["United States historic place", "Historic place"],
    ["state park in Texas", "State park"],
    ["Seat of the National Assembly in Paris, France", null],
    ["One of the seven hills of Rome", null],
    ["Group of buildings in New York City", null],
    ["Prefabricated corrugated iron structure used", null],
    ["", null],
  ];
  for (const [description, want] of labels) assert.equal(labelFrom(description), want, description);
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
    ["Canals of Amsterdam", "17th-century canals in the Netherlands; UNESCO World Heritage Site", "sightseeing"],
    ["Imperial Crypt", "Burial chamber beneath the Capuchin Church and monastery in Vienna, Austria", "sightseeing"],
    ["Spanish Riding School", "Traditional riding school in Vienna", "activities"],
    ["V&A Waterfront", "Commercial and residential part of Cape Town around the old harbour", "outdoors"],
    ["Riva degli Schiavoni", "Waterfront area in Venice, Italy", "outdoors"],
    ["Hạ Long Bay", "Bay in northern Vietnam", "outdoors"],
    ["Clouds Rest", "Prominent arête in Yosemite National Park", "outdoors"],
    ["Monument Valley", "Region of the Colorado Plateau, US", "outdoors"],
    ["Big Sur", "Coastal region of California, United States", "outdoors"],
    ["Amalfi Coast", "Coastal area in the Campania region, Italy", "outdoors"],
    ["Cinque Terre", "Rugged portion of coast on the Italian Riviera, Liguria", "outdoors"],
    ["Cape Reinga", "Northwesternmost tip of New Zealand", "outdoors"],
    ["Shiprock", "Monadnock in San Juan County, New Mexico", "outdoors"],
    ["Siwa Oasis", "Oasis in Matrouh, Egypt", "outdoors"],
    ["General Sherman Tree", "Giant sequoia in Giant Forest, California", "outdoors"],
    ["Concert Grove", "Section of Prospect Park in New York City", "outdoors"],
    ["Lesnes Abbey Woods", "Area of ancient woodland in southeast London, England", "outdoors"],
    ["Swaminarayan Akshardham (Delhi)", "Spiritual and cultural Mandir dedicated to harmony", "sightseeing"],
    ["Gurdwara Bangla Sahib", "Gurdwara in Delhi, India", "sightseeing"],
    ["Jantar Mantar", "Five early C18 observatories in India", "sightseeing"],
    ["Greyfriars Kirkyard", "Graveyard in Edinburgh, Scotland", "sightseeing"],
    ["Merlion", "Official mascot of Singapore", "sightseeing"],
    ["Namsangol Hanok Village", "Recreated village in Seoul, South Korea", "sightseeing"],
    ["Khan Market", "Neighbourhood in New Delhi, Delhi, India", "shopping"],
    ["Mozarthaus Vienna", "Mozart's residence from 1784 to 1787", "sightseeing"],
    ["Grove Christmas Tree", "Christmas tree in Los Angeles, California, USA", "sightseeing"],
    ["Château d'Écouen", "Château in Écouen, France", "sightseeing"],
    ["Fredericksburg in the Texas Hill Country AVA", "American Viticultural Area located in central Texas", "drinks"],
    ["Kunstareal", "Museum quarter in Munich, Germany", "museums"],
    ["MuseumsQuartier", "Cultural area in Vienna, Austria", "activities"],
    ["Sambadrome Marquês de Sapucaí", "Parade grounds in Rio de Janeiro, Brazil", "activities"],
    ["NEMO (museum)", "Science centre in Amsterdam, Netherlands", "museums"],
    ["Wavertree (ship)", "Iron-hulled sailing ship built in 1885", "museums"],
    ["HMS Victory", "1765 first-rate ship of the line of the Royal Navy", "museums"],
    ["Mary Rose", "English Tudor warship (1511–1545)", "museums"],
    ["RMS Queen Mary", "Former British ocean liner", "sightseeing"],
    ["Buckhorn Saloon & Museum (San Antonio)", "Wildlife exhibits, Shooting gallery, Texas Rangers exhibit in Texas, US", "museums"],
    ["Hermann Park Railroad", "Narrow-gauge railroad in Hermann Park, Houston, Texas", "activities"],
    ["Forest Park Carousel", "Carousel in Queens, New York", "activities"],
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

test("so do sights with a rarer word for what they are", () => {
  const kinds: Record<string, [string, string][]> = {
    sightseeing: [
      ["Royal Crescent", "Georgian crescent in Bath, Somerset"], ["Park Crescent, Brighton", "Terrace of houses in Brighton, East Sussex, UK"],
      ["Puente de la Mujer", "Footbridge in Buenos Aires, Argentina"], ["Madero Street", "Pedestrian street in Mexico City"],
      ["Gangaur Ghat", "Ghat in Udaipur, India"], ["Bagore Ki Haveli", "Haveli in Udaipur, Rajasthan, India"], ["Hakone Ropeway", "Ropeway in Japan"],
      ["John Fitzgerald Kennedy National Historic Site", "Birthplace and childhood home of John F. Kennedy"], ["Rydal Mount", "19th-century home of William Wordsworth"],
      ["Dorney Court", "Stately home in Buckinghamshire, England"], ["Windermere and Troutbeck", "National Trust property in Cumbria, England"],
      ["Boston Citgo sign", "Large sign in Boston, Massachusetts"], ["Jameson Distillery Bow St.", "Former Irish Whiskey distillery and a tourist attraction in Dublin, Ireland"],
      ["Begijnhof, Amsterdam", "One of the oldest inner courts in the city of Amsterdam"], ["Teylers Hofje", "Hofje in Haarlem, Netherlands with 24 houses"],
      ["Tom Quad", "One of the quadrangles of Christ Church, Oxford, England"], ["Gray's Inn", "One of the four Inns of Court in London, England"],
      ["Hampton Court Maze", "Hedge maze at Hampton Court Palace, UK"], ["Gothic Ruin, Frogmore", "Listed folly in Berkshire, England"],
      ["Teddington Lock", "Series of locks on the River Thames in London"], ["De Nieuwe Molen", "Oldest and largest extant mill in South Africa"],
      ["Canary Wharf", "Major business and financial district in London"], ["Clarke Quay", "Subzone of Singapore River Planning Area"],
      ["Sajikdan", "Neo-Confucian altar in Seoul, South Korea"], ["Anta de Adrenunes", "Megalithic site near Sintra, Portugal"],
      ["Tor San Michele (Rome)", "Italian watchtower"], ["Petersfriedhof Salzburg", "Burial site in Salzburg, Austria"],
      ["The King's, then Queen's stables", "Royal stables at Versailles, France"], ["Salon d'Hercule", "State room in the Château de Versailles"],
    ],
    outdoors: [
      ["The Wreck (surf spot)", "Surf spot in Byron Bay"], ["Helm Crag", "Fell located in the English Lake District"],
      ["Fairfield horseshoe", "Hillwalking route in the Lake District, England"], ["Spy Pond", "Kettle hole pond in Arlington, MA, US"],
      ["Loughrigg Tarn", "Body of water in Cumbria, England"], ["Richardson Bay", "Arm of San Francisco Bay"], ["Bay of Kotor", "Geographic region of Montenegro"],
    ],
    activities: [
      ["Thermae Bath Spa", "Commercial spa in Bath, Somerset"], ["Kà", "Cirque de Soleil show"], ["Portobello Swim Centre", "Leisure centre in Edinburgh, Scotland"],
      ["ISKATE", "Ice skating rink in Gurugram, India"], ["Fremantle Oval", "Football oval in Fremantle"], ["Disch Field", "Baseball field in Austin, Texas, US"],
      ["Royal Tennis Court, Hampton Court", "Real tennis court in London, England"], ["Circuito do Estoril", "Motorsport track in Portugal"],
    ],
    museums: [["Harry Ransom Center", "Archive at the University of Texas at Austin"]],
    drinks: [["The Churchill Arms", "Public house in London, England"], ["The Saloon", "Oldest saloon in San Francisco"], ["The Sloop Inn", "Inn in St Ives, Cornwall"]],
    food: [["Tail o' the Pup", "Hot dog stand in Los Angeles, California"]],
    shopping: [["Cowtown Guitars", "Vintage guitar shop in Las Vegas, Nevada"], ["Alice's Shop", "Gift shop based on Lewis Carroll's Alice franchise"]],
  };
  for (const [want, sights] of Object.entries(kinds)) for (const [title, description] of sights) assert.equal(categoryFor(title, description), want, title);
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
  assert.equal(categoryFor("Schackgalerie", ""), "museums");
  assert.equal(categoryFor("Ponte della Paglia", ""), "sightseeing");
  assert.equal(categoryFor("Campo Sant'Angelo", ""), "sightseeing");
  assert.equal(categoryFor("Senkō-ji", ""), "sightseeing");
  assert.equal(categoryFor("Nigatsu-dō", ""), "sightseeing");
  assert.equal(categoryFor("Bastion of Santo Domingo, Cartagena", ""), "sightseeing");
  assert.equal(categoryFor("Bakenesserkerk", ""), "sightseeing");
  assert.equal(categoryFor("Kim Bồng woodworking village", ""), "sightseeing");
  assert.equal(categoryFor("Kinderboekenmuseum", ""), "museums");
  assert.equal(categoryFor("Carpenter Performing Arts Center", ""), "activities");
  assert.equal(categoryFor("Grizzly Peak (Berkeley Hills)", "Summit in California, United States"), "outdoors");
  assert.equal(categoryFor("Fort Siloso", "Old coastal artillery site in Singapore"), "sightseeing");
  assert.equal(categoryFor("Edinburgh Vaults", "Chambers under the South Bridge"), "sightseeing");
  assert.equal(categoryFor("National Museum of Archaeology, Lisbon", "Building in Lisbon, Lisbon District, Portugal"), "museums");
  assert.equal(categoryFor("Barton Springs", "United States historic place"), "outdoors");
  assert.equal(categoryFor("Hosomi Museum", "Mosque in Kyoto, Japan"), "museums"); // the name knows better
  assert.equal(categoryFor("Bondi Beach", "Suburb of Sydney, New South Wales, Australia"), "outdoors");
  assert.equal(categoryFor("Taksim Square", "District in Beyoğlu, Istanbul, Turkey"), "sightseeing");
  // A name is only a name when the description says that it's something else.
  assert.equal(categoryFor("Alexis Park", "Hotel in Nevada, United States"), null);
  assert.equal(categoryFor("Inner Temple", "English legal professional body"), null);
  assert.equal(categoryFor("Chatham House", "British think tank"), null);
  assert.equal(categoryFor("Fort Sam Houston", "US Army post in San Antonio, Texas"), null);
  assert.equal(categoryFor("Sunset Junction", "Informal portion of Silver Lake, Los Angeles"), null);
  assert.equal(categoryFor("Japan Coast Guard", "Coast guard of Japan"), null);
  assert.equal(categoryFor("Campo de Benfica", "Football grass field in Lisbon, Portugal"), null);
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
    ["Palace of Whitehall", "English royal residence in London (1530–1698)"],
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

  const towns: [string, string][] = [["San Francisco", "City and county in California, US"], ["Bodrum", "District and municipality in Muğla, Turkey"],
    ["Boulogne-Billancourt", "Subprefecture and commune in Île-de-France, France"], ["Nice", "Prefecture of Alpes-Maritimes, Southern France"],
    ["Siena", "Comune in Tuscany, Italy"], ["Zermatt", "Place in Valais, Switzerland"], ["Delhi", "Megacity and union territory of India"],
    ["Hong Kong", "Special administrative region of China"], ["Vatican City", "Enclaved Holy See's independent city-state"],
    ["Key West", "Island and city in Florida, United States"], ["Key Largo, Florida", "Census-designated place in Florida, United States"],
    ["Gettysburg, Pennsylvania", "Borough in Pennsylvania, United States"], ["Red Bank, New Jersey", "Borough in Monmouth County, New Jersey, US"]];
  for (const [title, description] of towns) assert.equal(areasOf([title, description]).city, title);
  assert.equal(areasOf(["Nara (city)", "Core city in Kansai, Japan"]).city, "Nara");

  const parts: [string, string][] = [["Kerameikos", "Area of Athens, Greece"], ["Trastevere", "Rione of Rome in Lazio, Italy"],
    ["Outremont, Quebec", "Borough of Montreal in Quebec, Canada"], ["Colonia Americana", "Colonia in Guadalajara, Jalisco, Mexico"], ["West Side, Chicago", "Western part of Chicago, Illinois, US"],
    ["Nankin-machi", "Chinatown of Kobe, Japan"], ["Dorsoduro", "One of the six sestieri of Venice, historical neighbourhood"],
    ["Armenian Quarter", "One of the four traditional quarters of Jerusalem's Old City"], ["River Oaks, Houston", "Subdivision in Texas, USA"], ["Union Square, San Francisco", "Neighborhood of San Francisco in California, United States"]];
  for (const [title, description] of parts) assert.deepEqual(areasOf([title, description]), { city: null, areas: [`${title} (${description})`] });

  const none = areasOf(["Greater Austin", "Metropolitan statistical area in Texas, United States"], ["Zócalo", "Plaza de la Constitución, Mexico City"],
    ["Constantinople", "Capital of the Byzantine and Ottoman Empires"], ["Heian-kyō", "Imperial capital of Japan from 794 to 1869"],
    ["Pege", "Town of ancient Thrace"], ["Chalcedon", "Town in Bithynia"], ["Troy", "Ancient city in northwest Asia Minor"],
    ["Sizzlers massacre", "2003 violence against the queer community in Cape Town, South Africa"], ["Chavonnes Battery", "Historical fortification protecting Cape Town, South Africa"],
    ["East Bay Municipal Utility District", "Public utility district in California"], ["Peralta Community College District", "Community college district in California, USA"],
    ["Deir Yassin", "Place in Jerusalem, Mandatory Palestine"], ["Ferndale Park", "Place in New South Wales, Australia"]);
  assert.deepEqual(none, { city: null, areas: [] });
});

test("where the city's own article is out of reach, its neighborhoods say which city it is", () => {
  const cityOf = (...of: [string, string][]) => areasOf(...of).city;
  const [hollywood, beverlyHills]: [string, string][] = [["Hollywood, Los Angeles", "Neighborhood in Los Angeles, California, US"], ["Beverly Hills, California", "City in California, United States"]];
  const losFeliz: [string, string] = ["Los Feliz, Los Angeles", "Neighborhood of Los Angeles in California, United States"];
  assert.equal(cityOf(hollywood, beverlyHills, losFeliz), "Los Angeles");
  // The best-known area of all is a town: it's the city, unless half of them say they're in another one.
  assert.equal(cityOf(beverlyHills, hollywood, losFeliz), "Los Angeles");
  assert.equal(cityOf(beverlyHills, hollywood, losFeliz, ["Culver City, California", "City in California, United States"], ["Inglewood, California", "City in California, United States"]), "Beverly Hills, California");
  assert.equal(cityOf(["Jollyville, Texas", "CDP in Texas, United States"], ["Canyon Creek, Austin, Texas", "Neighborhood in Austin, Texas"],
    ["North Burnet–Gateway, Austin, Texas", "Neighborhood of Austin, Texas"], ["Waters Park, Texas", "Village near Austin, Texas"]), "Austin");
  assert.equal(cityOf(["Avellaneda", "City in Buenos Aires, Argentina"], ["San Telmo, Buenos Aires", "Neighborhood of Buenos Aires in C1, Argentina"], ["La Boca", "Barrio in Buenos Aires, Argentina"]), "Buenos Aires");
  assert.equal(cityOf(["Jerusalem", "City in the Southern Levant"], ["Sheikh Jarrah", "Neighborhood in East Jerusalem"], ["Silwan", "Neighborhood in East Jerusalem"]), "Jerusalem");
  assert.equal(cityOf(["Austin, Texas", "Capital city of Texas, United States"], ["Rosedale, Austin, Texas", "Neighborhood of Austin, Texas"], ["Blackland, Austin, Texas", "Neighborhood in Austin, Texas"]), "Austin, Texas");
  // One alone can be wrong: "District of Portugal".
  assert.equal(cityOf(["Lisbon District", "District of Portugal"], ["Almada", "Municipality in Lisbon, Portugal"]), "Almada");
  assert.equal(cityOf(["Rosedale, Austin, Texas", "Neighborhood of Austin, Texas"], ["Wheatville, Austin", "Place in Texas, United States"]), null);
  assert.equal(cityOf(["Koreatown, Los Angeles", "Neighborhood in California, US"], ["Thai Town, Los Angeles", "Neighborhood in California, United States"]), null);
  // A province, the county of two small towns and a country aren't cities. A city stays one when it has a town for a district.
  assert.equal(cityOf(["Fish Hoek", "Suburb in Western Cape, South Africa"], ["Muizenberg", "Coastal town in the Western Cape, South Africa"],
    ["Marina da Gama", "Suburb in Western Cape, South Africa"]), "Muizenberg");
  assert.equal(cityOf(["Morningside Heights", "Neighborhood in New York City"], ["Edgewater, New Jersey", "Borough in Bergen County, New Jersey, US"],
    ["Cliffside Park, New Jersey", "Borough in Bergen County, New Jersey, US"]), "Edgewater, New Jersey");
  assert.equal(cityOf(["London Borough of Southwark", "London borough in United Kingdom"], ["London Borough of Lambeth", "London borough in the United Kingdom"]), "London");
  assert.equal(cityOf(["Beşiktaş", "District of Istanbul, Turkey"], ["Şişli", "District and municipality in Istanbul, Turkey"], ["Ortaköy", "District in Istanbul, Turkey"]), "Istanbul");
  assert.equal(cityOf(["Orchard Road", "Planning Area in Central Region, Central Area, Singapore"], ["Downtown Core", "Planning area in Central Region, Singapore"],
    ["Chinatown, Singapore", "Neighborhood in Singapore, subzone of Outram"], ["Geylang", "Planning Area and HDB town in Central Region, Singapore"]), "Singapore");
  assert.equal(cityOf(["Jumeirah", "Community in Emirate of Dubai, United Arab Emirates"], ["Al Barsha", "Community in Dubai, United Arab Emirates"]), "Dubai");
  assert.equal(cityOf(["Sloten, Amsterdam", "Village and neighborhood of Amsterdam in North Holland, Netherlands"], ["De Aker", "Neighborhood of Amsterdam in North Holland, Netherlands"]), "Amsterdam");
  assert.equal(cityOf(["New Town, Prague", "Quarter in the city of Prague, Czech Republic"], ["Vršovice", "Quarter in Prague 10, Czech Republic"]), "Prague");
  assert.equal(cityOf(["Schwabing", "Borough in the northern part of Munich, Germany"], ["Maxvorstadt", "Borough of Munich"]), "Munich");
  assert.equal(cityOf(["Government Center, Boston", "Area in downtown Boston, Massachusetts"], ["Jamaica Plain", "Neighborhood in Boston"]), "Boston");
  assert.equal(cityOf(["Castello, Venice", "Quarter of Venice"], ["Riva degli Schiavoni", "Waterfront area in Venice, Italy"]), "Venice");
  // One mention of a big city is enough.
  assert.equal(cityOf(["Üsküdar", "District and municipality in Istanbul, Turkey"]), "Istanbul");
  assert.equal(cityOf(["Harajuku", "District in Shibuya, Tokyo, Japan"], ["Daikanyamachō, Shibuya", "District in Shibuya, Tokyo, Japan"]), "Tokyo");
  assert.equal(cityOf(["Chembur", "Suburb in Mumbai Suburban, Maharashtra, India"]), "Mumbai");
  assert.equal(cityOf(["Coyoacán", "Borough in Mexico City, Mexico"]), "Mexico City");
  assert.equal(cityOf(["Kasımpaşa, Beyoğlu", "Neighborhood in İstanbul, Türkiye"]), "Istanbul");
  assert.equal(cityOf(["Harlem", "Neighborhood of Manhattan in New York City"], ["Hamilton Heights", "Neighborhood of Manhattan in New York City"]), "New York City");
  assert.equal(cityOf(["Zona Rosa, Mexico City", "Neighborhood in Cuauhtémoc, Mexico City, Mexico"], ["Colonia Roma", "Neighborhood in Cuauhtémoc, Mexico City, Mexico"]), "Mexico City");
  assert.equal(cityOf(["Sampheng", "Neighborhood in Samphanthawong district, Bangkok, Thailand"]), "Bangkok");
  assert.equal(cityOf(["Karol Bagh", "Neighbourhood in Central Delhi, Delhi, India"], ["New Delhi", "Capital city of India"]), "New Delhi");
  assert.equal(cityOf(["Sonipat", "City northwest of Delhi, India"]), "Sonipat");
  // Parts of London call themselves towns, and say in which part of London they are. Not every London is that one.
  assert.equal(cityOf(["Greenwich", "Town in south-east London, United Kingdom"]), "London");
  assert.equal(cityOf(["Croydon", "Town in South London, England"], ["Addiscombe", "Area of South London, England"], ["Caterham", "Town in Surrey, England"]), "London");
  assert.equal(cityOf(["London Borough of Bexley", "London borough in United Kingdom"], ["Dartford", "Town in Kent, England"]), "Dartford");
  assert.equal(cityOf(["Wembley", "Town in the London Borough of Brent, England"]), "London");
  assert.equal(cityOf(["Canning Town", "District in Newham, East London, England"]), "London");
  assert.equal(cityOf(["Slough", "Town 20 miles west of London, England"]), "Slough");
  assert.equal(cityOf(["Watford", "Town in Hertfordshire, England, 15 miles northwest of London"], ["Bushey", "Town in Hertfordshire, England"]), "Watford");
  assert.equal(cityOf(["Potters Bar", "Town in Hertfordshire north of London, England"], ["Cuffley", "Village in Hertfordshire north of London, England"]), "Potters Bar");
  assert.equal(cityOf(["Mystic, Connecticut", "Village in New London County, Connecticut"], ["Groton, Connecticut", "Town in New London County, Connecticut"]), "Mystic, Connecticut");
  assert.equal(cityOf(["Beacon Bay", "Suburb of East London, in Eastern Cape, South Africa"], ["Vincent", "Suburb of East London, South Africa"]), "East London");
  // Towns that name their district, county or province.
  assert.equal(cityOf(["Port Douglas", "Town in Queensland, Australia"], ["Killaloe, Queensland", "Suburb of Shire of Douglas, Queensland, Australia"], ["Bonnie Doon, Queensland", "Suburb of Shire of Douglas, Queensland, Australia"]), "Port Douglas");
  assert.equal(cityOf(["Cherwell District", "Non-metropolitan district in Oxfordshire, England"], ["Oxford", "City and district in Oxfordshire, England"], ["Vale of White Horse", "Non-metropolitan district in Oxfordshire, England"]), "Oxford");
  assert.equal(cityOf(["Mohandiseen", "Planned community in Giza Governorate, Egypt"], ["Downtown Cairo", "Commercial district of Cairo, Egypt"], ["Dokki", "District in Giza Governorate, Egypt"], ["El Manial", "District of Cairo, in Egypt"]), "Cairo");
  assert.equal(cityOf(["Betws-y-Coed", "Village and community in Conwy, Wales"], ["Capel Curig", "Village and community in Conwy, Wales"]), "Betws-y-Coed");
  assert.equal(cityOf(["Bourton-on-the-Water", "Village in the Cotswold district of Gloucestershire, England"], ["Stow-on-the-Wold", "Market town in the Cotswold district of Gloucestershire, England"]), "Bourton-on-the-Water");
  assert.equal(cityOf(["Kaş", "Town and district of Antalya Province, Turkey"], ["Demre", "Town and district of Antalya Province, Turkey"]), "Kaş");
  assert.equal(cityOf(["Miami metropolitan area", "Metropolis in the U.S. state of Florida"], ["Fort Lauderdale, Florida", "City in Florida, United States"], ["Melrose Park (Fort Lauderdale)", "Neighborhood in Broward, Florida, United States"], ["Riverland Village", "Neighborhood in Broward, Florida, United States"]), "Fort Lauderdale, Florida");
  assert.equal(cityOf(["Scheveningen", "District of The Hague in South Holland, Netherlands"], ["Benoordenhout", "Neighborhood of The Hague in South Holland, Netherlands"]), "The Hague");
  assert.equal(cityOf(["Norma Triangle", "Neighborhood in West Hollywood, California"], ["West Hollywood West", "Neighborhood in West Hollywood, California"]), "West Hollywood");
  assert.equal(cityOf(["Ocean Beach", "Neighborhood in New London, Connecticut"], ["Quaker Hill", "Neighborhood in New London, Connecticut"]), "New London");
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

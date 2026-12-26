import { test } from "node:test";
import assert from "node:assert/strict";
import { Timestamp } from "firebase-admin/firestore";
import { closestName, pickMatch, sameDoor, sameName } from "./matchPlace";

test("names match when one says everything the other does", () => {
  const same: [string, string][] = [
    ["The Blue Door", "Blue Door Bar & Grill"], ["Café Central", "Cafe Central"], ["McSorley's", "McSorley's Old Ale House"],
    ["The Pub", "The Pub"], ["Museum of Modern Art", "The Museum of Modern Art"],
    ["The Low Down", "Lowdown Lounge"], ["Buzz Mill", "Buzzmill Coffee"], ["ShowPony", "Show Pony"], ["Lowbar", "Low Bar"], ["The Pourhouse", "Pour House Pub"],
  ];
  const other: [string, string][] = [
    ["The Blue Door", "The Red Door"], ["The Pub", "The Bar"], ["", "The Pub"], ["Old Pier", "New Pier"], ["Low Down", "Lowdowner"], ["Buzz Mill", "Buzz Lightyear"],
    ["The Pub", "Pub on Penn"], ["Lowbar", "Low Barn"],
  ];
  for (const [a, b] of same) assert.deepEqual([sameName(a, b), sameName(b, a)], [true, true], `${a} / ${b}`);
  for (const [a, b] of other) assert.deepEqual([sameName(a, b), sameName(b, a)], [false, false], `${a} / ${b}`);
});

test("behind the same door two names may share only their first word and half of the others", () => {
  const at = (name: string, address: string) => ({ name, address });
  const same: [string, string, string, string][] = [
    ["Oddwood Ales", "3108 Manor Rd, Austin", "Oddwood Brewing", "3108 Manor Rd, Austin, TX 78723, USA"],
    ["Meanwhile Brewing Co.", "3901 Promontory Point Dr, Austin", "Meanwhile Brewing Company", "3901 Promontory Point Dr suite 2, Austin, TX 78744, USA"],
    ["Rio Azul", "Rua Direita 12B, Lisboa", "Rio Grande", "R. Direita 12, 1200-041 Lisboa, Portugal"],
    ["Cidercade Austin", "600 E Riverside Dr, Austin", "Cidercade Arcade and Cidery", "600 E Riverside Dr, Austin, TX 78704, USA"],
    // In some countries the number has commas around it.
    ["Garage Beer Co", "Carrer del Consell de Cent 261, Barcelona", "Garage Brewing", "Carrer del Consell de Cent, 261, Eixample, 08011 Barcelona, Spain"],
    ["Trilha Cervejaria", "Rua Apinajés 137, São Paulo", "Trilha Fermentaria", "R. Apinajés, 137 - Perdizes, São Paulo - SP, 05017-000, Brazil"],
  ];
  const other: [string, string, string, string][] = [
    ["Oddwood Ales", "3108 Manor Rd, Austin", "Oddwood Brewing", "3108 Rock Rose Ave, Austin, TX 78758, USA"],
    // Without a house number the ZIP code or the district isn't one.
    ["Oddwood Ales", "Manor Rd, Austin, TX 78723", "Oddwood Brewing", "Manor Rd, Austin, TX 78723, USA"],
    ["Gasthaus Krone", "Marktstraße, 53111 Bonn", "Gasthaus Adler", "Marktstraße, 53111 Bonn, Germany"],
    ["The Old Storehouse", "Crown Alley, Temple Bar, Dublin 2", "The Old Mill", "Merchants Arch, Temple Bar, Dublin 2, Ireland"],
    ["Oddwood Ales", "E 4th St, Austin", "Oddwood Brewing", "4 Manor Rd, Austin, TX 78723, USA"],
    // The number alone isn't the door, and in some streets the first number is the street's.
    ["Casa González", "Calle de León 12, Madrid", "Casa Labra", "Calle de Tetuán 12, 28013 Madrid, Spain"],
    ["Casa do Cais", "Av. 24 de Julho 68, Lisboa", "Casa do Peixe", "Av. 24 de Julho 49, 1200-479 Lisboa, Portugal"],
    ["Casa do Cais", "Av. 24 de Julho, Lisboa", "Casa do Peixe", "Av. 24 de Julho 49, 1200-479 Lisboa, Portugal"],
    ["Tasca do Chico", "Rua dos Remédios 39, Lisboa", "Tasca do Jaime", "R. dos Fanqueiros 39, 1100-227 Lisboa, Portugal"],
    ["Gasthaus Krone", "Berliner Str. 5, Bonn", "Gasthaus Adler", "Kölner Str. 5, 53111 Bonn, Germany"],
    ["Zum Hirsch", "Berliner Straße 12, Bonn", "Zum Löwen", "Kölner Straße 12, 53111 Bonn, Germany"],
    ["Casa Pepe", "Calle del Prado, 12, Madrid", "Casa Luis", "C. del Pez, 12, Centro, 28004 Madrid, Spain"],
    // Neighbors in one building.
    ["The Drawing Room", "12 S Michigan Ave, Chicago", "Game Room", "12 S Michigan Ave, Chicago, IL 60603, USA"],
    ["Karaoke Kan", "11 W 32nd St, New York", "Karaoke Duet", "11 W 32nd St, New York, NY 10001, USA"],
    ["3TEN ACL Live", "310 W Willie Nelson Blvd, Austin", "ACL Live at The Moody Theater", "310 W Willie Nelson Blvd, Austin, TX 78701, USA"],
    ["Rain Dance Saloon", "12 Main St, Austin", "Rain Forest Bakery", "12 Main St, Austin, TX 78701, USA"],
    ["Austin Karaoke", "12 Main St, Austin", "Austin Dental", "12 Main St, Austin, TX 78701, USA"],
    ["Main Street Taps", "12 Main St, Austin", "Main Dental", "12 Main St, Austin, TX 78701, USA"],
    ["The Pub", "12 Main St, Austin", "The Shop", "12 Main St, Austin, TX 78701, USA"],
    ["The Music Room", "12 Main St, Austin", "The Comedy Club", "12 Main St, Austin, TX 78701, USA"],
    ["Comedy Mothership", "12 Main St, Austin", "Comedy Dungeon", "12 Main St, Austin, TX 78701, USA"],
    ["MK Karaoke", "12 Main St, Austin", "MK Nails", "12 Main St, Austin, TX 78701, USA"],
  ];
  const isSame = ([a, x, b, y]: [string, string, string, string]) => [sameDoor(at(a, x), at(b, y)), sameDoor(at(b, y), at(a, x))];
  assert.deepEqual([same.filter((row) => isSame(row).includes(false)), other.filter((row) => isSame(row).includes(true))], [[], []]);
});

test("an answer belongs to the place with the closest name, because neighbors share words", () => {
  const asked = ["Brooklyn Bridge", "Brooklyn Bridge Park", "Central Park Zoo"];
  const about = (name: string) => closestName(name, asked);
  assert.deepEqual(["Brooklyn Bridge", "The Brooklyn Bridge", "brooklyn bridge park", "Brooklyn Bridge Park, Pier 1", "Central Park Zoo", "High Line"].map(about),
    ["Brooklyn Bridge", "Brooklyn Bridge", "Brooklyn Bridge Park", "Brooklyn Bridge Park", "Central Park Zoo", undefined]);
});

test("the match is the first open place with that name nearby, or else why there is none", () => {
  const now = Timestamp.now();
  const place = (id: string, name: string, over: object = {}) =>
    ({ id, displayName: { text: name }, location: { latitude: 30.25, longitude: -97.75 }, businessStatus: "OPERATIONAL", ...over });
  const wanted = { name: "The Blue Door", address: "12 Main St, Austin", near: { lat: 30.26, lng: -97.74 }, maxMeters: 5_000 };
  const pick = (places: unknown[], over: object = {}) => {
    const match = pickMatch({ places }, { ...wanted, ...over }, now);
    return typeof match === "string" ? match : match.placeId;
  };
  assert.deepEqual(pickMatch({ places: [place("a", "Blue Door")] }, wanted, now),
    { placeId: "a", lat: 30.25, lng: -97.75, cell: "302_-978", locatedAt: now });
  const [red, burnedDown] = [place("red", "Red Door"), place("closed", "Blue Door", { businessStatus: "CLOSED_TEMPORARILY" })];
  const far = place("far", "Blue Door", { location: { latitude: 31, longitude: -97.75 } });
  assert.equal(pick([red, burnedDown, far, place("ok", "Blue Door Bar"), place("second", "Blue Door")]), "ok");
  // Half of the name counts at the same address, but not beside a place that has all of it, open or closed.
  const half = place("half", "Blue Lounge & Eatery", { formattedAddress: "12 Main St, Austin, TX 78701, USA" });
  assert.deepEqual([[half], [half, far], [half, place("ok", "Blue Door")], [half, burnedDown]].map((places) => pick(places)), ["half", "half", "ok", "closed"]);
  assert.equal(pick([burnedDown], { closedToo: true }), "closed");
  assert.deepEqual([[red, burnedDown, far], [far, red], [red], [], [{}]].map((places) => pick(places)),
    ["closed", "too far", "another name", "not on the map", "not on the map"]);
  assert.equal(pickMatch({}, wanted, now), "not on the map");
});

// Looks for names that locals say differently in the guides that were written ahead. Reads only, asks nobody, costs nothing.
//   node find-names.mjs <functions folder, built> <folder with guides/> [<another one>]
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";

const NAMES = {
  "Austin|San Antonio|Houston|Dallas": "Gruene, Guadalupe, Manchaca, Menchaca, Burnet, Koenig, Mueller, Pedernales, Bexar, Boerne, Nueces, Brazos, Bowie, Seguin, Seguín, Llano, Blanco, Buda, Lavaca, Balcones, Del Valle, Kuykendahl, Bissonnet, Braunfels, Fuqua, Refugio, Palestine, Nacogdoches, Mexia, Uvalde, Umlauf, Menil, Guenther, Menger, Huebner, Joppa, Manor Road, Elgin, Westheimer, Bouldin, Medina, Leander, Waxahachie, Dealey, Goliad, Hueco, Iraan, Driscoll, Zavala, Bastrop, Tejas, Neches, Sabine, Ney, Pease, Heuermann, Kerbey, Schoch, Scholz, Kreische, Wurstfest, Steves, Ima, Wyly, Meyerson",
  "New York City": "Houston Street, East Houston, West Houston, Houston, Kosciuszko, Goethals, Schermerhorn, Spuyten Duyvil, Coenties, Greenwich, Carnegie, Dyckman, Desbrosses, Vesey, Riis, Vaux, Goelet, Joralemon, Stuyvesant, Gansevoort, Duane, Gowanus, Breuer, Roebling, Olmsted, Renwick, Verrazzano, Van Wyck, Schomburg, Bowery, Delancey, Bleecker, Chrystie, Tisch, Pulaski, Staats, Juilliard, Koch, Lafayette, Cortlandt, Tompkins, Arverne",
  "London": "Southwark, Marylebone, Holborn, Leicester, Grosvenor, Berkeley, Pall Mall, Thames, Greenwich, Cadogan, Beauchamp, Deptford, Clapham, Fulham, Balham, Tottenham, Streatham, Eltham, Woolwich, Dulwich, Chiswick, Ruislip, Isleworth, Wapping, Aldwych, Gough, Pepys, Cholmondeley, Soane, Bazalgette, Geffrye, Clerkenwell, Ely, Derby, Berkshire, Hertford, Hertfordshire, Edinburgh, Warwick, Norwich, Worcester, Gloucester, Salisbury, Shrewsbury, Marlborough, Buccleuch, Cowper, Cockburn, Magdalen, Rotherhithe, Vauxhall, Theobalds, Homerton, Southwell, Lewisham, Bermondsey, Bohun, Lacock, Alnwick, Belvoir, Durham, Reading, Slough, Hainault, Charing, Plaistow, Inigo, Strachey, Ralph, Buckingham, Birmingham, Nottingham, Twickenham, Lothbury, Glamis, Kew",
  "San Francisco": "Gough, Noe, Vallejo, Kearny, Arguello, Ghirardelli, Marin, Clement, Caen, Haight, Geary, Ulloa, Palou, Cabrillo, Leidesdorff, Sutro, Steiner, Junipero, Tiburon, Suisun, Farallon, Coit, Buena Vista, Yerba Buena, Beale, de Young, Portola, Taraval",
  "Chicago": "Goethe, Devon, DuSable, du Sable, Des Plaines, Throop, Paulina, Racine, Wacker, Kinzie, Pritzker, Wrigley, Daley, Hegewisch, Joliet, Cermak, Pilsen, Halsted, Calumet, Mies, Adler, Medinah, Bahá'í, Loyola, Rookery, Monadnock, Burnham, Illinois, Buckingham, Touhy",
  "Washington": "L'Enfant, Anacostia, Hirshhorn, Folger, Potomac, Kalorama, Renwick, Taliaferro, Houdon, Dupont, Decatur, Yamasaki, Blagden, Quincy Adams, Farragut, Corcoran, Lisner",
  "Los Angeles": "Los Feliz, San Pedro, Cahuenga, Rodeo Drive, Doheny, Sepulveda, La Cienega, Van Nuys, Neutra, Grauman, Hueneme, Tujunga, Figueroa, Olvera, Schindler, Mulholland, Wilshire, Topanga, Ojai, Cahuilla, La Brea, Angeleno, Barnsdall",
  "Boston": "Faneuil, Quincy, Copley, Tremont, Worcester, Peabody, Gloucester, Bowdoin, Haverhill, Woburn, Leominster, Zakim, Scituate, Revere, Berklee, Tyngsborough, Billerica, Concord, Waltham, Bulfinch, Dorchester, Nahant, Cotuit, Needham, Dedham, Amherst, Salem, Medford, Louisburg, Hynes",
  "New Orleans": "Burgundy, Chartres, Tchoupitoulas, Calliope, Conti, Carondelet, Marigny, Dauphine, Melpomene, Terpsichore, Pontchartrain, Vieux Carré, Tremé, Treme, Carrollton, Baronne, Prytania, Dryades, Derbigny, Iberville, Metairie, Gravier, Cabildo, Presbytere, Beauregard, Lafitte, Lalaurie, LaLaurie, Bienville, Poydras, Milan, Cadiz, Laveau, Galatoire, Toulouse, Esplanade, Decatur, Plaquemines, Natchitoches, Tulane, Orleans Avenue, Pralines, praline, Micaela, Pontalba, Almonester, Chalmette",
  "Miami": "Biscayne, Okeechobee, Vizcaya, Opa-locka, Tequesta, Kissimmee, Hialeah, Boca, Perez",
  "Las Vegas": "Nevada, Mojave, Binion, Bellagio, Paiute, Mead",
  "Sydney": "Woolloomooloo, Macquarie, Coogee, Bondi, Lachlan, Brisbane, Melbourne, Canberra, Barangaroo, Kirribilli, Eora, Gadigal, Utzon, Parramatta, Birrarung, Cahill, Jørn, Jorn, Bennelong, Taronga, Wentworth, Haberfield",
};
const [functions, ...dirs] = process.argv.slice(2);
const { readSections, toChapter } = createRequire(import.meta.url)(resolve(functions, "lib/guideText.js"));
const guides = [];
for (const dir of dirs) {
  const skip = existsSync(join(dir, "not-places.json")) ? JSON.parse(readFileSync(join(dir, "not-places.json"), "utf8")) : {};
  for (const file of readdirSync(join(dir, "guides")).filter((f) => f.endsWith(".json"))) {
    const { place, reply } = JSON.parse(readFileSync(join(dir, "guides", file), "utf8"));
    if (place.id in skip) continue;
    const sections = readSections(reply, true);
    const spoken = sections.map((s) => (s.label === "name" ? s.heading : toChapter(s)?.spoken ?? "")).filter(Boolean).join("\n");
    guides.push({ id: place.id, name: place.name, city: place.city, spoken });
  }
}
console.log(`${guides.length} guides`);
const around = (text, at, length) => text.slice(Math.max(0, at - 60), at + length + 60).replace(/\s+/g, " ");

console.log("\n=== Guides that say how a name is said");
const ABOUT = /\bpronounc(?:e|es|ed|ing)\b|\bpronunciation|\brhymes with\b|\bsyllables?\b|\bspelled\b|\b(?:say|says|said|saying|call|calls) (?:it )?(?:as |like |more like )?["“][^"”]{1,30}-[^"”]{1,30}["”]|\b(?:say|says|saying) it(?: as| like)? ["“][^"”]{2,30}["”]/gi;
for (const g of guides) for (const m of g.spoken.matchAll(ABOUT)) console.log(`${g.id} ${g.name} (${g.city.split(",")[0]}): …${around(g.spoken, m.index, m[0].length + 40)}…`);

for (const [cities, names] of Object.entries(NAMES)) for (const city of cities.split("|")) {
  const here = guides.filter((g) => g.city.startsWith(city));
  console.log(`\n=== ${city}: ${here.length} guides`);
  for (const name of names.split(", ")) {
    const whole = new RegExp(`(?<![\\p{L}\\p{N}])${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![\\p{L}\\p{N}])`, "gu");
    const hits = here.map((g) => ({ g, found: [...g.spoken.matchAll(whole)] })).filter((h) => h.found.length);
    if (!hits.length) continue;
    console.log(`${name}: ${hits.reduce((n, h) => n + h.found.length, 0)} times in ${hits.length} guides: ${hits.slice(0, 40).map((h) => `${h.g.id} ${h.g.name}`).join("; ")}`);
    for (const h of hits.slice(0, 4)) console.log(`    …${around(h.g.spoken, h.found[0].index, name.length)}…`);
  }
  // Streets and the like that aren't on my list, so that I see what I didn't think of.
  const others = new Map();
  const PLACE = /((?:\p{Lu}[\p{L}'’.]+ ){1,3})(?:Street|Avenue|Road|Lane|Square|Boulevard|Drive|Park|Bridge|River|Creek|Bayou|Hill|Island|Bay|Beach|Hall|House|Theat(?:er|re)|Building|County|Hotel|Church|Market)\b/gu;
  for (const g of here) for (const m of g.spoken.matchAll(PLACE)) others.set(m[1].trim(), (others.get(m[1].trim()) ?? 0) + 1);
  console.log(`Other names: ${[...others.keys()].sort().join(", ")}`);
}

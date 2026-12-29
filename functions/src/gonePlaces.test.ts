// Tests for telling which of Wikipedia's places are gone. The categories are what it really had on 2026-12-29, and the
// beginnings of the articles are shortened.
// Run: npm test

import { test, afterEach } from "node:test";
import assert from "node:assert/strict";
import { askWhatIsGone, goneAmong, isGone } from "./gonePlaces";
import type { Interest } from "./interests";
import { configureTracing } from "./tracing";

configureTracing({ register: false, sink: async () => undefined });
const realFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = realFetch; });

type Article = [text: string, categories?: string[], languages?: number];
const goneIs = (expected: boolean, places: Record<string, Article>, interest: Interest = "sightseeing") => {
  for (const [name, [text, categories = [], languages = 5]] of Object.entries(places)) {
    assert.equal(isGone({ text, categories, languages }, interest), expected, name);
  }
};

test("what was torn down, removed or closed for good is gone", () => {
  goneIs(true, {
    "Frank Erwin Center": ["The Frank C. Erwin Jr. Center was a multi-purpose arena in Austin, Texas.", ["2022 disestablishments in Texas", "Buildings and structures demolished in 2024"], 8],
    "Confederate War Memorial": ["The Confederate War Memorial was a 65-foot monument that pays tribute to soldiers from Texas.", ["Statues removed in 2020"]],
    "Horton Plaza": ["Horton Plaza was a shopping mall in San Diego. In 2018 it was sold to a developer. RDC is the architect.", ["Buildings and structures demolished in 2020"], 2],
    "Daikanransha": ["Daikanransha (Japanese: 大観覧車, which is 'big Ferris wheel' (literally)) was a Ferris wheel in Odaiba.", ["2022 disestablishments in Japan", "Amusement rides closed in 2022"]],
    "Fillmore West": ["The Fillmore West was a historic rock and roll music venue in San Francisco.", ["Defunct nightclubs in California", "Music venues in San Francisco"]],
  });
});

test("the text alone can say it, too", () => {
  goneIs(true, {
    "Miami Seaquarium": ["The Miami Seaquarium was an oceanarium near downtown Miami. It closed after 70 years on October 12, 2025.", ["Aquaria in Florida", "Tourist attractions in Miami"], 11],
    "Anne Frank tree": ["The Anne Frank tree was a horse-chestnut tree in Amsterdam. On 23 August 2010, it was blown down by high winds.", ["Individual trees in the Netherlands"], 19],
  });
  goneIs(false, {
    "Theatre Royal, Bath": ["The Theatre Royal in Bath, England, was built in 1805. A major fire in 1862 destroyed its interior."],
    "Jurakudai, where nothing says how it ended": ["The Jurakudai was a palace constructed for Toyotomi Hideyoshi in Kyoto."],
    "an article without a text": [""],
  });
});

test("what still exists stays, also when a part or an older one was torn down", () => {
  goneIs(false, {
    "Berlin Palace": ["The Berlin Palace is a former royal palace on Museum Island.", ["Buildings and structures demolished in 1950", "Rebuilt buildings and structures in Berlin"]],
    "Barcelona Pavilion": ["The Barcelona Pavilion is a structure by Mies van der Rohe. The original was demolished in 1930."],
  });
});

test("where something is left to see, it stays, although it's told in the past", () => {
  goneIs(false, {
    "Hỏa Lò Prison": ["Hỏa Lò Prison was a prison in Hanoi, until its demolition in 1993. Its gatehouse remains a museum.", ["Buildings and structures demolished in 1993", "Defunct prisons in Vietnam"], 18],
    "Berghof": ["The Berghof was Adolf Hitler's holiday home. It was demolished in 1952. Its network of tunnels remains intact.", ["Buildings and structures demolished in 1952"], 33],
    "Fort Osage": ["Fort Osage was a trading post in Missouri. It ceased operations in the 1820s. A replica was built on the site.", ["Forts in Missouri"]],
    "Old Summer Palace": ["The Old Summer Palace was a complex of palaces in Beijing.", ["Buildings and structures demolished in 1860", "Ruins in China"], 31],
    "Templo Mayor": ["The Templo Mayor was the main temple of the Mexica people. The Spanish destroyed it in 1521.", ["Archaeological sites in Mexico City", "Buildings and structures demolished in the 16th century"], 29],
    "Salona": ["Salona was an ancient city near Split, in Croatia. It was largely destroyed in the 7th century."],
    "Saint Brigid's Church": ["St Brigid's was a Roman Catholic church in Ottawa. Its closing was announced in 2006.", ["2006 disestablishments in Canada", "Designated heritage properties in Ottawa"]],
  });
});

test("a place that only has another use now stays", () => {
  goneIs(false, {
    "The Chocolate Works": ["The Chocolate Works was a factory in York. It closed in 2005 and was converted to homes and shops.", ["1926 establishments in England"]],
    "Royal Palace of Milan": ["The Royal Palace of Milan was the seat of government. Today, it serves as a cultural center. Two courtyards were dismantled."],
  });
});

test("a closed restaurant, bar or shop is no use to anybody, whatever is in its house now", () => {
  const roxy = { "The Roxy": ["The Roxy was a fashionable nightclub in Covent Garden.", ["Nightclubs in London"], 3] } satisfies Record<string, Article>;
  goneIs(true, roxy, "nightlife");
  goneIs(false, roxy, "sightseeing");
  goneIs(true, { "Marshall Field's": ["Marshall Field & Company was a department store chain in Chicago. Its building on State Street is a landmark."] }, "shopping");
  goneIs(true, {
    "Thornton's Restaurant": ["Thornton's was a restaurant in Dublin. It closed in 2016. The space is now occupied by Glovers Alley."],
    "Excelsior": ["Excelsior is a defunct restaurant in Hotel de l'Europe, Amsterdam. It was a fine dining restaurant."],
  }, "food");
  goneIs(false, {
    "The Berghoff": ["The Berghoff restaurant, near the Chicago Loop, was opened in 1898 and has become a Chicago landmark."],
    "Els Quatre Gats": ["Els Quatre Gats is a café in Barcelona. It closed in 1903 and was reopened.", ["1903 disestablishments in Catalonia"]],
  }, "food");
  goneIs(false, { // where there's something to see after all
    "Temple Bar, London, which only sounds like one": ["Temple Bar was the ceremonial entrance to the City of London. Wren's arch was preserved."],
    "Casbah Coffee Club": ["The Casbah Coffee Club was a music venue in Liverpool.", ["Grade II listed buildings in Liverpool"]],
  }, "drinks");
});

test("people come for the spot itself when the place is famous enough", () => {
  goneIs(false, {
    "Berlin Wall": ["The Berlin Wall was a guarded concrete barrier around West Berlin.", ["Buildings and structures demolished in 1989"], 123],
  });
});

// ---- Asking Wikipedia ----------------------------------------------------------------------------

const DEMOLISHED = { title: "Category:Buildings and structures demolished in 2024" };
const places = (pages: number[], interest: Interest = "activities") => pages.map((page) => ({ page, interest }));
/** Answers with these pages, or with an error, and notes which articles each question was about. */
function wikipediaSays(answer: (pages: number[], query: URLSearchParams) => object | null): number[][] {
  const asked: number[][] = [];
  globalThis.fetch = (async (url: string) => {
    const query = new URL(url).searchParams, pages = query.get("pageids")!.split("|").map(Number);
    asked.push(pages);
    const json = answer(pages, query);
    return json ? Response.json(json) : new Response("no", { status: 500 });
  }) as typeof fetch;
  return asked;
}

test("an answer in several parts belongs together", async () => {
  const asked = wikipediaSays((_, query) => (query.get("clcontinue") === "8|Demolished"
    ? { query: { pages: [{ pageid: 7 }, { pageid: 8, categories: [DEMOLISHED] }, { pageid: 9, categories: [DEMOLISHED] }] } }
    : {
      continue: { clcontinue: "8|Demolished", continue: "||extracts" },
      query: { pages: [
        { pageid: 7, extract: "It was an arena.", langlinkscount: 3, categories: [DEMOLISHED] }, { pageid: 8, extract: "It was an arena." },
        { pageid: 9, extract: "It was a wall.", langlinkscount: 123 },
      ] },
    }));
  assert.deepEqual([...(await goneAmong(places([7, 8, 9])))], [7, 8]);
  assert.equal(asked.length, 2);
});

test("Wikipedia is asked about 20 at a time, and only as far down the list as someone looks", async () => {
  const asked = wikipediaSays((pages) => ({ query: { pages: pages.map((pageid) => ({
    pageid, extract: "It was an arena.", ...(pageid % 10 === 0 && { categories: [DEMOLISHED] }),
  })) } }));
  const list = Array.from({ length: 50 }, (_, i) => i + 1);
  const isGone = askWhatIsGone(places(list));
  assert.equal(asked.length, 0);
  const first = await Promise.all(list.slice(0, 20).map(isGone));
  assert.deepEqual(first.flatMap((gone, i) => (gone ? [list[i]] : [])), [10, 20]);
  assert.deepEqual([await isGone(50), await isGone(41)], [true, false]);
  assert.deepEqual(asked, [list.slice(0, 20), list.slice(40)]);
});

test("it depends on what kind of place each of them is", async () => {
  wikipediaSays((pages) => ({ query: { pages: pages.map((pageid) => ({ pageid, extract: "It was a club." })) } }));
  assert.deepEqual([...(await goneAmong([...places([1]), ...places([2], "nightlife"), ...places([3], "sightseeing")]))], [2]);
});

test("no answer is not a no", async () => {
  wikipediaSays((pages) => (pages.includes(1) ? null : { query: { pages: [] } }));
  const isGone = askWhatIsGone(places(Array.from({ length: 21 }, (_, i) => i + 1)));
  assert.deepEqual([await isGone(1), await isGone(20), await isGone(21)], [null, null, false]);
});

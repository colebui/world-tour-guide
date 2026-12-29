// Tests for telling which of Wikipedia's places are gone. The categories are some of those it really had on 2026-12-29,
// and the beginnings of the articles are shortened. Daikanransha's got its brackets in brackets for the test.
// Run: npm test

import { test, afterEach } from "node:test";
import assert from "node:assert/strict";
import { askIfGone, goneAmong, isGone } from "./gonePlaces";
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
    "Olympic Stadium, Moscow": ["Olympic Stadium is a stadium and concert hall in Moscow. It was fully demolished by 2021 and is now in the process of reconstruction.", ["Sports venues demolished in 2020"], 28],
    "Gerald R. Ford Birthsite": ["The Gerald R. Ford Birthsite and Gardens marks the location of the house where he lived after his birth. It was the home of his grandparents.", ["Buildings and structures demolished in 1971"], 0],
  });
});

test("closed walls are still there: only a torn-down fort, abbey or prison is gone", () => {
  goneIs(false, {
    "Fredrikstad Fortress": ["Fredrikstad fortress was a fortification in Fredrikstad, Norway.", ["Forts in Norway", "Military installations closed in 2002"], 2],
    "Fort Marcy, a park today": ["Fort Marcy was a military reservation in Santa Fe, New Mexico. It was decommissioned in the 1890s.", ["1868 disestablishments in the United States", "Forts in New Mexico"], 1],
    "Mulberry harbours": ["The Mulberry harbours were two temporary portable harbours developed during the Second World War.", ["Military installations closed in 1945"], 24],
    "St. Mang's Abbey": ["St. Mang's Abbey was a Benedictine monastery in Füssen in Bavaria, Germany.", ["1802 disestablishments", "Monasteries in Bavaria"], 8],
    "Helmstedt–Marienborn border crossing": ["It was the largest border crossing on the Inner German border. It existed from 1945 to 1990.", ["1990 disestablishments in Germany", "Checkpoints"], 11],
    "HM Prison Peterhead": ["HMP Peterhead was a prison in Aberdeenshire, Scotland. Since 2016, the former grounds operate as the Peterhead Prison Museum.", ["2013 disestablishments in Scotland", "Defunct prisons in Scotland"], 1],
  });
  goneIs(true, {
    "Sugar House Prison": ["Sugar House Prison was a prison in Salt Lake City. It was closed in 1951. The site is now occupied by Sugar House Park.", ["Buildings and structures demolished in 1951", "Defunct prisons in Utah"], 1],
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
    "Tottori Castle": ["Tottori Castle was a Japanese castle located in Tottori.", ["Buildings and structures demolished in 1879", "Ruined castles in Japan"], 12],
    "Königsberg Synagogue": ["The Königsberg Synagogue was a former Orthodox Jewish congregation and synagogue. In 2018 a completely new synagogue was opened on the site.", ["1938 disestablishments in Germany", "Rebuilt synagogues"], 9],
    "Lancaster Park": ["Lancaster Park was a public recreational park in Christchurch. It was re-opened in June 2022.", ["Sports venues demolished in 2019"], 17],
    "Hotel Riviera del Pacífico": ["The Hotel Riviera del Pacífico was a resort hotel in Ensenada. It closed in 1964 and was converted to a local cultural center in 1978.", ["Buildings and structures demolished in 1964"], 1],
    "Shipley Hall": ["Shipley Hall was a country estate in Derbyshire which now forms a Country Park.", ["Buildings and structures demolished in 1943"], 0],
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
  goneIs(true, { "Loafers Bar": ["Loafers Bar was a gay bar on Douglas Street in Cork, Ireland.", ["Pubs in the Republic of Ireland"]] }, "drinks");
  goneIs(true, { "Café de la Régence": ["The Café de la Régence in Paris was an important European centre of chess.", ["Chess places"], 26] }, "coffee");
  goneIs(false, {
    "The Berghoff": ["The Berghoff restaurant, near the Chicago Loop, was opened in 1898 and has become a Chicago landmark."],
    "Els Quatre Gats": ["Els Quatre Gats is a café in Barcelona. It closed in 1903 and was reopened.", ["1903 disestablishments in Catalonia"]],
  }, "food");
  goneIs(false, { // where there's something to see after all
    "Temple Bar, London, which only sounds like one": ["Temple Bar was the ceremonial entrance to the City of London. Wren's arch was preserved."],
    "Casbah Coffee Club": ["The Casbah Coffee Club was a music venue in Liverpool.", ["Grade II listed buildings in Liverpool"]],
  }, "drinks");
  goneIs(false, {
    "CNIT, which was only the first": ["The Centre of New Industries and Technologies, located in Puteaux, France, was the first building developed in La Défense. It functions as a convention centre, though it also houses shops."],
  }, "shopping");
});

test("people come for the spot itself when the place is famous enough", () => {
  goneIs(false, {
    "Berlin Wall": ["The Berlin Wall was a guarded concrete barrier around West Berlin.", ["Buildings and structures demolished in 1989"], 123],
  });
  goneIs(true, {
    "San Mamés Stadium (1913)": ["The San Mamés Stadium was a football stadium in Bilbao, Spain.", ["Sports venues demolished in 2013"], 33],
  });
});

// ---- Asking Wikipedia ----------------------------------------------------------------------------

const DEMOLISHED = { title: "Category:Buildings and structures demolished in 2024" }, CLOSED = { title: "Category:2022 disestablishments in Texas" };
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
  let question = new URLSearchParams();
  const asked = wikipediaSays((_, query) => ((question = query).get("clcontinue") === "8|Demolished"
    ? { query: { pages: [{ pageid: 7 }, { pageid: 8, categories: [CLOSED] }, { pageid: 9, categories: [DEMOLISHED] }] } }
    : {
      continue: { clcontinue: "8|Demolished", continue: "||extracts" },
      query: { pages: [
        { pageid: 7, extract: "It was an arena.", langlinkscount: 3, categories: [DEMOLISHED] }, { pageid: 8, extract: "It was an arena." },
        { pageid: 9, extract: "It was a wall.", langlinkscount: 123 },
      ] },
    }));
  assert.deepEqual([...(await goneAmong(places([7, 8, 9, 10])))], [[7, true], [8, true], [9, false]], "and it said nothing about 10");
  assert.equal(asked.length, 2);
  assert.deepEqual(["prop", "exintro", "explaintext", "exlimit", "cllimit", "clshow"].map((name) => question.get(name)),
    ["extracts|categories|langlinkscount", "1", "1", "max", "max", "!hidden"], "without one of these, it says less about most of them");
});

test("it depends on what kind of place each of them is", async () => {
  wikipediaSays((pages) => ({ query: { pages: pages.map((pageid) => ({ pageid, extract: "It was a club." })) } }));
  assert.deepEqual([...(await goneAmong([...places([1]), ...places([2], "nightlife"), ...places([3], "sightseeing")]))], [[1, false], [2, true], [3, false]]);
});

const askAbout = (pages: number[], interest?: Interest) => Promise.all(places(pages, interest).map(askIfGone));

test("whoever asks at the same time shares the questions, with 20 places in each", async () => {
  const asked = wikipediaSays((pages) => ({ query: { pages: pages.map((pageid) => ({
    pageid, extract: "It was an arena.", ...(pageid % 10 === 0 && { categories: [DEMOLISHED] }),
  })) } }));
  const list = Array.from({ length: 30 }, (_, i) => i + 1);
  const [map, row] = await Promise.all([askAbout(list), askAbout([5, 10, 31, 40])]);
  assert.deepEqual(map.flatMap((gone, i) => (gone ? [list[i]] : [])), [10, 20, 30]);
  assert.deepEqual(row, [false, true, false, true]);
  assert.deepEqual(asked, [list.slice(0, 20), [...list.slice(20), 31, 40]]);
  assert.deepEqual(await askAbout([10]), [true]);
  assert.equal(asked.length, 3, "it's for whoever asks to remember the answers");
});

test("no answer is not a no, and the log says so", async (t) => {
  const lines: string[] = [];
  t.mock.method(process.stderr, "write", (line: string) => lines.push(line) > 0);
  wikipediaSays((pages) => (pages.includes(1) ? null : { query: { pages: [] } }));
  const pages = Array.from({ length: 21 }, (_, i) => i + 1);
  assert.deepEqual(await askAbout(pages), pages.map(() => null));
  assert.match(lines.join(""), /Wikipedia didn't say which places are gone/);
});

test("with too much to ask at once, those whose turn doesn't come go without an answer", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const asked: number[][] = [], answer: (() => void)[] = [];
  globalThis.fetch = ((url: string) => new Promise((resolve) => {
    const about = new URL(url).searchParams.get("pageids")!.split("|").map(Number);
    asked.push(about);
    answer.push(() => resolve(Response.json({ query: { pages: about.map((pageid) => ({ pageid, extract: "It is a sight." })) } })));
  })) as typeof fetch;
  const pages = Array.from({ length: 70 }, (_, i) => i + 1), all = askAbout(pages);
  const aMoment = async () => { for (let i = 0; i < 10; i++) await new Promise((resolve) => setImmediate(resolve)); };
  await aMoment();
  assert.equal(asked.length, 2, "one turn is for the others");
  t.mock.timers.tick(4_000);
  await aMoment();
  for (const go of answer) go();
  const said = await all;
  assert.deepEqual([asked.length, said.filter((gone) => gone === null).length], [2, 30]);
  void askAbout([70]);
  await aMoment();
  assert.deepEqual(asked.at(-1), [70], "and the next time it's asked again");
  answer.at(-1)!();
});

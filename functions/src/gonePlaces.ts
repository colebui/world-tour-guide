// Which of Wikipedia's places aren't there any more. It has articles about torn-down arenas and closed breweries too,
// and Google's free answers don't say what became of a place. A pin would lead people to a parking lot.
//
// Wikipedia writes in the present about everything that exists, however old it is. So "was an arena" is the first sign.
// It isn't enough, because a closed prison "was a prison" too, and everybody visits it. A place is only left out when its
// categories or its text also say how it ended, and when nothing sounds as if there's something left to see. Showing one
// that's gone is the smaller mistake.
//
// Restaurants, bars, cafés, clubs and shops are different, because nobody goes to look at a closed one. There "was a
// nightclub" is enough. If one is open after all, Google finds it as soon as someone searches for more.

import * as logger from "firebase-functions/logger";
import type { Interest } from "./interests";
import { inTurn, wikimediaJson } from "./wikimedia";

/** Wikipedia doesn't send the beginning of more articles than that at a time. */
const ARTICLES_AT_ONCE = 20;
/** An answer with a lot of categories comes in parts. */
const MOST_PARTS = 3;

/** One of Wikipedia's places: its article, and what kind of place it is. */
export interface Candidate {
  page: number;
  interest: Interest;
}

export interface Told {
  /** What the article says before its first heading. */
  text: string;
  categories: string[];
  /** In how many languages there is one, besides English. */
  languages: number;
}

/** "Sports venues demolished in 1998", "Statues removed in 2020". What went before 1800 is often a famous ruin. */
const TORN_DOWN = /\b(demolished|destroyed|burned|dismantled|removed|razed)\b.* in (18|19|20)\d\d$/i;
/** "2022 disestablishments in Japan", "Amusement rides closed in 1995", "Defunct nightclubs in California" */
const CLOSED = /^(18|19|20)\d\d disestablishments\b|\b(closed|disestablished) in (18|19|20)\d\d$|^defunct\b.*\b(clubs|nightclubs|parks|restaurants|venues)\b/i;
const ENDED = /\b(closed|closure|closing|demolished|demolition|destroyed|razed|dismantled|ceased|(torn|blown|shut) down)\b/i;
/** "Its gatehouse remains a museum." */
const LEFT = /\b(ruins?|remains|remnants?|vestiges|still|survives?|surviving|rebuilt|reconstructed|replicas?|restored|preserved)\b/i;
/** "The building is now a hotel." That's enough for a place that has only closed. */
const NOW = /\b(is|are|has|have|houses|today|now|currently|presently|converted)\b/i;
const ANCIENT = /\b([Aa]ncient|BCE?|AD|CE|Byzantine|[Aa]rchaeolog\w+|[Ee]xcavat\w+)\b/;
/** "It was re-opened in June 2022", "which now forms a country park". For one that was torn down, a mere "now" isn't enough: "The site is now occupied by …" */
const REUSED = /\b(re-?opened in|converted|now (an?|the|forms?|houses|serves))\b/i;
/**
 * "Ruins in China", "Grade II listed buildings in York", "National Historic Landmarks in Missouri", "Rebuilt synagogues".
 * Some stay in such a category after they were torn down, and are shown.
 */
const TO_SEE = /\b(archaeological|heritage|listed buildings|monuments historiques|museum ships|national (register of )?historic (landmarks|places|sites)|ruin(s|ed))\b|^rebuilt\b/i;
/** The soldiers, monks or prisoners left, and people visit the walls. Only "demolished in 1964" says that these are gone. */
const STANDS = /\b(forts|fortresses|fortifications|castles|(military|naval) installations|monasteries|abbeys|convents|priories|charterhouses|prisons|jails|cemeteries)\b/i;
/** So famous that people come for the spot, as they do for the Berlin Wall's. By languages with an article, besides English. */
export const FAMOUS = 40;
/** What people go to for what they get there. */
const TO_GO_IN: readonly Interest[] = ["food", "drinks", "coffee", "nightlife", "shopping"];

const BRACKETS = /\([^()]*\)/g;
/**
 * The first verb that says what a place is, and what it was. "Was the first building in La Défense" doesn't say that, and
 * it's still there. Memorials begin with other verbs: "The birthsite marks the location of the house …"
 */
const FIRST_VERB = /\b(is|are|was|were|marks|stands|commemorates|lies|sits|occupies|contains|honou?rs|serves|forms|consists|features|covers)\b(\s+(?:an?|the(?!\s+(?:first|last|only|\w+est)\b)|one|two|three)\s+\S+)?/;

/** Does it tell of a place that doesn't exist any more? `interest` is what kind of place it is. Pure; tested. */
export function isGone({ text, categories, languages }: Told, interest: Interest): boolean {
  const words = text.replace(BRACKETS, " ").replace(BRACKETS, " "); // there can be brackets in brackets
  const [, verb, something] = FIRST_VERB.exec(words) ?? [];
  const isPast = verb === "was" || verb === "were" || / (closed|defunct)$/.test(something ?? ""); // "is a defunct restaurant"
  if (!isPast) return false;
  const isIn = (kind: RegExp) => categories.some((category) => kind.test(category));
  if (languages >= FAMOUS || isIn(TO_SEE) || LEFT.test(words)) return false;
  if (something && TO_GO_IN.includes(interest)) return true; // "The Roxy was a nightclub in London."
  if (isIn(TORN_DOWN)) return !REUSED.test(words);
  if (isIn(STANDS)) return false;
  // "It was closed for two years" says nothing about a bridge that "was built in 1910", only about one that "was a bridge".
  return (isIn(CLOSED) || (Boolean(something) && ENDED.test(words))) && !NOW.test(words) && !ANCIENT.test(words);
}

/** Whether each of these is gone, by its page. For up to 20 of them. One that Wikipedia says nothing about is missing. */
export async function goneAmong(places: readonly Candidate[]): Promise<Map<number, boolean>> {
  const told = new Map<number, Told>();
  let more: Record<string, string> | undefined = {};
  for (let i = 0; more && i < MOST_PARTS; i++) {
    const query: string = new URLSearchParams({
      action: "query", format: "json", formatversion: "2", pageids: places.map(({ page }) => page).join("|"), prop: "extracts|categories|langlinkscount",
      exintro: "1", explaintext: "1", exlimit: "max", cllimit: "max", clshow: "!hidden", ...more,
    }).toString();
    const json: any = await wikimediaJson(`https://en.wikipedia.org/w/api.php?${query}`, "wikipedia");
    for (const { pageid, extract, categories = [], langlinkscount } of json?.query?.pages ?? []) {
      const before = told.get(pageid) ?? { text: "", categories: [], languages: 0 };
      told.set(pageid, {
        text: extract ?? before.text, languages: langlinkscount ?? before.languages,
        categories: [...before.categories, ...categories.map(({ title }: { title: string }) => title.replace(/^Category:/, ""))],
      });
    }
    more = json?.continue;
  }
  return new Map(places.flatMap(({ page, interest }): [number, boolean][] => {
    const article = told.get(page);
    return article ? [[page, isGone(article, interest)]] : [];
  }));
}

/** What someone is waiting to hear, by page. The map and the rows of Discover want to know much the same at the same time. */
const open = new Map<number, Promise<boolean | null>>();
/** Those that Wikipedia hasn't been asked about yet. A question takes the first 20, whoever they're for. */
const line: { place: Candidate; tell: (isGone: boolean | null) => void }[] = [];
let questions = 0; // that will take some of them when it's their turn

async function askAboutNext(): Promise<void> {
  let some: typeof line = [], answers = new Map<number, boolean>();
  const take = () => { questions--; some = line.splice(0, ARTICLES_AT_ONCE); };
  questions++;
  await Promise.resolve(); // whoever asks about one asks about more
  try {
    await inTurn(async () => { take(); answers = await goneAmong(some.map(({ place }) => place)); }, false);
  } catch (err) {
    logger.warn("Wikipedia didn't say which places are gone", { err: String(err) });
    if (!some.length) take(); // its turn never came
  }
  for (const { place: { page }, tell } of some) { open.delete(page); tell(answers.get(page) ?? null); }
}

/** Whether a place is gone, or null when Wikipedia didn't say. */
export function askIfGone(place: Candidate): Promise<boolean | null> {
  let answer = open.get(place.page);
  if (!answer) {
    answer = new Promise((tell) => line.push({ place, tell }));
    open.set(place.page, answer);
    if (line.length > questions * ARTICLES_AT_ONCE) void askAboutNext();
  }
  return answer;
}

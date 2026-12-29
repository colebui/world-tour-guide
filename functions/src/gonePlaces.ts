// Which of Wikipedia's places aren't there any more. It has articles about torn-down arenas and closed breweries too,
// and Google's free answers don't say what became of a place. A pin would lead people to a parking lot.
//
// Wikipedia writes in the present about everything that exists, however old it is. So "was an arena" is the first sign.
// It isn't enough, because a closed prison "was a prison" too, and everybody visits it. A place is only left out when its
// categories or its text also say how it ended, and when nothing sounds as if there's something left to see. Showing one
// that's gone is the smaller mistake.

import { setTimeout as sleep } from "node:timers/promises";
import * as logger from "firebase-functions/logger";
import { inTurn, wikimediaJson } from "./wikimedia";

/** Wikipedia doesn't send the beginning of more articles than that at a time. */
const ARTICLES_AT_ONCE = 20;
/** An answer with a lot of categories comes in parts. */
const MOST_PARTS = 3;
/** It mostly takes half a second. Somebody is waiting for their map. */
const PATIENCE_MS = 3_000;

export interface Told {
  /** What the article says before its first heading. */
  text: string;
  categories: string[];
  /** In how many other languages there is one. */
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
/** "Ruins in China", "Grade II listed buildings in York", "National Historic Landmarks in Missouri": nobody protects what isn't there. */
const TO_SEE = /\b(archaeological|heritage|listed buildings|monuments historiques|museum ships|national (register of )?historic (landmarks|places|sites)|ruins)\b/i;
/** So famous that people come for the spot, as they do for the Berlin Wall's. */
const FAMOUS = 40;

const BRACKETS = /\([^()]*\)/g;

/** Does it tell of a place that doesn't exist any more? Pure; tested. */
export function isGone({ text, categories, languages }: Told): boolean {
  const words = text.replace(BRACKETS, " ").replace(BRACKETS, " "); // there can be brackets in brackets
  const [, verb, something] = /\b(is|are|was|were)\b(\s+(?:an?|the|one|two|three)\b)?/.exec(words) ?? [];
  if (verb !== "was" && verb !== "were") return false;
  const isIn = (kind: RegExp) => categories.some((category) => kind.test(category));
  if (languages >= FAMOUS || isIn(TO_SEE) || LEFT.test(words)) return false;
  if (isIn(TORN_DOWN)) return true;
  // "It was closed for two years" says nothing about a bridge that "was built in 1910", only about one that "was a bridge".
  return (isIn(CLOSED) || (Boolean(something) && ENDED.test(words))) && !NOW.test(words) && !ANCIENT.test(words);
}

/** Which of these articles, by their page, tell of a place that's gone. For up to 20 of them. */
export async function goneAmong(pages: readonly number[]): Promise<Set<number>> {
  const told = new Map<number, Told>();
  let more: Record<string, string> | undefined = {};
  for (let i = 0; more && i < MOST_PARTS; i++) {
    const query: string = new URLSearchParams({
      action: "query", format: "json", formatversion: "2", pageids: pages.join("|"), prop: "extracts|categories|langlinkscount",
      exintro: "1", explaintext: "1", exlimit: "max", cllimit: "max", clshow: "!hidden", ...more,
    }).toString();
    const json: any = await inTurn(() => wikimediaJson(`https://en.wikipedia.org/w/api.php?${query}`, "wikipedia"));
    for (const { pageid, extract, categories = [], langlinkscount } of json?.query?.pages ?? []) {
      const before = told.get(pageid) ?? { text: "", categories: [], languages: 0 };
      told.set(pageid, {
        text: extract ?? before.text, languages: langlinkscount ?? before.languages,
        categories: [...before.categories, ...categories.map(({ title }: { title: string }) => title.replace(/^Category:/, ""))],
      });
    }
    more = json?.continue;
  }
  return new Set([...told].filter(([, article]) => isGone(article)).map(([page]) => page));
}

/**
 * For a list that's gone through from the top until there are enough places. Says of each article whether its place is
 * gone, or null when Wikipedia didn't say in time. It's asked about 20 at a time, and only as far down as someone looks.
 */
export function askWhatIsGone(pages: readonly number[]): (page: number) => Promise<boolean | null> {
  const answers = new Map<number, Promise<Set<number> | null>>();
  const ask = (from: number) =>
    Promise.race([goneAmong(pages.slice(from, from + ARTICLES_AT_ONCE)), sleep(PATIENCE_MS, null, { ref: false })]).catch((err) => {
      logger.warn("Wikipedia didn't say which places are gone", { err: String(err) });
      return null;
    });
  return async (page) => {
    const at = pages.indexOf(page), from = at - (at % ARTICLES_AT_ONCE);
    if (!answers.has(from)) answers.set(from, ask(from));
    return (await answers.get(from))?.has(page) ?? null;
  };
}

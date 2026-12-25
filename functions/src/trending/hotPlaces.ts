// Puts one hot place together from its evidence: how much its Wikipedia readership rose, and which
// publishers wrote about it lately. Both are stored, so the score is worked out again at every
// look-up as articles age and readers come and go. Everything here is pure and tested.

import { Timestamp } from "firebase-admin/firestore";
import { cellCenter } from "./cells";
import type { FoundPlace } from "./findHot";
import { combineScores, EVIDENCE_DAYS, levelFor, scoreMentions, type Trend, type TrendScore } from "./score";
import { COORDINATE_DAYS, daysFrom, isOver, stableId, type HotPlace, type Signal, type Spot, type WikipediaRise } from "./store";
import { daysBetween, isCopier, siteOf } from "./text";
import { articleUrl, type Article } from "./wikipediaViews";

/** A rise bigger than this is news. It is shown only once we know what the news is. */
const NEWS_PCT = 150;
/** Counts older than this no longer say anything about now. */
const COUNTED_DAYS = 3;
/** Why readers rose is looked up again after this long, because it may be something else by then. */
const CHECKED_DAYS = 14;
/** How long a place stays off the meter after attention for a bad reason. */
const BLOCK_DAYS = 21;
/** Papers go on writing about bad news for this long. What starts later is something else. */
const FOLLOW_UP_DAYS = 14;

/** What is known about a place, before the score. */
export type HotFacts = Omit<HotPlace, "score" | "level" | "trend" | "reasons" | "signals" | "sourceName" | "sourceUrl" | "computedAt" | "expiresAt">;

/** How much readers rose, in the week or the month, whichever is more. */
const pctOf = (t: Trend) => Math.max(t.weekPct ?? 0, t.monthPct ?? 0);

const isoDay = (t: Timestamp) => t.toDate().toISOString().slice(0, 10);
const plural = (n: number, one: string) => `${n} ${one}${n === 1 ? "" : "s"}`;

/** For the console and for people. The second also stands alone as a Walk mode alert. */
function riseTexts(w: WikipediaRise): { signal: string; reason: string } {
  const pct = pctOf(w);
  const window = pct === (w.weekPct ?? 0) ? "week" : "month";
  return { signal: `Readers up ${pct}% this ${window}`, reason: `Looked up ${pct}% more than usual this ${window}` };
}

export const hasRisen = (w: WikipediaRise | null): w is WikipediaRise => w !== null && levelFor(w.score) !== "none";
const isBlocked = (f: HotFacts, now: Timestamp) => f.blockedUntil !== null && f.blockedUntil.toMillis() > now.toMillis();
/** A place's rise, for as long as its count is recent. */
export const currentRise = (f: HotFacts, now: Timestamp) =>
  (hasRisen(f.wikipedia) && !isOver(f.wikipedia.countedAt, COUNTED_DAYS, now) ? f.wikipedia : null);

/** Is it time to look up why its readers rose? People see the last reason until that is done. */
export function needsReason(f: HotFacts, now: Timestamp): boolean {
  const rise = currentRise(f, now);
  return rise !== null && !isBlocked(f, now) && (!rise.checked || isOver(rise.checked.at, CHECKED_DAYS, now));
}

/** Works out the score, level and texts from the evidence as it stands now. */
export function assemble(f: HotFacts, now: Timestamp): HotPlace {
  const today = isoDay(now);
  // After bad news only what is written later counts. A place that burned down is no "new pasta bar".
  const badDay = f.badDay ?? "";
  const articles = f.articles.filter((a) => daysBetween(a.date, today) <= EVIDENCE_DAYS && a.date > badDay);
  const newest = articles.reduce((date, a) => (a.date > date ? a.date : date), "");
  const rise = currentRise(f, now);
  const isNews = rise !== null && pctOf(rise) > NEWS_PCT;

  const parts: { score: number; reason: string; signal: Signal; sourceName: string; sourceUrl: string }[] = [];
  // Why readers came is in an article, and goes when that is too old. Wikipedia only says how many did.
  const source = articles.find((a) => a.reason === rise?.checked?.why);
  // After bad news they may have come for that, so it takes an article from later.
  const mayBeBad = f.badDay !== null && daysBetween(f.badDay, today) <= EVIDENCE_DAYS;
  if (rise?.checked && (mayBeBad ? source : rise.checked.why || !isNews)) {
    const texts = riseTexts(rise);
    parts.push({
      score: rise.score, reason: source?.reason ?? texts.reason,
      sourceName: source?.host ?? "Wikipedia", sourceUrl: source?.url ?? articleUrl(rise.title),
      signal: { source: "wikipedia", label: "Wikipedia", value: texts.signal },
    });
  }
  if (articles.length) {
    const originals = articles.filter((a) => !isCopier(a.host));
    const publishers = Math.max(1, new Set(originals.map((a) => siteOf(a.host))).size);
    const lead = originals[0] ?? articles[0];
    parts.push({
      score: scoreMentions(publishers, Math.max(0, daysBetween(newest, today))), reason: lead.reason,
      sourceName: lead.host, sourceUrl: lead.url,
      signal: { source: "articles", label: "In the press", value: `${plural(publishers, "publisher")} in ${EVIDENCE_DAYS} days` },
    });
  }
  // Ties go to the article: it says what happened, and a reader count doesn't.
  parts.sort((a, b) => b.score - a.score || (a.signal.source === "articles" ? -1 : 1));

  const blocked = isBlocked(f, now);
  // A jump nobody has looked into yet can be a tragedy, so older good news about the place waits too.
  const unknown = isNews && !rise.checked;
  const score = blocked || unknown ? 0 : combineScores(parts.map((p) => p.score));
  // The row goes when its last evidence does, or with Google's coordinates if that is sooner. Bad news has
  // to stay for as long as an article from before it could be found again. With nothing else in it the row
  // isn't shown before the place is found again, and does without them.
  const whileArticlesCount = (date: string) => (date ? Date.parse(date) + (EVIDENCE_DAYS + 1) * 86_400_000 : 0);
  const useful = Math.max(
    whileArticlesCount(newest), whileArticlesCount(badDay), f.blockedUntil?.toMillis() ?? 0,
    hasRisen(f.wikipedia) ? daysFrom(f.wikipedia.countedAt, COUNTED_DAYS).toMillis() : 0,
  );
  const at = articles.length || f.wikipedia ? f : { ...f, ...cellCenter(f.cell), locatedAt: null };
  const located = at.locatedAt ? daysFrom(at.locatedAt, COORDINATE_DAYS).toMillis() : Infinity;
  return {
    ...at, articles, score, level: levelFor(score),
    trend: { weekPct: f.wikipedia?.weekPct ?? null, monthPct: f.wikipedia?.monthPct ?? null },
    reasons: [...new Set(parts.map((p) => p.reason).filter(Boolean))], signals: parts.map((p) => p.signal),
    sourceName: parts[0]?.sourceName ?? "", sourceUrl: parts[0]?.sourceUrl ?? null,
    computedAt: now, expiresAt: Timestamp.fromMillis(Math.min(useful, located)),
  };
}

/** A place seen for the first time, with no evidence yet. */
export function newHotPlace(spot: Spot, about: Pick<HotPlace, "name" | "city" | "category">, now: Timestamp): HotFacts {
  return { ...spot, ...about, id: stableId(spot.placeId), wikipedia: null, articles: [], blockedUntil: null, badDay: null, firstSeenAt: now };
}

/**
 * Today's reader count for a place. What was found out about its rise is kept, but it only explains the
 * rise it was found for. One that has become news since, or doubled, has another cause. So may one that
 * comes weeks later, unless it never stopped.
 */
export function withRise(f: HotFacts, article: Article, trend: TrendScore, now: Timestamp): HotFacts {
  const checked = f.wikipedia?.pageId === article.pageId ? f.wikipedia.checked : null;
  const isSame = checked && (!isOver(checked.at, CHECKED_DAYS, now) || currentRise(f, now));
  const holds = isSame && pctOf(trend) <= (checked.pct > NEWS_PCT ? 2 * checked.pct : NEWS_PCT);
  return {
    ...f,
    wikipedia: {
      pageId: article.pageId, title: article.title, score: trend.score, weekPct: trend.weekPct, monthPct: trend.monthPct,
      countedAt: now, checked: holds ? checked : null,
    },
  };
}

/**
 * Adds what a search found out: new articles, why readers rose, or bad news. null = found nothing. `today`
 * is the date there, as in the articles.
 */
export function withFindings(f: HotFacts, found: FoundPlace | null, now: Timestamp, today: string): HotFacts {
  const why = found && !found.bad ? found.reason : null;
  const wikipedia = f.wikipedia && { ...f.wikipedia, checked: { at: now, pct: pctOf(f.wikipedia), why } };
  if (!found) return { ...f, wikipedia };
  if (found.bad) {
    // The same old news, found once more, doesn't undo what was written since its last article.
    const [first, last] = [found.articles[found.articles.length - 1]?.date, found.articles[0]?.date];
    const isKnown = f.badDay !== null && !!first && daysBetween(f.badDay, first) <= FOLLOW_UP_DAYS;
    const badDay = !isKnown ? today : last > f.badDay! ? last : f.badDay;
    return { ...f, wikipedia, blockedUntil: daysFrom(now, BLOCK_DAYS), badDay };
  }
  const older = f.articles.filter((a) => !found.articles.some((b) => b.url === a.url));
  return { ...f, wikipedia, articles: [...found.articles, ...older] };
}

/** Places with a recent article and no bad news. For those it pays to see who else wrote about them. */
export const inThePress = (rows: Iterable<HotFacts>, now: Timestamp): HotPlace[] =>
  [...rows].filter((f) => !isBlocked(f, now)).map((f) => assemble(f, now)).filter((h) => h.articles.length > 0);

/** Adds who else wrote about it. What was known stays first, because that is what the reason shown is from. */
export function withPress(f: HotFacts, found: FoundPlace): HotFacts {
  return { ...f, articles: [...f.articles, ...found.articles.filter((a) => !f.articles.some((b) => b.url === a.url))] };
}

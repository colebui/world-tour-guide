// Puts one hot place together from its evidence: how much its Wikipedia readership rose, and which
// publishers wrote about it lately. Both are stored, so the score is worked out again at every
// look-up as articles age and readers come and go. Everything here is pure and tested.

import { Timestamp } from "firebase-admin/firestore";
import type { FoundPlace } from "./findHot";
import { combineScores, EVIDENCE_DAYS, levelFor, scoreMentions, type TrendScore } from "./score";
import { COORDINATE_DAYS, daysFrom, isOver, stableId, type HotPlace, type Signal, type Spot, type WikipediaRise } from "./store";
import { daysBetween } from "./text";
import { articleUrl, type Article } from "./wikipediaViews";

/** A rise bigger than this is news. It is shown only once we know what the news is. */
const NEWS_PCT = 150;
/** Counts older than this no longer say anything about now. */
const COUNTED_DAYS = 3;
/** Why readers rose is looked up again after this long, because it may be something else by then. */
const CHECKED_DAYS = 14;
/** How long a place stays off the meter after attention for a bad reason. */
const BLOCK_DAYS = 21;

/** What is known about a place, before the score. */
export type HotFacts = Omit<HotPlace, "score" | "level" | "trend" | "reasons" | "signals" | "sourceName" | "sourceUrl" | "computedAt" | "expiresAt">;

const isoDay = (t: Timestamp) => t.toDate().toISOString().slice(0, 10);
const plural = (n: number, one: string) => `${n} ${one}${n === 1 ? "" : "s"}`;

/** Whichever window grew more, for the console and for people. The second also stands alone as a Walk mode alert. */
function riseTexts(w: WikipediaRise): { signal: string; reason: string } {
  const week = w.weekPct ?? 0;
  const month = w.monthPct ?? 0;
  const [pct, window] = week >= month ? [week, "week"] : [month, "month"];
  return { signal: `Readers up ${pct}% this ${window}`, reason: `Looked up ${pct}% more than usual this ${window}` };
}

export const hasRisen = (w: WikipediaRise | null): w is WikipediaRise => w !== null && levelFor(w.score) !== "none";

/** The points a Wikipedia rise is worth right now. */
function riseScore(w: WikipediaRise | null, now: Timestamp): number {
  if (!hasRisen(w) || !w.checkedAt || isOver(w.countedAt, COUNTED_DAYS, now)) return 0;
  const isNews = Math.max(w.weekPct ?? 0, w.monthPct ?? 0) > NEWS_PCT;
  return isNews && !w.why ? 0 : w.score;
}

/** Works out the score, level and texts from the evidence as it stands now. */
export function assemble(f: HotFacts, now: Timestamp): HotPlace {
  const today = isoDay(now);
  const items = (f.articles?.items ?? []).filter((a) => daysBetween(a.date, today) <= EVIDENCE_DAYS);
  const articles = f.articles && items.length ? { ...f.articles, items } : null;
  const newest = items.reduce((date, a) => (a.date > date ? a.date : date), "");

  const parts: { score: number; reason: string; signal: Signal; sourceName: string; sourceUrl: string }[] = [];
  const rise = riseScore(f.wikipedia, now);
  const risen = rise ? f.wikipedia : null;
  if (risen) {
    const texts = riseTexts(risen);
    // Why readers came is in an article, and goes when that is too old. Wikipedia only says how many did.
    const source = risen.why ? items[0] : undefined;
    parts.push({
      score: rise, reason: source ? risen.why! : texts.reason,
      sourceName: source?.host ?? "Wikipedia", sourceUrl: source?.url ?? articleUrl(risen.title),
      signal: { source: "wikipedia", label: "Wikipedia", value: texts.signal },
    });
  }
  if (articles) {
    const publishers = new Set(items.map((a) => a.host)).size;
    parts.push({
      score: scoreMentions(publishers, Math.max(0, daysBetween(newest, today))), reason: articles.reason,
      sourceName: items[0].host, sourceUrl: items[0].url,
      signal: { source: "articles", label: "In the press", value: `${plural(publishers, "publisher")} in ${EVIDENCE_DAYS} days` },
    });
  }
  // Ties go to the article: it says what happened, and a reader count doesn't.
  parts.sort((a, b) => b.score - a.score || (a.signal.source === "articles" ? -1 : 1));

  const blocked = f.blockedUntil !== null && f.blockedUntil.toMillis() > now.toMillis();
  const score = blocked ? 0 : combineScores(parts.map((p) => p.score));
  // The row goes when its last evidence does, or with Google's coordinates if that is sooner.
  const useful = Math.max(
    articles ? Date.parse(newest) + (EVIDENCE_DAYS + 1) * 86_400_000 : 0,
    hasRisen(f.wikipedia) ? daysFrom(f.wikipedia.countedAt, COUNTED_DAYS).toMillis() : 0,
    blocked ? f.blockedUntil!.toMillis() : 0,
  );
  const located = f.locatedAt ? daysFrom(f.locatedAt, COORDINATE_DAYS).toMillis() : Infinity;
  return {
    ...f, articles, score, level: levelFor(score),
    trend: { weekPct: f.wikipedia?.weekPct ?? null, monthPct: f.wikipedia?.monthPct ?? null },
    reasons: [...new Set(parts.map((p) => p.reason).filter(Boolean))], signals: parts.map((p) => p.signal),
    sourceName: parts[0]?.sourceName ?? "", sourceUrl: parts[0]?.sourceUrl ?? null,
    computedAt: now, expiresAt: Timestamp.fromMillis(Math.min(useful, located)),
  };
}

/** A place seen for the first time, with no evidence yet. */
export function newHotPlace(spot: Spot, about: Pick<HotPlace, "name" | "city" | "category">, now: Timestamp): HotFacts {
  return { ...spot, ...about, id: stableId(spot.placeId), wikipedia: null, articles: null, blockedUntil: null, firstSeenAt: now };
}

/** Today's reader count for a place. What was found out about its rise is kept for a while. */
export function withRise(f: HotFacts, article: Article, trend: TrendScore, now: Timestamp): HotFacts {
  const w = f.wikipedia;
  const known = w?.pageId === article.pageId && w.checkedAt && !isOver(w.checkedAt, CHECKED_DAYS, now) ? w : null;
  return {
    ...f,
    wikipedia: {
      pageId: article.pageId, title: article.title, score: trend.score, weekPct: trend.weekPct, monthPct: trend.monthPct,
      countedAt: now, checkedAt: known?.checkedAt ?? null, why: known?.why ?? null,
    },
  };
}

/** Adds what a search found out: new articles, why readers rose, or bad news. null = found nothing. */
export function withFindings(f: HotFacts, found: FoundPlace | null, now: Timestamp): HotFacts {
  const wikipedia = f.wikipedia && { ...f.wikipedia, checkedAt: now, why: found && !found.bad ? found.reason : f.wikipedia.why };
  if (!found) return { ...f, wikipedia };
  if (found.bad) return { ...f, wikipedia, blockedUntil: daysFrom(now, BLOCK_DAYS) };
  if (!found.items.length) return { ...f, wikipedia };
  // The new ones first, because the reason is from them.
  const older = (f.articles?.items ?? []).filter((a) => !found.items.some((b) => b.url === a.url));
  return { ...f, wikipedia, articles: { reason: found.reason, items: [...found.items, ...older] } };
}

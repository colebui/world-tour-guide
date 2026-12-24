// Puts one hot place together from its evidence: how much its Wikipedia readership rose, and which
// publishers wrote about it lately. Both are stored, so the score can be worked out again every day
// as articles age and readers come and go.

import { Timestamp } from "firebase-admin/firestore";
import type { FoundPlace } from "./findHot";
import { COORDINATES_DAYS } from "./matchPlace";
import { combineScores, EVIDENCE_DAYS, levelFor, scoreMentions, type TrendScore } from "./score";
import { daysFrom, stableId, type HotPlace, type Signal, type Spot, type WikipediaRise } from "./store";
import { daysBetween } from "./text";
import { articleUrl, type Article } from "./wikipediaViews";

/** A rise bigger than this is news. It is shown only once we know what the news is. */
const NEWS_PCT = 150;
/** Counts older than this no longer say anything about now. */
const COUNTED_DAYS = 3;
/** How long a place stays off the meter after attention for a bad reason. */
const BLOCK_DAYS = 21;
/** Without a sign of life the row goes after this long, even if an article would still count. */
const MAX_ROW_DAYS = 30;

type Evidence = Pick<HotPlace, "wikipedia" | "articles" | "blockedUntil">;
export type HotFacts = Omit<HotPlace, "score" | "level" | "trend" | "reasons" | "signals" | "sourceName" | "sourceUrl" | "computedAt" | "expiresAt">;

const isoDay = (t: Timestamp) => t.toDate().toISOString().slice(0, 10);
const plural = (n: number, one: string) => `${n} ${one}${n === 1 ? "" : "s"}`;

/** "Readers up 120% this week", from whichever window grew. */
function riseText(w: WikipediaRise): string {
  const week = w.weekPct ?? 0;
  const month = w.monthPct ?? 0;
  return week >= month ? `Readers up ${week}% this week` : `Readers up ${month}% this month`;
}

/** The points a Wikipedia rise is worth right now. */
function riseScore(w: WikipediaRise | null, now: Timestamp): number {
  if (!w || !w.checkedAt || daysFrom(w.countedAt, COUNTED_DAYS).toMillis() < now.toMillis()) return 0;
  const isNews = Math.max(w.weekPct ?? 0, w.monthPct ?? 0) > NEWS_PCT;
  return isNews && !w.why ? 0 : w.score;
}

/** Works out the score, level and texts from the evidence as it stands now. Pure; tested. */
export function assemble(f: HotFacts, now: Timestamp): HotPlace {
  const today = isoDay(now);
  const items = (f.articles?.items ?? []).filter((a) => daysBetween(a.date, today) <= EVIDENCE_DAYS)
    .sort((a, b) => b.date.localeCompare(a.date));
  const publishers = new Set(items.map((a) => a.host)).size;
  const articles = f.articles && items.length ? { ...f.articles, items } : null;

  const parts: { score: number; reason: string; signal: Signal; sourceName: string; sourceUrl: string }[] = [];
  const rise = riseScore(f.wikipedia, now);
  if (rise && f.wikipedia) {
    parts.push({
      score: rise, reason: f.wikipedia.why ?? riseText(f.wikipedia), sourceName: "Wikipedia", sourceUrl: articleUrl(f.wikipedia.title),
      signal: { source: "wikipedia", label: "Wikipedia", value: riseText(f.wikipedia) },
    });
  }
  if (articles) {
    parts.push({
      score: scoreMentions(publishers, Math.max(0, daysBetween(items[0].date, today))), reason: articles.reason,
      sourceName: items[0].host, sourceUrl: items[0].url,
      signal: { source: "articles", label: "In the press", value: `${plural(publishers, "publisher")} in ${EVIDENCE_DAYS} days` },
    });
  }
  // Ties go to the article: it says what happened, and a reader count doesn't.
  parts.sort((a, b) => b.score - a.score || (a.signal.source === "articles" ? -1 : 1));

  const blocked = f.blockedUntil !== null && f.blockedUntil.toMillis() > now.toMillis();
  const score = blocked ? 0 : combineScores(parts.map((p) => p.score));
  const lastUse = f.locatedAt ? daysFrom(f.locatedAt, MAX_ROW_DAYS) : daysFrom(now, MAX_ROW_DAYS);
  const useful = Math.max(
    articles ? daysFrom(Timestamp.fromMillis(Date.parse(items[0].date)), EVIDENCE_DAYS + 1).toMillis() : 0,
    f.wikipedia ? daysFrom(f.wikipedia.countedAt, COUNTED_DAYS).toMillis() : 0,
    blocked ? f.blockedUntil!.toMillis() : 0,
  );
  return {
    ...f, articles, score, level: levelFor(score),
    trend: { weekPct: f.wikipedia?.weekPct ?? null, monthPct: f.wikipedia?.monthPct ?? null },
    reasons: [...new Set(parts.map((p) => p.reason).filter(Boolean))], signals: parts.map((p) => p.signal),
    sourceName: parts[0]?.sourceName ?? "", sourceUrl: parts[0]?.sourceUrl ?? null,
    computedAt: now, expiresAt: Timestamp.fromMillis(Math.min(useful, lastUse.toMillis())),
  };
}

/** A new row for a place seen for the first time, with no evidence yet. */
export function newHotPlace(spot: Spot, about: Pick<HotPlace, "name" | "city" | "category">, now: Timestamp): HotFacts {
  return { ...spot, ...about, id: stableId(spot.placeId), wikipedia: null, articles: null, blockedUntil: null, firstSeenAt: now };
}

/** Today's reader count for a place. A rise that was already checked stays checked. Pure; tested. */
export function withRise<T extends Evidence>(f: T, article: Article, trend: TrendScore, now: Timestamp): T {
  const before = f.wikipedia?.pageId === article.pageId ? f.wikipedia : null;
  return {
    ...f,
    wikipedia: {
      pageId: article.pageId, title: article.title, score: trend.score, weekPct: trend.weekPct, monthPct: trend.monthPct,
      countedAt: now, checkedAt: before?.checkedAt ?? null, why: before?.why ?? null,
    },
  };
}

/** Adds what a search found about a place: new articles, why readers rose, or bad news. Pure; tested. */
export function withFindings<T extends Evidence>(f: T, found: FoundPlace | null, now: Timestamp): T {
  const wikipedia = f.wikipedia && { ...f.wikipedia, checkedAt: now, why: found && !found.bad ? found.reason : f.wikipedia.why };
  if (!found) return { ...f, wikipedia };
  if (found.bad) return { ...f, wikipedia, blockedUntil: daysFrom(now, BLOCK_DAYS) };
  const known = new Map([...(f.articles?.items ?? []), ...found.items].map((a) => [a.url, a]));
  return { ...f, wikipedia, articles: { reason: found.reason, items: [...known.values()] } };
}

export const needsNewCoordinates = (spot: Pick<Spot, "locatedAt">, now: Timestamp) =>
  spot.locatedAt !== null && daysFrom(spot.locatedAt, COORDINATES_DAYS).toMillis() < now.toMillis();

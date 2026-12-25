// Puts one hot place together from its evidence: how much its Wikipedia readership rose, and which
// publishers wrote about it lately. Both are stored, so the score is worked out again at every
// look-up as articles age and readers come and go. Everything here is pure and tested.

import { Timestamp } from "firebase-admin/firestore";
import { cellCenter } from "./cells";
import type { FoundPlace } from "./findHot";
import { combineScores, EVIDENCE_DAYS, levelFor, scoreMentions, type Trend, type TrendScore } from "./score";
import { COORDINATE_DAYS, daysFrom, isOver, stableId, type HotPlace, type Mention, type Signal, type Spot, type WikipediaRise } from "./store";
import { daysBetween, isCopier, isPress, pageKey, publisherOf } from "./text";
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
  const recent = f.articles.filter((a) => daysBetween(a.date, today) <= EVIDENCE_DAYS && a.date > badDay);
  const telling = recent.filter((a) => a.reason);
  // The others only add to how many there are, for as long as one says what is new there.
  const articles = telling.length ? recent : [];
  // The place's own site and pages that every place has may say why readers came. They don't show that it's hot.
  const press = articles.filter((a) => isPress(f.name, a.host, f.city ?? ""));
  const originals = press.filter((a) => !isCopier(a.host));
  const newest = (all: Mention[]) => all.reduce((date, a) => (a.date > date ? a.date : date), "");
  const rise = currentRise(f, now);
  const isNews = rise !== null && pctOf(rise) > NEWS_PCT;

  const parts: { score: number; reason: string; signal: Signal; sourceName: string; sourceUrl: string }[] = [];
  // Why readers came is in an article, and goes when that is too old. Wikipedia only says how many did.
  const source = [...originals, ...articles].find((a) => a.reason === rise?.checked?.why);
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
  const lead = [...originals, ...press].find((a) => a.reason);
  if (lead) {
    const publishers = Math.max(1, new Set(originals.map((a) => publisherOf(a.host))).size);
    const written = newest([...originals, lead]); // another copy that comes later is no news
    parts.push({
      score: scoreMentions(publishers, Math.max(0, daysBetween(written, today))), reason: lead.reason,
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
    whileArticlesCount(newest(telling)), whileArticlesCount(badDay), f.blockedUntil?.toMillis() ?? 0,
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

/** Search results spell one address in several ways, such as with "?ref=home" at the end. */
const isSamePage = (a: Mention, b: Mention) => pageKey(a.url) === pageKey(b.url);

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
  const older = f.articles.filter((a) => !found.articles.some((b) => isSamePage(a, b)));
  return { ...f, wikipedia, articles: [...found.articles, ...older] };
}

/**
 * Places with something new in the press, and no bad news. For those it pays to see who else wrote about it,
 * and the ones seen first today go first. Sights that came onto the meter through their readers are left out:
 * those say how hot a sight is, and papers write about a famous one all year.
 */
export const inThePress = (rows: Iterable<HotFacts>, now: Timestamp): HotPlace[] =>
  [...rows].filter((f) => !f.wikipedia && !isBlocked(f, now)).map((f) => assemble(f, now)).filter((h) => h.signals.length > 0)
    .sort((a, b) => b.firstSeenAt.toMillis() - a.firstSeenAt.toMillis() || b.score - a.score);

/**
 * Adds what the search by name found. Who else wrote about it counts, but doesn't say what is new there. A list
 * that was known may have been updated since.
 */
export function withPress(f: HotFacts, found: FoundPlace, today: string): HotFacts {
  if (found.bad) {
    // As if it had been found on the day of its last article: the place may have reopened since.
    const day = found.articles[0]?.date ?? today;
    const next = withFindings(f, found, Timestamp.fromMillis(Date.parse(day)), day);
    return { ...next, blockedUntil: isBlocked(f, next.blockedUntil!) ? f.blockedUntil : next.blockedUntil };
  }
  const known = f.articles.map((a) => ({ ...a, date: found.articles.reduce((date, b) => (isSamePage(a, b) && b.date > date ? b.date : date), a.date) }));
  const others = found.articles.filter((a) => !f.articles.some((b) => isSamePage(a, b)));
  return { ...f, articles: [...known, ...others.map((a) => ({ ...a, reason: "" }))] };
}

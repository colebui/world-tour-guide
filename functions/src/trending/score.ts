// The hot meter's math. Pure functions only, so every rule here is covered by score.test.ts.
//
// "Hot" means GAINING attention, not being popular: the Eiffel Tower is always popular and usually
// not hot. Each source is compared with its own recent past and scored from 0 to 100, then the
// sources are combined. Levels: 40 "Warming up", 60 "Hot", 80 "Red hot", below 40 nothing.

export type HotLevel = "none" | "warming_up" | "hot" | "on_fire";

export const LEVEL_MIN: Record<Exclude<HotLevel, "none">, number> = { warming_up: 40, hot: 60, on_fire: 80 };

export function levelFor(score: number): HotLevel {
  if (score >= LEVEL_MIN.on_fire) return "on_fire";
  if (score >= LEVEL_MIN.hot) return "hot";
  if (score >= LEVEL_MIN.warming_up) return "warming_up";
  return "none";
}

/** Counts per day, oldest first, ending with the last complete day. null = no number for that day. */
export type DailyCounts = readonly (number | null)[];

/** The series' own percent change, as plain as it can be stated. null = not enough data to say. */
export interface Trend {
  /** The last 7 days against the 28 days before them. */
  weekPct: number | null;
  /** The last 28 days against the 28 days before them. */
  monthPct: number | null;
}

export interface TrendScore extends Trend {
  score: number;
}

const WEEK = 7;
const MONTH = 28;
/** Added to both sides when scoring, so a small place needs a bigger rise than a famous one. */
const SMOOTHING = 20;
/** With fewer readers a day than this in the last week, a rise is mostly chance. In December 2026 that was true of 190 of Austin's 200 best-known sights. */
const MIN_PER_DAY = 30;
/** A month's rise only counts while the last week is still this much above the month before it. */
const STILL_UP = 1.15;
/** A change must be this many standard errors away from ordinary day-to-day noise to count. */
const MIN_Z = 2;

const known = (xs: DailyCounts): number[] => xs.filter((x): x is number => typeof x === "number" && x >= 0);
const mean = (xs: number[]) => xs.reduce((a, b) => a + b, 0) / xs.length;

/** Average without the single highest day, so one news story doesn't look like a trend. */
function steadyMean(xs: number[]): number {
  if (xs.length < 4) return mean(xs);
  return (xs.reduce((a, b) => a + b, 0) - Math.max(...xs)) / (xs.length - 1);
}

interface Change {
  /** Typical days in the two windows. */
  now: number;
  before: number;
  /** Growth used for scoring (smoothed). */
  ratio: number;
  /** Growth as shown to people. */
  pct: number | null;
  z: number;
}

function change(recentDays: DailyCounts, baseDays: DailyCounts): Change | null {
  const recent = known(recentDays);
  const base = known(baseDays);
  // Most of both windows has to be there.
  if (recent.length < recentDays.length * 0.7 || base.length < baseDays.length * 0.7) return null;
  if (recentDays.length === 0 || baseDays.length < WEEK) return null;
  const now = steadyMean(recent);
  const before = steadyMean(base);
  const spread = Math.sqrt(base.reduce((s, x) => s + (x - before) ** 2, 0) / base.length);
  // Counts are never steadier than the square root of their size.
  const noise = Math.max(spread, Math.sqrt(before + 1)) / Math.sqrt(recent.length);
  return {
    now, before,
    ratio: (now + SMOOTHING) / (before + SMOOTHING),
    pct: before > 0 ? Math.round((now / before - 1) * 100) : null,
    z: (now - before) / noise,
  };
}

/** [growth ratio, score]. Between two points the score moves evenly on a log scale. */
const CURVE: readonly (readonly [number, number])[] = [[1, 0], [1.25, 40], [1.6, 60], [2.5, 80], [6, 100]];

export function scoreForRatio(ratio: number): number {
  if (!(ratio > 1)) return 0;
  for (let i = 1; i < CURVE.length; i++) {
    const [r0, s0] = CURVE[i - 1];
    const [r1, s1] = CURVE[i];
    if (ratio <= r1) return Math.round(s0 + ((s1 - s0) * Math.log(ratio / r0)) / Math.log(r1 / r0));
  }
  return 100;
}

/**
 * Scores one daily series against its own past. `areaRatio` is how much the whole area moved in the
 * same weeks (see areaRatios): a holiday week that lifts every sight in town doesn't make each hot.
 */
export function scoreTrend(days: DailyCounts, area: { week: number; month: number } = { week: 1, month: 1 }): TrendScore {
  const week = change(days.slice(-WEEK), days.slice(-(WEEK + MONTH), -WEEK));
  const month = days.length >= MONTH * 2 ? change(days.slice(-MONTH), days.slice(-MONTH * 2, -MONTH)) : null;
  const trend = { weekPct: week?.pct ?? null, monthPct: month?.pct ?? null };
  if (!week || week.now < MIN_PER_DAY) return { score: 0, ...trend };
  const weekScore = week.z >= MIN_Z ? scoreForRatio(week.ratio / area.week) : 0;
  // Growth that lasts a whole month is rarer than a good week, so the same change counts for more.
  const lasted = month !== null && month.z >= MIN_Z && week.now >= month.before * STILL_UP;
  const monthScore = lasted ? scoreForRatio((month.ratio / area.month) ** 1.2) : 0;
  return { score: Math.max(weekScore, monthScore), ...trend };
}

const MIN_SERIES_FOR_AREA = 8;
const clamp = (x: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, x));

function median(xs: number[]): number {
  const s = [...xs].sort((a, b) => a - b);
  const mid = s.length >> 1;
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
}

/**
 * How much an area's series rose together in a week and in a month. 1 when they didn't, or when there
 * are too few to say: a quiet week for the whole town doesn't make a steady place hot.
 */
export function areaRatios(all: readonly DailyCounts[]): { week: number; month: number } {
  const ratios = (pick: (d: DailyCounts) => Change | null) => {
    const found = all.map(pick).filter((c): c is Change => c !== null).map((c) => c.ratio);
    return found.length >= MIN_SERIES_FOR_AREA ? clamp(median(found), 1, 1.5) : 1;
  };
  return {
    week: ratios((d) => change(d.slice(-WEEK), d.slice(-(WEEK + MONTH), -WEEK))),
    month: ratios((d) => (d.length >= MONTH * 2 ? change(d.slice(-MONTH), d.slice(-MONTH * 2, -MONTH)) : null)),
  };
}

/** Older articles don't show that a place is hot now. */
export const EVIDENCE_DAYS = 45;

/** For 1, 2, 3 and more publishers. */
const PUBLISHER_SCORES = [45, 55, 65, 75, 82, 88, 92];

/**
 * 1 publisher is "Warming up", 3 are "Hot" and 5 "Red hot". What was written this week counts for more, so
 * then 2 and 4 are enough. When it was all a month ago it takes 2, 4 and 7.
 */
export function scoreMentions(publishers: number, newestAgeDays: number): number {
  if (publishers <= 0) return 0;
  const base = PUBLISHER_SCORES[Math.min(publishers, PUBLISHER_SCORES.length) - 1];
  return base + (newestAgeDays <= 7 ? 5 : newestAgeDays > 30 ? -10 : 0);
}

/**
 * The strongest source decides, and a second one that agrees adds a little. They don't add up in
 * full, because an article is often the reason the readers came.
 */
export function combineScores(scores: readonly number[]): number {
  const agree = scores.filter((s) => s >= LEVEL_MIN.warming_up).length > 1;
  return clamp(Math.max(0, ...scores) + (agree ? 10 : 0), 0, 100);
}

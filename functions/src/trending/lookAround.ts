// lookAround: finds out what's hot and what's on in one area. It runs in the background when someone
// opens an area where something is due (see areas.ts), usually for a few minutes:
//
//   sights    counts Wikipedia's readers for the 200 best-known places, then has Claude find out why
//             the ones that rose did, so a tragedy never shows up as "hot"
//   articles  has Claude look for places that publishers just wrote about
//   publishers  then has it look for everyone else who wrote about them
//   karaoke   has Claude look for weekly karaoke nights, on the sites of bars and of those who run them
//   trivia    does the same for quiz nights
//   nights    does it for whatever else happens every week, such as open mic and live jazz
//   events    has Claude look for one-off events and what runs for weeks
//
// A search for weekly nights that ends with only a few places is followed by a second one, for the bars that
// seem to have such a night (leads.ts). So is one that couldn't get to all the nights that have to be found
// again. Every part saves its rows when it has them, so the app fills up while the rest is still running.
//
// The look takes tokens from whoever opened the area (../tokens.ts), for each part that was searched and went well.

import { setTimeout as wait } from "node:timers/promises";
import * as logger from "firebase-functions/logger";
import { onDocumentCreated } from "firebase-functions/v2/firestore";
import { Timestamp } from "firebase-admin/firestore";
import { unlinkIfDeleted } from "../account";
import { ANTHROPIC_API_KEY, GOOGLE_API_KEY } from "../secrets";
import { areaTokens, Tab } from "../tokens";
import { newUsageContext, SYSTEM_UID, usageSaved, type UsageContext } from "../usage";
import { claimParts, COVERED_M, finishPart, keepLeads, REQUESTS_COLLECTION, skipPages, stopLooking, waitForMoney, type Part } from "./areas";
import { OverBudget, withinBudget } from "./budget";
import { cellCenter, cellOf, cellsWithin, distanceMeters } from "./cells";
import { checkEvents, kindOf, KINDS, listStored, MAX_LEADS, searchEvents, venueKey, type FirstSearch, type Kind, type Listed } from "./findEvents";
import { checkHotPlaces, checkPress, pressOnly, searchHot, searchPress, searchReasons, type FoundPlace } from "./findHot";
import { assemble, currentRise, inThePress, needsReason, newHotPlace, withFindings, withPress, withRise, type HotFacts } from "./hotPlaces";
import { saveEvents, toLocalEvent } from "./localEvents";
import { leadsAfter, type Leads } from "./leads";
import { closestName, matchPlaces } from "./matchPlace";
import { isRun } from "./recurrence";
import { areaRatios, levelFor, scoreTrend, type TrendScore } from "./score";
import {
  daysFrom, EVENTS_COLLECTION, HOT_COLLECTION, isOver, KNOWN_DAYS, LISTED_DAYS, rebuildCell, recordJob, rowsIn, saveRows, stableId,
  type HotPlace, type JobCounts, type LocalEvent,
} from "./store";
import { articleName, fetchSurroundings, fetchViews, type Article, type Surroundings } from "./wikipediaViews";
import { LOOK_RADIUS_M, timeZoneAt, whereIs, type Where } from "./where";

const MAX_SIGHTS = 200;
const MAX_NEW_PLACES = 12;
const MAX_REASONS = 8;
/** With second searches a new area can take most of a day's look-ups on Google. */
const MAX_VENUES: Record<Kind, number> = { karaoke: 15, trivia: 15, nights: 15, events: 20 };
/** One look for weekly nights finds only some. When it brings this many new places, the next one comes sooner. */
const MORE_TO_FIND = 3;
/** While people in the middle of the area see fewer places than this with such a night, a second search looks for bars by name. */
const ENOUGH_PLACES = 8;
/** The first search looks for this many bars by name, because it also has to find new ones. A second one can take MAX_LEADS. */
const FIRST_LEADS = MAX_LEADS / 2;
/** Both have to be over by then, so that the function can still save what they found. A search needs a few minutes. */
const [BOTH_SEARCHES_S, ONE_SEARCH_S] = [440, 120];
/** What each of Claude's searches is expected to use: USD, and look-ups on Google for what it finds. */
const COST = {
  reasons: { usd: 0.15, matches: 0 }, // about places that were already looked up
  articles: { usd: 0.4, matches: MAX_NEW_PLACES },
  publishers: { usd: 0.25, matches: 0 },
  karaoke: { usd: 0.2, matches: 8 }, // more in a big city, if there are any left
  trivia: { usd: 0.2, matches: 8 },
  nights: { usd: 0.2, matches: 8 },
  events: { usd: 0.4, matches: 12 },
};
/** A second search leaves this much of the day's money, because the publishers are counted last. */
const LEFT_FOR_OTHERS = COST.publishers.usd;
/** The others wait for hot places only this long. Counting readers takes a few seconds, but Wikipedia can be busy. */
const MAX_WAIT_MS = 10_000;
/** How far Google's place may be from Wikipedia's coordinates. Parks are big. */
const NEAR_ARTICLE_M = 1_500;
/** How far around someone the app looks (NearbyRequest.reach there). */
const APP_REACH_M = 8_000;
/** How far from the middle of the area a place found on the web may be. People at its edge are shown that much. */
const REACH_M = COVERED_M + APP_REACH_M;
/**
 * What the app gets until it's over isn't searched for again. Under another name it could end up there twice.
 * Only a concert whose time isn't known yet is worth another look.
 */
const isListedToItsEnd = ({ recurrence: r, lastVerifiedAt, expiresAt }: LocalEvent) =>
  (isRun(r) || r.startTime !== null) && expiresAt.toMillis() <= daysFrom(lastVerifiedAt, LISTED_DAYS).toMillis();
/** With no town around and fewer known places than this, there is nothing to search the web for. */
const MIN_PLACES = 5;

const WEEKDAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
/** Every cell that something found can be in. */
const cellsAround = (cell: string) => cellsWithin(cellCenter(cell), REACH_M);

type Rows = Map<string, HotFacts>;

/** One of each kind, then the next of each, until every list is used up. */
function inTurns<T>(rows: readonly T[], kindOf: (row: T) => string): T[] {
  const kinds = new Map<string, T[]>();
  for (const row of rows) kinds.set(kindOf(row), [...(kinds.get(kindOf(row)) ?? []), row]);
  return rows.flatMap((_, i) => [...kinds.values()].flatMap((kind) => kind.slice(i, i + 1)));
}

async function knownPlaces(w: Where): Promise<Rows> {
  return new Map((await rowsIn<HotPlace>(HOT_COLLECTION, cellsAround(w.cell))).map((h) => [h.id, h]));
}

async function saveHot(rows: Iterable<HotFacts>, counts: JobCounts): Promise<void> {
  const now = Timestamp.now();
  const places = [...rows].map((f) => assemble(f, now));
  await saveRows(HOT_COLLECTION, places);
  counts.itemsWritten = places.filter((p) => p.level !== "none").length;
}

async function lookAtSights(w: Where, articles: Article[], skip: number[], usage: UsageContext, counts: JobCounts, onStart: () => void): Promise<void> {
  const views = await fetchViews(articles.map((a) => a.pageId));
  const rows = await knownPlaces(w); // after the slow part, because a neighboring area's search can change the same places
  const now = Timestamp.now();
  counts.itemsRead = views.size;
  const area = areaRatios([...views.values()]);
  const rowOf = new Map([...rows.values()].map((r) => [r.wikipedia?.pageId, r.id]));

  const rising: { article: Article; trend: TrendScore }[] = [];
  for (const article of articles) {
    const trend = scoreTrend(views.get(article.pageId) ?? [], area);
    const known = rows.get(rowOf.get(article.pageId) ?? "");
    if (known) rows.set(known.id, withRise(known, article, trend, now));
    else if (levelFor(trend.score) !== "none" && !skip.includes(article.pageId)) rising.push({ article, trend });
  }

  const fresh = rising.sort((a, b) => b.trend.score - a.trend.score).slice(0, MAX_NEW_PLACES);
  const spots = await matchPlaces(
    fresh.map(({ article: a }) => ({ name: articleName(a.title), address: w.city ?? "", near: a, maxMeters: NEAR_ARTICLE_M })), usage);
  const noNewPlace: number[] = [];
  fresh.forEach(({ article: a, trend }, i) => {
    const spot = spots[i];
    const known = spot && rows.get(stableId(spot.placeId));
    // Google has no open place by that name, or another page about the same place counts already.
    if (spot === null || (known && currentRise(known, now))) noNewPlace.push(a.pageId);
    else if (spot) {
      // Wikipedia's own coordinates may be kept for good, so those are the ones stored.
      const at = { placeId: spot.placeId, lat: a.lat, lng: a.lng, cell: cellOf(a), locatedAt: null };
      const f = known ?? newHotPlace(at, { name: articleName(a.title), city: w.city, category: a.category }, now);
      // A row from the article search stays in its cell, or the old cell's copy would have the place too.
      rows.set(f.id, withRise({ ...f, ...at, cell: f.cell }, a, trend, now));
    }
  });
  await Promise.all([saveHot(rows.values(), counts), skipPages(w.cell, noNewPlace)]);

  const unexplained = [...rows.values()].filter((f) => needsReason(f, now))
    .sort((a, b) => b.wikipedia!.score - a.wikipedia!.score).slice(0, MAX_REASONS);
  if (!unexplained.length) return;
  const asked = unexplained.map((f) => f.name);
  const answer = await withinBudget(COST.reasons, () => { onStart(); return searchReasons(w, asked, usage); });
  counts.costUsd = answer.costUsd;
  const found = checkHotPlaces(answer, w.today);
  const latest = await knownPlaces(w); // that took minutes, so again
  for (const { id, name } of unexplained) {
    const f = latest.get(id);
    if (!f) continue;
    // With good and bad news about one place, the bad news keeps it off the meter.
    const about = found.filter((p) => closestName(p.name, asked) === name);
    latest.set(id, about.reduce((g, p) => withFindings(g, p, now, w.today), withFindings(f, null, now, w.today)));
  }
  await saveHot(latest.values(), counts);
}

async function lookForArticles(w: Where, sights: Promise<unknown>, usage: UsageContext, counts: JobCounts, onStart: () => void): Promise<void> {
  const answer = await withinBudget(COST.articles, () => { onStart(); return searchHot(w, usage); });
  counts.costUsd = answer.costUsd;
  // Bad news about a place on the meter goes first, so that a long answer doesn't lose it.
  const onMeter = (await rowsIn<HotPlace>(HOT_COLLECTION, cellsAround(w.cell))).filter((h) => h.level !== "none").map((h) => h.name);
  const isUrgent = (p: FoundPlace) => p.bad && closestName(p.name, onMeter) !== undefined;
  const found = pressOnly(checkHotPlaces(answer, w.today))
    .sort((a, b) => Number(isUrgent(b)) - Number(isUrgent(a))).slice(0, MAX_NEW_PLACES);
  counts.itemsRead = found.length;
  const spots = await matchPlaces(
    found.map((p) => ({ name: p.name, address: p.address, near: w.center, maxMeters: REACH_M, closedToo: p.bad })), usage);
  await sights; // both can change the same place's row, so they take turns to save
  const rows = await knownPlaces(w);
  const now = Timestamp.now();
  found.forEach((p, i) => {
    const spot = spots[i];
    if (!spot) return;
    const f = rows.get(stableId(spot.placeId)) ?? newHotPlace(spot, { name: p.name, city: w.city, category: p.category }, now);
    // Coordinates from Google are replaced by today's. Wikipedia's stay.
    const next = withFindings(f.wikipedia ? f : { ...f, ...spot }, p, now, w.today);
    // Why its readers rose still has to be looked up when nobody has yet. This may not be the reason.
    rows.set(f.id, f.wikipedia?.checked === null ? { ...next, wikipedia: f.wikipedia } : next);
  });
  await saveHot(rows.values(), counts);
}

/**
 * Has Claude look for each place by name. The search that finds new places stops at one article about each,
 * and the meter goes by how many publishers there are. It may also come across bad news. People see the
 * places while it runs, and how hot each one is gets clear when it's done.
 */
async function countPublishers(w: Where, usage: UsageContext, counts: JobCounts): Promise<void> {
  const asked = inThePress((await knownPlaces(w)).values(), Timestamp.now()).slice(0, MAX_NEW_PLACES);
  if (!asked.length) return;
  const places = asked.map((h) => ({ name: h.name, city: h.city, about: h.reasons[0] }));
  const answer = await withinBudget(COST.publishers, () => searchPress(w, places, usage));
  counts.costUsd = answer.costUsd;
  const found = checkPress(answer, places, w.today);
  counts.itemsRead = found.reduce((n, p) => n + (p?.articles.length ?? 0), 0);
  const rows = await knownPlaces(w); // that took minutes, so again
  asked.forEach(({ id }, i) => {
    const [f, p] = [rows.get(id), found[i]];
    if (f && p) rows.set(id, withPress(f, p, w.today));
  });
  await saveHot(rows.values(), counts);
}

/** What a search for one kind of event brought. */
interface Searched {
  /** For the next one. */
  leads: Leads;
  first: FirstSearch;
  /** Places with such events that weren't stored before, and those near the middle of the area that needn't be found again yet. */
  fresh: number;
  near: number;
  /** There were more nights that have to be found again than one search can look for. */
  hasOld: boolean;
}

/**
 * `listed` is one for all searches of a look. A second search gets what the `first` one left, and has to `leave`
 * money for others.
 */
async function searchOnce(
  w: Where, kind: Kind, listed: Listed, leads: Leads | undefined, usage: UsageContext, counts: JobCounts,
  { first, maxSeconds, leave }: { first?: FirstSearch; maxSeconds?: number; leave?: number } = {},
): Promise<Searched> {
  const now = Timestamp.now();
  const stored = async () => (await rowsIn<LocalEvent>(EVENTS_COLLECTION, cellsAround(w.cell))).filter((e) => e.expiresAt.toMillis() > now.toMillis());
  const known = (await stored()).filter((e) => kindOf(e) === kind);
  const recent = known.filter((e) => !isOver(e.lastVerifiedAt, KNOWN_DAYS, now) || isListedToItsEnd(e));
  const names = recent.map(({ title, placeName, recurrence: r, sourceName }) =>
    `${title} at ${placeName}, ${r.kind === "weekly" ? WEEKDAYS[r.weekday] : r.lastDate ? `until ${r.lastDate}` : r.date} (${sourceName})`);
  const namesOf = (rows: LocalEvent[]) => rows.map((e) => e.placeName);
  // What an editor hid, or only people further away see, isn't worth another search from here.
  const old = namesOf(known.filter((e) => !e.hidden && distanceMeters(w.center, e) <= REACH_M));
  const before = leadsAfter(leads, { known: namesOf(recent), old }, w.city, now);
  const hints = { leads: kind === "events" ? [] : before.names.slice(0, first ? MAX_LEADS : FIRST_LEADS), first };
  const answer = await withinBudget(COST[kind], () => searchEvents(w, kind, names, usage, { ...hints, maxSeconds }), leave);
  counts.costUsd += answer.costUsd;
  const named = new Set<string>();
  const found = checkEvents(answer, w.today, { listed: listStored(listed, await stored()), leads: named });
  counts.itemsRead += found.length;

  // Every venue is looked up once, however many nights it has. A city has more concerts than anything else,
  // so with too many venues every kind takes turns. Or no exhibition would ever show there.
  const all = [...new Map(found.map((e) => [venueKey(e), e])).values()];
  const venues = inTurns(all, (e) => `${e.recurrence.kind} ${e.category}`).slice(0, MAX_VENUES[kind]);
  const spots = await matchPlaces(venues.map((v) => ({ name: v.venue, address: v.address, near: w.center, maxMeters: REACH_M })), usage);
  const spotOf = new Map(venues.map((v, i) => [venueKey(v), spots[i]]));
  const events = found.flatMap((e) => {
    const spot = spotOf.get(venueKey(e));
    // The venue's own time zone: some towns lie right on a border.
    return spot ? [toLocalEvent(e, spot, { city: w.city, timeZone: timeZoneAt(spot) }, now)] : [];
  });
  counts.itemsWritten += await saveEvents(events);

  const idsOf = (rows: LocalEvent[]) => new Set(rows.map((e) => e.placeId));
  const there = [...recent, ...events.filter((e) => kindOf(e) === kind)];
  const [had, has] = [idsOf(known), idsOf(there)];
  const venuesWith = (spot: null | undefined) => all.filter((v) => spotOf.get(venueKey(v)) === spot).map((v) => v.venue);
  const unplaced = venuesWith(null);
  const left = leadsAfter(before, {
    known: [...namesOf(there), ...namesOf(known.filter((e) => has.has(e.placeId)))], // what the web calls it now, and before
    old, proven: venuesWith(undefined), unplaced, queries: answer.trail.queries, named: [...named],
  }, w.city, now);
  const next: Searched = {
    leads: left, first: { ...answer.trail, unplaced },
    fresh: [...has].filter((id) => !had.has(id)).length,
    near: idsOf(there.filter((e) => distanceMeters(w.center, e) <= APP_REACH_M)).size,
    hasOld: old.some((name) => left.names.includes(name) && !hints.leads.includes(name)),
  };
  logger.info("looked for events", { kind, venues: all.length, fresh: next.fresh, near: next.near, leads: next.leads.names });
  return next;
}

/** Returns true when there must be more weekly nights to find. `leads` are what the last look left. */
async function lookForEvents(
  w: Where, kind: Kind, listed: Listed, leads: Leads | undefined, usage: UsageContext, counts: JobCounts,
): Promise<boolean> {
  const end = performance.now() + BOTH_SEARCHES_S * 1000;
  const first = await searchOnce(w, kind, listed, leads, usage, counts);
  if (kind === "events") return false;
  await keepLeads(w.cell, kind, first.leads); // now, or they would be lost if this function dies during the second search
  if (!first.leads.names.length || (first.near >= ENOUGH_PLACES && !first.hasOld)) return first.fresh >= MORE_TO_FIND;
  const maxSeconds = Math.floor((end - performance.now()) / 1000);
  const second = maxSeconds < ONE_SEARCH_S ? null
    : await searchOnce(w, kind, listed, first.leads, usage, counts, { first: first.first, maxSeconds, leave: LEFT_FOR_OTHERS }).catch((err) => {
      counts.costUsd += (err as { costUsd?: number }).costUsd ?? 0;
      logger.warn("the second search for events didn't work", { kind, error: String(err) });
      return null;
    });
  // What the first one found is there already, so it isn't all due again in three hours. The bars can wait for tomorrow.
  if (!second) return true;
  await keepLeads(w.cell, kind, second.leads);
  return first.fresh + second.fresh >= MORE_TO_FIND || second.hasOld;
}

/**
 * Starts a search and waits until it has set its money aside or turned out to need none. So it comes before the next
 * one on a day with little money left.
 */
async function startFirst(search: (onStart: () => void) => Promise<boolean>): Promise<{ done: Promise<boolean> }> {
  let onStart = () => {};
  const started = new Promise<void>((resolve) => { onStart = resolve; });
  const done = search(onStart);
  await Promise.race([started, done, wait(MAX_WAIT_MS, undefined, { ref: false })]);
  return { done };
}

/** Looks up everything that is due in one map cell, for the tokens held under `tabId`. */
export async function lookAroundCell(cell: string, tabId?: string): Promise<void> {
  const [{ parts, skip, leads }, tab] = await Promise.all([claimParts(cell), tabId ? Tab.takeOver(tabId) : undefined]);
  if (!parts.length) return tab?.close();
  const usage: UsageContext = { ...newUsageContext(SYSTEM_UID), tab };
  try {
    // A copy goes with its oldest coordinates, so whoever is waiting gets a new one of what is still good first.
    await Promise.all(cellsAround(cell).map((c) => rebuildCell(c)))
      .catch((err) => logger.error("could not refresh an area's copies", { error: String(err) }));
    let around: Surroundings | undefined;
    await recordJob("area", async (counts) => {
      around = await fetchSurroundings(cellCenter(cell), LOOK_RADIUS_M, MAX_SIGHTS);
      counts.itemsRead = around.places.length;
    });
    if (!around) return; // tried again at the retry time
    const { places, city } = around;
    const w = whereIs(cell, around);

    /** False when it was due and didn't work. It is tried again at the retry time, or once there is new money. */
    const run = async (part: Part, work: (counts: JobCounts) => Promise<boolean | void>): Promise<boolean> => {
      if (!parts.includes(part)) return true;
      let [hasMore, isOutOfMoney] = [false, false];
      const { ok, costUsd } = await recordJob(part, async (counts) => {
        hasMore = (await work(counts).catch((err) => { isOutOfMoney = err instanceof OverBudget; throw err; })) === true;
      });
      const isPaid = costUsd > 0;
      if (ok && isPaid) tab?.done(areaTokens([part]));
      const saved = ok ? finishPart(cell, part, { hasMore, isPaid }) : isOutOfMoney ? waitForMoney(cell, part) : undefined;
      // Without it the retry time stays. The other searches have to go on, because they are paid for.
      await saved?.catch((err) => logger.error("could not save when a part is due again", { part, error: String(err) }));
      return ok;
    };
    if (!city && places.length < MIN_PLACES) {
      // Now and then Wikipedia answers without a single article where it has hundreds, so then it's asked again at the retry time.
      if (places.length) await Promise.all(parts.map((part) => finishPart(cell, part)));
      return;
    }
    const listed: Listed = new Map();
    const { done: sights } = await startFirst((onStart) => run("sights", (c) => lookAtSights(w, places, skip, usage, c, onStart)));
    const { done: articles } = await startFirst((onStart) => run("articles", (c) => lookForArticles(w, sights, usage, c, onStart)));
    await Promise.all([
      // Without new articles there is nothing new to count, so the two are tried again together.
      Promise.all([articles, sights]).then(([ok]) => ok && run("publishers", (c) => countPublishers(w, usage, c))),
      ...(Object.keys(KINDS) as Kind[]).map((kind) => run(kind, (c) => lookForEvents(w, kind, listed, leads[kind], usage, c))),
    ]);
  } finally {
    await Promise.all([stopLooking(cell), usageSaved(usage)]);
    if (tab) await unlinkIfDeleted(tab.uid);
  }
}

/** Runs whenever nearbyNow asks for a look. */
export const lookAround = onDocumentCreated(
  { document: `${REQUESTS_COLLECTION}/{id}`, secrets: [ANTHROPIC_API_KEY, GOOGLE_API_KEY], timeoutSeconds: 540, memory: "512MiB", maxInstances: 5 },
  async (event) => {
    const cell = event.data?.get("cell");
    if (typeof cell === "string") await lookAroundCell(cell, event.data?.get("tab"));
  },
);

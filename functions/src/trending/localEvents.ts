// Turns the events a search found into the rows that are stored: one per night, whatever each search
// calls it.

import { getFirestore, Timestamp } from "firebase-admin/firestore";
import type { FoundEvent } from "./findEvents";
import { sameName, wordsApart } from "./matchPlace";
import { addDays, dayOf, isOn, isQuiet, isRun, localDateOf, weekdayOf, withDates, type Recurrence } from "./recurrence";
import {
  COORDINATE_DAYS, DAY_MS, daysFrom, EVENTS_COLLECTION, HIDDEN_COLLECTION, isOver, KNOWN_DAYS, LISTED_DAYS, saveRows, stableId,
  type LocalEvent, type Spot,
} from "./store";
import { words } from "./text";

/** The end of the day after, so what was on that day is over by then in every time zone. */
const endOf = (day: string) => Date.parse(day) + 2 * DAY_MS;

/** Pure; tested. */
export function toLocalEvent(e: FoundEvent, spot: Spot, at: { city: string | null; timeZone: string }, now: Timestamp): LocalEvent {
  const r = e.recurrence;
  // One row per kind of night and weekday, so a new name for the same karaoke night updates its row.
  // The others go by their names: a museum shows several exhibitions at a time, and a hall has two bands
  // in one evening.
  const which = r.kind === "weekly" ? [] : [...words(e.title), ...(isRun(r) ? [] : [r.startTime ?? ""])];
  return {
    ...spot, id: stableId(spot.placeId, e.category, dayOf(r), ...which), placeName: e.venue, city: at.city, timeZone: at.timeZone,
    title: e.title, category: e.category, recurrence: r,
    source: "web", sourceName: e.sourceName, sourceUrl: e.sourceUrl, confidence: e.confidence,
    firstSeenAt: now, lastVerifiedAt: now, hidden: false,
    // Everything has to be found again within four weeks. A one-off goes a day after it happened.
    expiresAt: Timestamp.fromMillis(Math.min(daysFrom(now, COORDINATE_DAYS).toMillis(), r.kind === "once" ? endOf(r.lastDate ?? r.date) : Infinity)),
  };
}

const SMALL_WORDS = ["the", "a", "an", "and", "of", "at", "on", "in", "de", "da", "do", "la", "el"];
// Words that say when a night is, not what it is.
const FILLERS = new Set([
  ...SMALL_WORDS, "every", "weekly", "night", "nights",
  ...["sun", "mon", "tues", "wednes", "thurs", "fri", "satur"].flatMap((day) => [`${day}day`, `${day}days`]),
]);

/** "Karaoke Night" is "Thursday Karaoke". sameName() is for venues: to it "club" and "house" say nothing, and here they do. */
function sameTitle(a: string, b: string): boolean {
  const [x, y] = [a, b].map((title) => {
    const all = words(title);
    const telling = all.filter((w) => !FILLERS.has(w));
    return new Set(telling.length ? telling : all);
  });
  if (!x.size) return a === b;   // the band "!!!"
  return x.size === y.size && [...x].every((w) => y.has(w));
}

// Words that make it something else than the rest of its name says: the children's party isn't the party.
const SOMETHING_ELSE = new Set((
  "kid kids child children childrens family infantil criancas ninos matinee early late after afterparty " +
  "brunch lunch almoco dinner jantar cena class classes lesson lessons aula aulas clase workshop").split(" "));

const isSomethingElse = (a: string, b: string) => wordsApart(a, b).some((w) => SOMETHING_ELSE.has(w));

// What goes on during something else: "Happy Hour Trivia" isn't just the "Happy Hour".
const GAMES = ["karaoke", "trivia", "quiz", "bingo"];
const hasGame = (title: string) => words(title).some((w) => GAMES.includes(w));

/** "Capitão Fausto live" is "Capitão Fausto", and "Capitão Fausto for Kids" isn't. */
const isAlike = (a: string, b: string) => sameName(a, b, FILLERS) && !isSomethingElse(a, b);

// Words that say what kind of thing runs for weeks, not which one, and how others say the same.
const RUN_KINDS: Record<string, string> = {
  christmas: "xmas holiday natal navidad noel natale",
  market: "fair mercado mercadillo feira feria marche foire mercato markt",
  "christmas market": "weihnachtsmarkt christkindlmarkt kerstmarkt",
  exhibition: "exhibit show exposicao exposicion exposition mostra ausstellung",
  festival: "festa fiesta fete",
};
const IN_ENGLISH = new Map(Object.entries(RUN_KINDS).flatMap(([kind, others]) => others.split(" ").map((word) => [word, kind])));

/**
 * For two things at one place until the same day: "Mercado de Natal – Wonderland Lisboa" is "Wonderland
 * Lisboa'26 Christmas Market", and "Mercado de Natal" alone is "Christmas Market".
 */
function sameRun(a: string, b: string): boolean {
  const [x, y] = [a, b].map((title) =>
    words(title.replace(/\d+/g, " ")).filter((w) => !SMALL_WORDS.includes(w)).map((w) => IN_ENGLISH.get(w) ?? w).join(" "));
  return sameName(x, y, new Set(Object.keys(RUN_KINDS)));
}

/** What tells one night from another. */
interface Night {
  id: string;
  placeId: string;
  title: string;
  /** As dayOf() has it. */
  day: string;
  /** The last day of something that runs for weeks. */
  until: string | null;
  startTime: string | null;
}

const lastDayOf = (r: Recurrence) => (r.kind === "once" ? r.lastDate ?? null : null);
const nightOf = ({ id, placeId, title, recurrence: r }: LocalEvent): Night =>
  ({ id, placeId, title, day: dayOf(r), until: lastDayOf(r), startTime: r.startTime });

/**
 * Is an event this night, or one date of this weekly night? Another search may file it under another
 * kind, which gives it another id. On another day it is a different event: a bar may have moved its
 * karaoke. What runs for weeks is on every day until it's over: a market's Christmas week isn't its
 * every Saturday.
 */
function isNight(n: Night, e: LocalEvent): boolean {
  const r = e.recurrence;
  if (n.id === e.id) return true;
  if (n.placeId !== e.placeId) return false;
  if (n.until && n.until === lastDayOf(r) && sameRun(n.title, e.title)) return true;
  const isDate = r.kind === "once" && !isRun(r);
  const [from, to] = [n.startTime, r.startTime];
  // One site says when a concert starts, and another calls it "live". Two weekly nights are only one when both say when.
  const isThen = isDate ? !from || !to || from === to : r.kind === "weekly" && !!from && from === to && hasGame(n.title) === hasGame(e.title);
  if (n.day === dayOf(r) && isThen && isAlike(n.title, e.title)) return true;
  if (n.until && !isRun(r) && e.expiresAt.toMillis() > endOf(n.until)) return false;
  const days = [dayOf(r), "run", ...(isDate ? [String(weekdayOf(r.date))] : [])];
  return days.includes(n.day) && sameTitle(n.title, e.title);
}

/** An event an editor hid. It outlives the row, so a later search can't bring the event back. */
export interface HiddenEvent extends Night {
  hiddenAt: Timestamp;
}

export const toHidden = (e: LocalEvent, now = Timestamp.now()): HiddenEvent => ({ ...nightOf(e), hiddenAt: now });

/** Pure; tested. */
export const isHidden: (h: HiddenEvent, e: LocalEvent) => boolean = isNight;

/** What says more: a date, a night of every week, or something that runs for weeks and is then over. */
const breadth = ({ recurrence: r }: LocalEvent) => (isRun(r) ? 2 : r.kind === "weekly" ? 1 : 0);

/** The surest page first, and of two that are as sure the newer one. */
const bySureness = (a: LocalEvent, b: LocalEvent) => b.confidence - a.confidence || b.lastVerifiedAt.toMillis() - a.lastVerifiedAt.toMillis();

/** Is `a` off, or closed, on the day that `b` is on? Then `b` is what the place has instead. */
const isOffFor = (a: LocalEvent, b: LocalEvent): boolean =>
  breadth(a) > breadth(b) && b.recurrence.kind === "once" && !isOn(a.recurrence, b.recurrence.date);

/** Is there no need for `b` next to `a`? A weekly night stands for its dates for as long as the app gets it. */
function covers(a: LocalEvent, b: LocalEvent): boolean {
  if (!isNight(nightOf(a), b) || isOffFor(a, b)) return false;
  return isRun(a.recurrence) || breadth(a) === breadth(b) || daysFrom(a.lastVerifiedAt, LISTED_DAYS).toMillis() >= b.expiresAt.toMillis();
}

/**
 * Does `a` say that it's off on the day of `b`, and know better? Then `b` is out of date. Not when it has
 * another time: that is something else. So is what has a time while an exhibition is closed, unless the page
 * of the exhibition is the surer one.
 */
function callsOff(a: LocalEvent, b: LocalEvent): boolean {
  const [from, to] = [a.recurrence.startTime, b.recurrence.startTime];
  const isThen = !to || from === to || (!from && (!isRun(a.recurrence) || a.confidence > b.confidence));
  return isOffFor(a, b) && !!a.recurrence.notOn?.includes(dayOf(b.recurrence)) && isNight(nightOf(a), b) && isThen && bySureness(a, b) < 0;
}

const minutes = (time: string) => Number(time.slice(0, 2)) * 60 + Number(time.slice(3));

/**
 * Are two finds of one search two things, though they are on the same day and look alike? It wouldn't
 * list one party twice. So with two names they are two, and with two times they are an early and a late
 * show. Only the doors may open an hour before.
 */
function areTwo(a: LocalEvent, b: LocalEvent): boolean {
  if (breadth(a) || breadth(b)) return false;
  const [from, to] = [a.recurrence.startTime, b.recurrence.startTime];
  return !sameTitle(a.title, b.title) || (!!from && !!to && Math.abs(minutes(from) - minutes(to)) > 60);
}

const ONCE_AN_EVENING: readonly LocalEvent["category"][] = ["karaoke", "trivia"];
const EVENING_MINUTES = 3 * 60;

/** A bar has one karaoke night or quiz in an evening, whatever two pages call it, "Late Night Karaoke" too. The children's quiz is another. */
const isOneAnEvening = (a: LocalEvent, b: LocalEvent) => ONCE_AN_EVENING.includes(a.category) &&
  !wordsApart(a.title, b.title).some((w) => SOMETHING_ELSE.has(w) && !["late", "early"].includes(w));

/** Does a weekly night give way to a special one on its day, such as a Christmas quiz? */
function givesWay(night: LocalEvent, special: LocalEvent): boolean {
  if (breadth(special) || special.placeId !== night.placeId || special.category !== night.category) return false;
  const [from, to, day] = [night.recurrence.startTime, special.recurrence.startTime, dayOf(special.recurrence)];
  const isThen = isOneAnEvening(night, special) ? !from || !to || Math.abs(minutes(from) - minutes(to)) <= EVENING_MINUTES
    // The band that plays when "Live jazz" starts is that evening's jazz.
    : !!from && from === to && (night.category === "live_music" || isAlike(night.title, special.title));
  return isThen && isOn(special.recurrence, day) && isOn(night.recurrence, day);
}

/**
 * What to show. A date is stored next to its weekly night when that runs out first, and until then
 * people would see it twice. Pure; tested.
 */
export function withoutKnownDates(events: readonly LocalEvent[]): LocalEvent[] {
  const nights = events.filter((e) => e.recurrence.kind === "weekly");
  const shown = events.filter((e) => breadth(e) > 0 || !nights.some((n) => isNight(nightOf(n), e) && !isOffFor(n, e)));
  // A special one starts when that night always does, unless its page says when. A surer page that lists the night for that day knows better.
  const isTimed = (n: LocalEvent, e: LocalEvent) => !e.recurrence.startTime ||
    (!!n.recurrence.startTime && n.confidence > e.confidence && !!n.recurrence.listedOn?.includes(dayOf(e.recurrence)));
  return shown.map((e) => {
    if (e.recurrence.kind === "weekly") {
      const off = shown.filter((special) => givesWay(e, special)).map((special) => dayOf(special.recurrence));
      return off.length ? { ...e, recurrence: { ...e.recurrence, notOn: [...(e.recurrence.notOn ?? []), ...off] } } : e;
    }
    const night = nights.find((n) => givesWay(n, e) && isTimed(n, e))?.recurrence;
    return night ? { ...e, recurrence: { ...e.recurrence, startTime: night.startTime, endTime: night.endTime } } : e;
  });
}

/** The day it was found, at the venue. */
const foundOn = (e: LocalEvent) => localDateOf(e.lastVerifiedAt.toDate(), e.timeZone);

/** What several finds of one night say about its dates, from `first` on. For each date the surest one that has it counts. */
function datesOf(finds: readonly LocalEvent[], first: string): [notOn: string[], listedOn: string[]] {
  const is = new Map<string, "on" | "off">();
  for (const { recurrence: r } of [...finds].sort(bySureness).reverse()) {
    (r.kind === "once" && !isRun(r) ? [r.date] : r.listedOn)?.forEach((d) => is.set(d, "on"));
    r.notOn?.forEach((d) => is.set(d, "off"));
  }
  const days = [...is.keys()].filter((d) => d >= first).sort();
  return [days.filter((d) => is.get(d) === "off"), days.filter((d) => is.get(d) === "on")];
}

/**
 * What to store and what to delete when a search found some events and others are stored at the same
 * places, so that each night has one row. A weekly night goes before its dates, then the surest source,
 * then the one that says when it starts, and what is new before what is stored. When a night was first seen
 * stays known, and its time and its days too if the search didn't find out. Pure; tested.
 */
export function mergeNights(found: readonly LocalEvent[], stored: readonly LocalEvent[]): { save: LocalEvent[]; drop: LocalEvent[] } {
  const rank = (e: LocalEvent) => breadth(e) + e.confidence + (e.recurrence.startTime ? 0.01 : 0);
  // One name on most days, without a time, is what a place is like and not what is on.
  const all = [...stored, ...found];
  const isAnyNight = (e: LocalEvent) => !e.recurrence.startTime && new Set(all.flatMap(({ placeId, title, recurrence: r }) =>
    (placeId === e.placeId && r.kind === "weekly" && sameTitle(title, e.title) ? [r.weekday] : []))).size > 4;
  // So "Live jazz" says less than the jam that is known for that evening, and less than anything with a time.
  // Not when the jam takes a break or will soon be gone, because then the evening would be empty.
  const lasts = (x: LocalEvent, e: LocalEvent) => !isOver(x.lastVerifiedAt, KNOWN_DAYS, e.lastVerifiedAt) &&
    !x.recurrence.notOn?.some((day) => day >= foundOn(e) && !isQuiet(day));
  const saysLess = (e: LocalEvent): boolean => e.recurrence.kind === "weekly" && !e.recurrence.startTime && !ONCE_AN_EVENING.includes(e.category) &&
    all.some((x) => x.id === e.id && lasts(x, e) && ((x.recurrence.startTime && stored.includes(x) && !isAlike(x.title, e.title)) ||
      (isAnyNight(e) && !isAnyNight(x) && !sameTitle(x.title, e.title) && !saysLess(x))));
  const save: LocalEvent[] = [];
  // What each page says itself, with the time that was known. A stored date may be newer than a known day off.
  const pages = found.map((e) => {
    const startTime = e.recurrence.startTime ?? stored.find((x) => x.id === e.id)?.recurrence.startTime ?? null;
    return { ...e, recurrence: { ...e.recurrence, startTime } };
  });
  const isReplaced = (old: LocalEvent) => save.some((e) => covers(e, old)) || pages.some((e) => callsOff(e, old));
  for (const e of [...found].sort((a, b) => rank(b) - rank(a))) {
    if (saysLess(e)) continue;
    const known = [...save.filter((s) => !areTwo(s, e)), ...stored.filter((old) => breadth(old) > breadth(e) && !isReplaced(old))];
    if (known.some((other) => covers(other, e)) || [...pages, ...stored].some((other) => callsOff(other, e))) continue;
    const yesterday = addDays(foundOn(e), -1); // which may still be running
    // Which single dates are its own depends on all days off that are known, also from before.
    const before = stored.filter((x) => breadth(x) === breadth(e) && covers(e, x));
    const night = { ...e, recurrence: withDates(e.recurrence, ...datesOf([e, ...before], yesterday)) };
    // The night itself comes before single dates of it, and what is found now before what was known.
    const same = [...found.filter((other) => !areTwo(e, other)), ...stored].filter((other) => covers(night, other)).sort((a, b) => breadth(b) - breadth(a));
    const firstSeenAt = Timestamp.fromMillis(Math.min(...same.map((other) => other.firstSeenAt.toMillis())));
    // An opening night's time isn't the exhibition's, nor are one weekly concert's time and days off another's.
    const alike = [e, ...same].filter((x) => isRun(x.recurrence) === isRun(e.recurrence));
    const isIt = (x: LocalEvent) => x === e || e.recurrence.kind === "once" || isAlike(x.title, e.title) || isOneAnEvening(x, e);
    const timed = alike.filter((x) => x.recurrence.startTime && isIt(x));
    const startTime = timed[0]?.recurrence.startTime ?? null;
    // Many pages don't say when it ends. Then what was known for that start stays.
    const endTime = timed.find((x) => x.recurrence.endTime && x.recurrence.startTime === startTime)?.recurrence.endTime ?? null;
    const [weekdays] = alike.flatMap(({ recurrence: r }) => (r.kind === "once" && r.weekdays ? [r.weekdays] : []));
    // Under another name but at the same time it's the same night too, and off on the same days.
    const those = alike.filter((x) => isIt(x) || (startTime && x.recurrence.startTime === startTime));
    const [notOn, listedOn] = datesOf(those, yesterday);
    // When only other pages have dates, it is no surer than they are. Otherwise their next news about a date wouldn't count.
    const hasDates = (x: LocalEvent) => datesOf([x], yesterday).flat().length > 0;
    const confidence = hasDates(e) ? e.confidence : Math.min(e.confidence, ...those.filter(hasDates).map((x) => x.confidence));
    // Except for weekly nights, the name is part of the id. When that changes it keeps the old one, by
    // which Walk mode remembers that it has mentioned it, unless that is another find's own.
    const olds = e.recurrence.kind === "once" ? alike.filter((x) => stored.includes(x) && !save.some((s) => s.id === x.id)) : [];
    const { id } = olds.find((old) => old.id === e.id) ?? olds.find((old) => !found.some((other) => other.id === old.id)) ?? e;
    const usual = { ...e.recurrence, startTime, endTime, ...(weekdays && { weekdays }) };
    const recurrence = withDates(usual, notOn, usual.kind === "weekly" ? listedOn : []);
    save.push({ ...e, id, recurrence, confidence, firstSeenAt });
  }
  const drop = stored.filter((old) => isReplaced(old) && !save.some((e) => e.id === old.id));
  return { save, drop };
}

/** Firestore takes this many places at a time. */
const PLACES_AT_ONCE = 30;
async function rowsAt<T>(collection: string, placeIds: readonly string[]): Promise<T[]> {
  const ids = [...new Set(placeIds)];
  const parts = Array.from({ length: Math.ceil(ids.length / PLACES_AT_ONCE) }, (_, i) => ids.slice(i * PLACES_AT_ONCE, (i + 1) * PLACES_AT_ONCE));
  const found = await Promise.all(parts.map((part) => getFirestore().collection(collection).where("placeId", "in", part).get()));
  return found.flatMap((rows) => rows.docs.map((d) => d.data() as T));
}
/** What is stored at some places. Expired events may still be among them. */
export const eventsAt = (placeIds: readonly string[]) => rowsAt<LocalEvent>(EVENTS_COLLECTION, placeIds);
export const hiddenEventsAt = (placeIds: readonly string[]) => rowsAt<HiddenEvent>(HIDDEN_COLLECTION, placeIds);

/** Stores events, one row per night. Hidden ones stay hidden. */
export async function saveEvents(found: readonly LocalEvent[]): Promise<number> {
  if (!found.length) return 0;
  const places = found.map((e) => e.placeId);
  const [stored, hidden] = await Promise.all([eventsAt(places), hiddenEventsAt(places)]);
  const now = Timestamp.now();
  const { save, drop } = mergeNights(found, stored.filter((e) => e.expiresAt.toMillis() > now.toMillis()));
  await saveRows(EVENTS_COLLECTION, [
    ...save.map((e) => ({ ...e, hidden: hidden.some((h) => isHidden(h, e)) })),
    ...drop.map((e) => ({ ...e, expiresAt: now })), // which deletes them
  ]);
  return save.length;
}

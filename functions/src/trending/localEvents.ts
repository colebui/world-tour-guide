// Turns the events a search found into the rows that are stored: one per night, whatever each search
// calls it.

import { getFirestore, Timestamp } from "firebase-admin/firestore";
import type { FoundEvent } from "./findEvents";
import { sameName, words, wordsApart } from "./matchPlace";
import { dayOf, isRun, weekdayOf, type Recurrence } from "./recurrence";
import {
  COORDINATE_DAYS, DAY_MS, daysFrom, EVENTS_COLLECTION, HIDDEN_COLLECTION, LISTED_DAYS, saveRows, stableId, type LocalEvent, type Spot,
} from "./store";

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

/** "Capitão Fausto live" is "Capitão Fausto", and "Capitão Fausto for Kids" isn't. */
const isAlike = (a: string, b: string) => sameName(a, b, FILLERS) && !wordsApart(a, b).some((w) => SOMETHING_ELSE.has(w));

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
  // One site says when a concert starts, and another calls it "live".
  const mayBeOne = isDate && n.day === r.date && (!n.startTime || !r.startTime || n.startTime === r.startTime);
  if (mayBeOne && isAlike(n.title, e.title)) return true;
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

/** Is there no need for `b` next to `a`? A weekly night stands for its dates for as long as the app gets it. */
function covers(a: LocalEvent, b: LocalEvent): boolean {
  const isListed = () => Math.min(a.expiresAt.toMillis(), daysFrom(a.lastVerifiedAt, LISTED_DAYS).toMillis()) >= b.expiresAt.toMillis();
  return isNight(nightOf(a), b) && (isRun(a.recurrence) || breadth(a) === breadth(b) || isListed());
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

/**
 * What to show. A date is stored next to its weekly night when that runs out first, and until then
 * people would see it twice. Pure; tested.
 */
export function withoutKnownDates(events: readonly LocalEvent[]): LocalEvent[] {
  const nights = events.filter((e) => e.recurrence.kind === "weekly").map(nightOf);
  return events.filter((e) => breadth(e) > 0 || !nights.some((n) => isNight(n, e)));
}

/**
 * What to store and what to delete when a search found some events and others are stored at the same
 * places, so that each night has one row. A weekly night goes before its dates, then the surest source,
 * and what is new before what is stored. When a night was first seen stays known, and its time and its
 * days too if the search didn't find out. Pure; tested.
 */
export function mergeNights(found: readonly LocalEvent[], stored: readonly LocalEvent[]): { save: LocalEvent[]; drop: LocalEvent[] } {
  const rank = (e: LocalEvent) => breadth(e) + e.confidence;
  const save: LocalEvent[] = [];
  for (const e of [...found].sort((a, b) => rank(b) - rank(a))) {
    if ([...save.filter((s) => !areTwo(s, e)), ...stored.filter((old) => breadth(old) > breadth(e))].some((known) => covers(known, e))) continue;
    const same = [...stored, ...found.filter((other) => !areTwo(e, other))].filter((other) => covers(e, other));
    const firstSeenAt = Timestamp.fromMillis(Math.min(...same.map((other) => other.firstSeenAt.toMillis())));
    // An opening night's time isn't the exhibition's, nor is one weekly concert's the time of another.
    const alike = [e, ...same].filter((x) => isRun(x.recurrence) === isRun(e.recurrence));
    const timed = alike.find((x) => x.recurrence.startTime && (e.recurrence.kind === "once" || isAlike(x.title, e.title)));
    const { startTime } = (timed ?? e).recurrence;
    // Many pages don't say when it ends. Then what was known for that start stays.
    const ended = alike.find((x) => x.recurrence.endTime && x.recurrence.startTime === startTime && isAlike(x.title, e.title));
    const { endTime } = (ended ?? timed ?? e).recurrence;
    const [weekdays] = alike.flatMap(({ recurrence: r }) => (r.kind === "once" && r.weekdays ? [r.weekdays] : []));
    const notOn = [...new Set(alike.flatMap((x) => x.recurrence.notOn ?? []))].sort();
    // Except for weekly nights, the name is part of the id. When that changes it keeps the old one, by
    // which Walk mode remembers that it has mentioned it, unless that is another find's own.
    const olds = e.recurrence.kind === "once" ? alike.filter((x) => stored.includes(x) && !save.some((s) => s.id === x.id)) : [];
    const { id } = olds.find((old) => old.id === e.id) ?? olds.find((old) => !found.some((other) => other.id === old.id)) ?? e;
    const recurrence = { ...e.recurrence, startTime, endTime, ...(weekdays && { weekdays }), ...(notOn.length ? { notOn } : {}) };
    save.push({ ...e, id, recurrence, firstSeenAt });
  }
  const drop = stored.filter((old) => !save.some((e) => e.id === old.id) && save.some((e) => covers(e, old)));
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

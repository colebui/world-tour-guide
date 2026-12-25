// When does an event happen next? Events are stored the way a venue says them ("every Thursday,
// 9 PM") in the venue's own time zone, and turned into real times only when someone asks.

export type Recurrence = (
  | { kind: "weekly"; weekday: number } // 0 = Sunday
  // date = YYYY-MM-DD. Something that runs for days or weeks, such as an exhibition, also has a last
  // day, and the days of the week it's open when that isn't every day.
  | { kind: "once"; date: string; lastDate?: string; weekdays?: number[] }
) & {
  startTime: string | null;
  endTime: string | null;
  /** Dates when it's off though the rest says otherwise, such as December 25. */
  notOn?: string[];
  /** Dates for which a page lists a weekly night. A holiday is only among them when the venue's own page does. */
  listedOn?: string[];
};

export interface Occurrence {
  /** The venue's local date, YYYY-MM-DD. */
  date: string;
  /** null when the venue never said what time. */
  startsAt: Date | null;
  endsAt: Date | null;
}

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
/** An event with no end time counts as still on for this long. */
const ASSUMED_LENGTH = 2 * HOUR;

const formatters = new Map<string, Intl.DateTimeFormat>();
function formatter(timeZone: string): Intl.DateTimeFormat {
  let f = formatters.get(timeZone);
  if (!f) {
    f = new Intl.DateTimeFormat("en-US", {
      timeZone, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit",
      hour: "2-digit", minute: "2-digit", second: "2-digit",
    });
    formatters.set(timeZone, f);
  }
  return f;
}

export function isTimeZone(timeZone: unknown): timeZone is string {
  if (typeof timeZone !== "string" || !timeZone) return false;
  try {
    formatter(timeZone);
    return true;
  } catch {
    return false;
  }
}

const QUARTER = 15 * 60_000;
const offsets = new Map<string, number>();

/**
 * How far the zone is ahead of UTC at that moment, in ms. A list of events asks thousands of times and
 * the formatter is slow, so each answer is kept. Clocks only change on a quarter of an hour.
 */
function offsetMs(at: Date, timeZone: string): number {
  const quarter = Math.floor(at.getTime() / QUARTER) * QUARTER;
  const key = `${timeZone} ${quarter}`;
  const known = offsets.get(key);
  if (known !== undefined) return known;
  const p = Object.fromEntries(formatter(timeZone).formatToParts(quarter).map((x) => [x.type, Number(x.value)]));
  const offset = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second) - quarter;
  if (offsets.size >= 5_000) offsets.clear();
  offsets.set(key, offset);
  return offset;
}

/** A wall-clock time in a zone as a real moment. */
export function localToDate(date: string, time: string, timeZone: string): Date {
  const wall = Date.parse(`${date}T${time}:00Z`);
  const first = wall - offsetMs(new Date(wall), timeZone);
  // Ask again at the answer, in case the clocks change between the two.
  return new Date(wall - offsetMs(new Date(first), timeZone));
}

export function localDateOf(at: Date, timeZone: string): string {
  return new Date(at.getTime() + offsetMs(at, timeZone)).toISOString().slice(0, 10);
}

/** ISO 8601 with the zone's own offset, e.g. 2026-12-24T21:00:00-05:00. */
export function toZonedIso(at: Date, timeZone: string): string {
  const offset = offsetMs(at, timeZone);
  const sign = offset < 0 ? "-" : "+";
  const m = Math.abs(offset) / 60_000;
  const two = (n: number) => String(Math.floor(n)).padStart(2, "0");
  return `${new Date(at.getTime() + offset).toISOString().slice(0, 19)}${sign}${two(m / 60)}:${two(m % 60)}`;
}

export const addDays = (date: string, n: number) => new Date(Date.parse(`${date}T00:00:00Z`) + n * DAY).toISOString().slice(0, 10);
/** 0 = Sunday. */
export const weekdayOf = (date: string) => new Date(`${date}T00:00:00Z`).getUTCDay();

/** Most bars are closed then, or have something else on. */
const QUIET_DAYS = ["12-24", "12-25", "12-31", "01-01"];
export const isQuiet = (date: string) => QUIET_DAYS.includes(date.slice(5));

/** Does it run for days or weeks? */
export const isRun = (r: Recurrence) => r.kind === "once" && r.lastDate !== undefined;
/**
 * What tells an event from others of the same name: its weekday, 0 for Sunday, or its date. Something
 * that runs for weeks stays the same event when it's extended.
 */
export const dayOf = (r: Recurrence) => (r.kind === "weekly" ? String(r.weekday) : isRun(r) ? "run" : r.date);

/** Is that one of its days, whether it's off then or not? */
export function isItsDay(rec: Recurrence, date: string): boolean {
  if (rec.kind === "weekly") return weekdayOf(date) === rec.weekday;
  return date >= rec.date && date <= (rec.lastDate ?? rec.date) && (!rec.weekdays || rec.weekdays.includes(weekdayOf(date)));
}
/** Is it off that day? On a holiday every weekly night is, unless its venue lists it. */
export const isOff = (rec: Recurrence, date: string): boolean =>
  !!rec.notOn?.includes(date) || (rec.kind === "weekly" && isQuiet(date) && !rec.listedOn?.includes(date));
/** Is it on that day? */
export const isOn = (rec: Recurrence, date: string): boolean => isItsDay(rec, date) && !isOff(rec, date);

/** The same with these dates. When there are none, it doesn't have the field: Firestore takes no undefined. */
export function withDates(rec: Recurrence, notOn: readonly string[], listedOn: readonly string[]): Recurrence {
  const usual = { ...rec };
  delete usual.notOn;
  delete usual.listedOn;
  return { ...usual, ...(notOn.length ? { notOn: [...notOn] } : {}), ...(listedOn.length ? { listedOn: [...listedOn] } : {}) };
}

/**
 * The first time the event is on between `from` and `until`, or null. Something that started before
 * `from` and is still going counts, including last night's event that runs past midnight. An event
 * without a start time is only returned with `untimed`, and then only its date is known.
 */
export function nextOccurrence(
  rec: Recurrence, timeZone: string, from: Date, until: Date, opts: { untimed?: boolean } = {},
): Occurrence | null {
  const last = localDateOf(until, timeZone);
  let date = addDays(localDateOf(from, timeZone), -1); // yesterday's may still be running
  for (; date <= last; date = addDays(date, 1)) {
    if (!isOn(rec, date)) continue;
    if (!rec.startTime) {
      if (opts.untimed && date >= localDateOf(from, timeZone)) return { date, startsAt: null, endsAt: null };
      continue;
    }
    const startsAt = localToDate(date, rec.startTime, timeZone);
    const endsAt = rec.endTime
      ? localToDate(rec.endTime <= rec.startTime ? addDays(date, 1) : date, rec.endTime, timeZone)
      : null;
    const over = (endsAt ?? new Date(startsAt.getTime() + ASSUMED_LENGTH)) <= from;
    if (!over && startsAt < until) return { date, startsAt, endsAt };
  }
  return null;
}

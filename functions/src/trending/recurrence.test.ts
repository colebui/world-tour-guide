import { test } from "node:test";
import assert from "node:assert/strict";
import { isTimeZone, localToDate, nextOccurrence, toZonedIso, type Recurrence } from "./recurrence";

const NY = "America/New_York";
const karaoke: Recurrence = { kind: "weekly", weekday: 4, startTime: "21:00", endTime: "01:00" };
const plus = (d: Date, hours: number) => new Date(d.getTime() + hours * 3_600_000);

test("Thursday karaoke is found on Thursday evening", () => {
  const from = new Date("2026-12-24T23:30:00Z"); // Thursday 6:30 PM in New York
  const next = nextOccurrence(karaoke, NY, from, plus(from, 3))!;
  assert.equal(toZonedIso(next.startsAt!, NY), "2026-12-24T21:00:00-05:00");
  assert.equal(toZonedIso(next.endsAt!, NY), "2026-12-25T01:00:00-05:00");
  assert.equal(nextOccurrence(karaoke, NY, from, plus(from, 2)), null);
});

test("it is still on after midnight, and over after it ends", () => {
  const half = localToDate("2026-12-25", "00:30", NY); // Friday
  assert.equal(nextOccurrence(karaoke, NY, half, plus(half, 2))!.date, "2026-12-24");
  const later = localToDate("2026-12-25", "01:30", NY);
  assert.equal(nextOccurrence(karaoke, NY, later, plus(later, 2)), null);
  assert.equal(nextOccurrence(karaoke, NY, later, plus(later, 24 * 7))!.date, "2026-12-31");
});

test("with no end time an event counts as on for two hours", () => {
  const trivia: Recurrence = { kind: "weekly", weekday: 2, startTime: "19:00", endTime: null };
  const at = (t: string) => localToDate("2026-12-22", t, "Europe/London");
  assert.equal(nextOccurrence(trivia, "Europe/London", at("20:30"), at("21:30"))!.endsAt, null);
  assert.equal(nextOccurrence(trivia, "Europe/London", at("21:30"), at("23:00")), null);
});

test("an event with no time is only given when asked for", () => {
  const jazz: Recurrence = { kind: "weekly", weekday: 0, startTime: null, endTime: null };
  const from = localToDate("2026-12-24", "12:00", NY);
  assert.equal(nextOccurrence(jazz, NY, from, plus(from, 24 * 7)), null);
  assert.deepEqual(nextOccurrence(jazz, NY, from, plus(from, 24 * 7), { untimed: true }),
    { date: "2026-12-27", startsAt: null, endsAt: null });
});

test("one-off dates happen once", () => {
  const show: Recurrence = { kind: "once", date: "2026-12-31", startTime: "22:00", endTime: null };
  const from = localToDate("2026-12-24", "12:00", "Asia/Tokyo");
  assert.equal(toZonedIso(nextOccurrence(show, "Asia/Tokyo", from, plus(from, 24 * 14))!.startsAt!, "Asia/Tokyo"), "2026-12-31T22:00:00+09:00");
  const after = localToDate("2027-01-02", "12:00", "Asia/Tokyo");
  assert.equal(nextOccurrence(show, "Asia/Tokyo", after, plus(after, 24 * 14)), null);
});

test("what runs for weeks is next on the first day it's open, until its last day", () => {
  const show: Recurrence = { kind: "once", date: "2026-11-05", lastDate: "2027-01-03", weekdays: [0, 5, 6], startTime: "10:00", endTime: "18:00" };
  const next = (day: string, time: string, rec = show) => {
    const from = localToDate(day, time, NY);
    const o = nextOccurrence(rec, NY, from, plus(from, 24 * 7), { untimed: true });
    return o && [o.date, o.startsAt && toZonedIso(o.startsAt, NY).slice(11, 16)];
  };
  assert.deepEqual(next("2026-10-30", "12:00"), ["2026-11-06", "10:00"]); // a Friday, its first day open
  assert.deepEqual(next("2026-12-24", "12:00"), ["2026-12-25", "10:00"]); // closed on Thursdays
  assert.deepEqual(next("2026-12-25", "17:59"), ["2026-12-25", "10:00"]);
  assert.deepEqual(next("2026-12-25", "18:00"), ["2026-12-26", "10:00"]);
  assert.deepEqual(next("2027-01-03", "12:00"), ["2027-01-03", "10:00"]);
  assert.equal(next("2027-01-03", "18:00"), null);
  const always: Recurrence = { kind: "once", date: "2026-11-05", lastDate: "2027-01-03", startTime: null, endTime: null };
  assert.deepEqual(next("2026-12-24", "23:00", always), ["2026-12-24", null]);
  assert.equal(next("2027-01-04", "00:30", always), null);
});

test("on its days off it's on the next time after them", () => {
  const from = localToDate("2026-12-24", "12:00", NY); // a Thursday
  const next = (rec: Recurrence) => nextOccurrence(rec, NY, from, plus(from, 24 * 21), { untimed: true })?.date;
  assert.equal(next({ ...karaoke, notOn: ["2026-12-24"] }), "2026-12-31");
  assert.equal(next({ ...karaoke, notOn: ["2026-12-24", "2026-12-31"] }), "2027-01-07");
  const museum: Recurrence = { kind: "once", date: "2026-11-05", lastDate: "2027-01-03", startTime: null, endTime: null };
  assert.equal(next({ ...museum, notOn: ["2026-12-24", "2026-12-25"] }), "2026-12-26");
});

test("9 PM stays 9 PM when the clocks change", () => {
  // New York leaves daylight time on Sunday 2026-11-01.
  assert.equal(localToDate("2026-10-29", "21:00", NY).toISOString(), "2026-10-30T01:00:00.000Z");
  assert.equal(localToDate("2026-11-05", "21:00", NY).toISOString(), "2026-11-06T02:00:00.000Z");
  assert.equal(toZonedIso(localToDate("2026-11-01", "00:30", NY), NY), "2026-11-01T00:30:00-04:00");
  assert.deepEqual(["05:59", "06:00"].map((time) => toZonedIso(new Date(`2026-11-01T${time}:00Z`), NY).slice(11)), ["01:59:00-04:00", "01:00:00-05:00"]);
  // By half an hour, on the half hour.
  assert.deepEqual(["15:29", "15:30"].map((time) => toZonedIso(new Date(`2026-10-03T${time}:00Z`), "Australia/Lord_Howe").slice(11)), ["01:59:00+10:30", "02:30:00+11:00"]);
  assert.equal(toZonedIso(new Date("2026-12-24T12:00:00Z"), "Asia/Kolkata"), "2026-12-24T17:30:00+05:30");
});

test("time zone names are checked", () => {
  assert.equal(isTimeZone(NY), true);
  assert.equal(isTimeZone("Mars/Olympus"), false);
  assert.equal(isTimeZone(undefined), false);
});

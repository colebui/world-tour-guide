import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Timestamp } from "firebase-admin/firestore";
import { HttpError } from "../auth";
import { cellOf } from "./cells";
import { assemble, type HotFacts } from "./hotPlaces";
import { mergeNights, toLocalEvent } from "./localEvents";
import { buildNearby, clock, parseNearbyRequest, upcoming } from "./nearby";
import type { Recurrence } from "./recurrence";
import { stableId, type CellDoc, type HotPlace, type LocalEvent, type WikipediaRise } from "./store";

const NY = "America/New_York";
const now = new Date("2026-12-24T23:30:00Z"); // Thursday 6:30 PM in New York
const center = { lat: 40.758, lng: -73.9855 };
const later = Timestamp.fromDate(new Date("2027-01-10T00:00:00Z"));
const seen = Timestamp.fromDate(new Date("2026-12-23T00:00:00Z"));

const risen = (score: number, over: Partial<WikipediaRise> = {}): WikipediaRise =>
  ({ pageId: 1, title: "Old Pier", score, weekPct: 90, monthPct: 20, countedAt: seen, checked: { at: seen, pct: 90, why: null }, ...over });
const hot = (over: Partial<HotFacts>): HotPlace => assemble({
  id: "h1", placeId: "ChIJhot0000", name: "Old Pier", city: "New York", ...center, cell: cellOf(center), category: "sightseeing",
  locatedAt: null, wikipedia: risen(72), articles: [], blockedUntil: null, badDay: null, firstSeenAt: seen, ...over,
}, seen);
const event = (over: Partial<LocalEvent>): LocalEvent => ({
  id: "e1", placeId: "ChIJbar00000", placeName: "The Blue Door", city: "New York", ...center, cell: cellOf(center), timeZone: NY,
  title: "Karaoke Night", category: "karaoke", recurrence: { kind: "weekly", weekday: 4, startTime: "20:00", endTime: null },
  locatedAt: seen, source: "web", sourceName: "thebluedoor.example", sourceUrl: "https://thebluedoor.example/events", confidence: 0.9,
  firstSeenAt: seen, lastVerifiedAt: seen, expiresAt: later, hidden: false, ...over,
});
const cell = (h: HotPlace[], e: LocalEvent[]): CellDoc => ({ cell: cellOf(center), hot: h, events: e, builtAt: seen, expiresAt: later });
const ask = (over: object = {}) => parseNearbyRequest({ ...center, radius_m: 1500, hours_ahead: 2, ...over });

test("a request needs a real point, and its limits are capped", () => {
  assert.throws(() => parseNearbyRequest({ lat: "40", lng: -73 }), (e) => e instanceof HttpError && e.status === 400);
  assert.throws(() => parseNearbyRequest(undefined), HttpError);
  const r = parseNearbyRequest({ ...center, radius_m: 9e9, hours_ahead: -4, place_ids: ["a", 7, "", "b"] });
  assert.deepEqual([r.radiusM, r.hoursAhead, r.includeUntimed, [...r.placeIds!]], [25_000, 1, false, ["a", "b"]]);
});

test("Walk mode gets hot places and what starts in the next two hours", () => {
  const out = buildNearby(ask(), [cell(
    [hot({ id: "low", wikipedia: risen(45) }), hot({ id: "cold", wikipedia: risen(10) }), hot({}), hot({ id: "far", lat: 40.79 })],
    [event({}), event({ id: "late", recurrence: { kind: "weekly", weekday: 4, startTime: "22:00", endTime: null } })],
  )], now);
  assert.deepEqual(out.hot.map((h) => [h.id, h.level, h.reason]),
    [["h1", "hot", "Looked up 90% more than usual this week"], ["low", "warming_up", "Looked up 90% more than usual this week"]]);
  assert.equal(out.events.length, 1);
  assert.deepEqual([out.events[0].starts_at, out.events[0].time_zone], ["2026-12-24T20:00:00-05:00", NY]);
  assert.equal(out.events[0].reason, "Karaoke starts at 8 PM");
  assert.equal(out.events[0].weekly, true);
});

test("an event under way says so", () => {
  const during = new Date("2026-12-25T01:30:00Z"); // 8:30 PM
  const on = (endTime: string | null) =>
    buildNearby(ask(), [cell([], [event({ recurrence: { kind: "weekly", weekday: 4, startTime: "20:00", endTime } })])], during).events[0].reason;
  assert.equal(on(null), "Karaoke on now");
  assert.equal(on("23:30"), "Karaoke on until 11:30 PM");
});

test("times are said the way people say them", () => {
  const said = (time: string) => clock(new Date(`2026-12-24T${time}:00-05:00`), NY);
  assert.deepEqual(["00:00", "00:05", "09:30", "12:00", "20:00", "23:59"].map(said), ["12 AM", "12:05 AM", "9:30 AM", "12 PM", "8 PM", "11:59 PM"]);
});

test("hidden and expired rows never go out", () => {
  const old = Timestamp.fromDate(new Date("2026-12-24T00:00:00Z"));
  const out = buildNearby(ask(), [cell([], [event({ hidden: true }), event({ expiresAt: old })])], now);
  assert.deepEqual([out.hot, out.events], [[], []]);
});

test("a rise counted days ago is no longer shown, even from a cell nobody refreshed", () => {
  const on = (day: string) => buildNearby(ask(), [cell([hot({})], [])], new Date(`${day}T23:30:00Z`)).hot.length;
  assert.deepEqual([on("2026-12-24"), on("2026-12-25"), on("2026-12-27")], [1, 1, 0]);
});

test("the number of readers goes out only while it counts", () => {
  const reason = "New light show";
  const articles = [{ url: "https://citymag.example/pier", host: "citymag.example", date: "2026-12-20", reason }, { url: "https://eats.example/pier", host: "eats.example", date: "2026-12-12", reason }];
  const sent = (why: string | null) => {
    const place = hot({ wikipedia: risen(95, { weekPct: 400, checked: { at: seen, pct: 400, why } }), articles });
    const [row] = buildNearby(ask(), [cell([place], [])], now).hot;
    return [row.reason, row.week_pct, row.month_pct];
  };
  assert.deepEqual(sent(reason), ["New light show", 400, 20]);
  assert.deepEqual(sent(null), ["New light show", null, null], "a jump nobody could explain may be a tragedy");
});

test("without a time, an event comes at the end of its day at the venue", () => {
  const sydney = { timeZone: "Australia/Sydney", lat: -33.87, lng: 151.21 };
  const weekly = (weekday: number, startTime: string | null) => ({ kind: "weekly" as const, weekday, startTime, endTime: null });
  const rows = [
    event({ id: "friday, 7 AM", ...sydney, recurrence: weekly(5, "07:00") }), event({ id: "thursday", ...sydney, recurrence: weekly(4, null) }),
    event({ id: "thursday, 8 PM", ...sydney, recurrence: weekly(4, "20:00") }),
  ];
  const thursdayNoon = new Date("2026-12-24T01:00:00Z");
  assert.deepEqual(upcoming(rows, thursdayNoon, new Date("2026-12-27T00:00:00Z"), true, 9).map((e) => e.id),
    ["thursday, 8 PM", "thursday", "friday, 7 AM"]);
});

test("what runs for weeks comes after the things that are only today, times known or not", () => {
  const open = { kind: "once" as const, date: "2026-11-27", lastDate: "2027-01-03", startTime: "10:00", endTime: "22:00" };
  const weekly = (weekday: number, startTime: string | null) => ({ kind: "weekly" as const, weekday, startTime, endTime: null });
  const rows = [
    event({ id: "market", recurrence: open }), event({ id: "tomorrow", recurrence: weekly(5, "09:00") }),
    event({ id: "today", recurrence: weekly(4, null) }), event({ id: "tonight" }),
  ];
  const sent = upcoming(rows, now, new Date("2026-12-27T00:00:00Z"), true, 9);
  assert.deepEqual(sent.map((e) => [e.id, e.last_date]), [["tonight", null], ["today", null], ["market", "2027-01-03"], ["tomorrow", null]]);
  assert.equal(sent[2].starts_at, "2026-12-24T10:00:00-05:00");
});

test("a weekly night and one of its dates come once, also when both are stored", () => {
  const saturday = event({ id: "saturday", recurrence: { kind: "once", date: "2026-12-26", startTime: "20:00", endTime: null } });
  const thursday = event({ id: "thursday", category: "other", recurrence: { kind: "once", date: "2026-12-24", startTime: "19:00", endTime: null } });
  const ids = (...rows: LocalEvent[]) => upcoming(rows, now, new Date("2026-12-28T00:00:00Z"), true, 9).map((e) => e.id);
  assert.deepEqual(ids(thursday, saturday, event({})), ["e1", "saturday"]);
  assert.deepEqual(ids(thursday, event({ hidden: true })), ["thursday"]);
});

test("a night on several days says all of them", () => {
  const weekly = (weekday: number, startTime: string | null = "17:00") => ({ kind: "weekly" as const, weekday, startTime, endTime: null });
  const happyHour = (id: string, over: Partial<LocalEvent>) => event({ id, title: "Happy Hour", category: "happy_hour", ...over });
  const rows = [
    happyHour("friday", { recurrence: weekly(5) }), happyHour("monday", { title: "Happy hour", recurrence: weekly(1) }),
    happyHour("longer on saturday", { recurrence: weekly(6, "15:00") }), happyHour("hidden", { recurrence: weekly(2), hidden: true }),
    happyHour("next door", { placeId: "ChIJother000", recurrence: weekly(0) }),
    happyHour("new year's", { recurrence: { kind: "once", date: "2026-12-31", startTime: "17:00", endTime: null } }),
  ];
  const sent = upcoming(rows, now, new Date("2027-01-01T00:00:00Z"), true, 9);
  assert.deepEqual(Object.fromEntries(sent.map((e) => [e.id, e.weekdays])),
    { friday: [1, 5], monday: [1, 5], "longer on saturday": [6], "next door": [0], "new year's": [] });
});

test("music on most nights gives way to a night there with a name of its own", () => {
  const weekly = (weekday: number, startTime: string | null = null) => ({ kind: "weekly" as const, weekday, startTime, endTime: null });
  // With the rows as they are stored: the jam on Mondays has the one of the live jazz.
  const music = (title: string, recurrence: Recurrence, category: LocalEvent["category"] = "live_music", placeId = "ChIJbar00000") => toLocalEvent(
    { venue: placeId, address: "", title, category, recurrence, sourceUrl: "https://bar.example/", sourceName: "bar.example", confidence: 0.9 },
    { placeId, ...center, cell: cellOf(center), locatedAt: seen }, { city: null, timeZone: NY }, seen);
  const { save } = mergeNights([
    ...[0, 1, 2, 3, 4, 5, 6].map((weekday) => music("Live jazz", weekly(weekday))), music("Jam", weekly(1, "21:00")), music("Open mic", weekly(3, "19:00"), "open_mic"),
    music("Party", { kind: "once", date: "2026-12-26", startTime: "21:00", endTime: null }), music("Trivia", weekly(2, "19:00"), "trivia"),
    music("Next door", weekly(4, "22:00"), "dj", "ChIJother000"),
    music("Until January", { kind: "once", date: "2026-12-01", lastDate: "2027-01-03", weekdays: [5], startTime: null, endTime: null }),
  ], []);
  const sent = upcoming(save, now, new Date("2026-12-31T20:00:00Z"), true, 20);
  assert.deepEqual(sent.map((e) => [e.title, e.date.slice(8)]), [
    ["Next door", "24"], ["Live jazz", "24"], ["Live jazz", "25"], ["Until January", "25"], ["Party", "26"], ["Live jazz", "27"], ["Jam", "28"],
    ["Trivia", "29"], ["Live jazz", "29"], ["Open mic", "30"],
  ]);
  assert.deepEqual(sent[1].weekdays, [0, 2, 3, 4, 5, 6], "it is still on nearly every day");
});

test("a weekly night that pauses over the holidays says on its place's page when it's back", () => {
  const night = event({ recurrence: { kind: "weekly", weekday: 4, startTime: "18:00", endTime: null, notOn: ["2026-12-24", "2026-12-31", "2027-01-07"] } });
  const concert = event({ id: "concert", category: "live_music", title: "Concert", recurrence: { kind: "once", date: "2027-01-08", startTime: "20:00", endTime: null } });
  const dates = (over: object) => buildNearby(ask(over), [cell([], [night, concert])], now).events.map((e) => e.date);
  assert.deepEqual(dates({ hours_ahead: 336, place_ids: ["ChIJbar00000"] }), ["2027-01-14"], "and the concert comes when it's nearer");
  assert.deepEqual([dates({ hours_ahead: 336 }), dates({ hours_ahead: 24, place_ids: ["ChIJbar00000"] })], [[], []]);
});

test("a big city's list ends at 20 hot places and 500 events, the strongest and soonest first", () => {
  const places = Array.from({ length: 25 }, (_, i) => hot({ id: `h${i}`, wikipedia: risen(50 + i) }));
  const nights = Array.from({ length: 510 }, (_, i) => event({ id: `e${i}`, title: `Night ${i}` }));
  const out = buildNearby(ask({ hours_ahead: 168 }), [cell(places, nights)], now);
  assert.deepEqual([out.hot.length, out.hot[0].id, out.events.length], [20, "h24", 500]);
});

test("a place page asks by place ID and gets the whole week, times known or not", () => {
  const jazz = event({ id: "jazz", title: "Sunday jazz", category: "live_music", recurrence: { kind: "weekly", weekday: 0, startTime: null, endTime: null } });
  const other = event({ id: "other", placeId: "ChIJother000" });
  const cells = [cell([hot({}), hot({ id: "elsewhere", placeId: "ChIJhot1111" })], [jazz, event({}), other])];
  const r = ask({ place_ids: ["ChIJbar00000", "ChIJhot0000"], hours_ahead: 168, include_untimed: true });
  const out = buildNearby(r, cells, now);
  assert.deepEqual(out.hot.map((h) => h.id), ["h1"]);
  assert.deepEqual(out.events.map((e) => [e.id, e.date, e.starts_at === null, e.reason]), [
    ["e1", "2026-12-24", false, "Karaoke starts at 8 PM"],
    ["jazz", "2026-12-27", true, "Live music every Sunday"],
  ]);
  assert.deepEqual(buildNearby(ask({ hours_ahead: 168 }), cells, now).events.map((e) => e.id).sort(), ["e1", "other"]);
});

test("the app's own tests read exactly what this sends", () => {
  const reason = "New cellar bar, opened in December";
  const bar = hot({
    id: "h2", placeId: "ChIJbar00000", name: "The Blue Door", category: "drinks", wikipedia: null, locatedAt: seen,
    articles: [
      { url: "https://citymag.example/blue-door", host: "citymag.example", date: "2026-12-20", reason },
      { url: "https://eats.example/openings", host: "eats.example", date: "2026-12-12", reason },
    ],
  });
  const concert = event({ id: "e2", title: "Winter Concert", category: "live_music", recurrence: { kind: "once", date: "2026-12-26", startTime: "19:30", endTime: "22:00" } });
  const jazz = event({ id: "e3", title: "Sunday Jazz", category: "live_music", recurrence: { kind: "weekly", weekday: 0, startTime: null, endTime: null } });
  const market = event({
    id: "e4", title: "Christmas Market", category: "market",
    recurrence: {
      kind: "once", date: "2026-11-27", lastDate: "2027-01-03", weekdays: [0, 4, 5, 6], startTime: "10:00", endTime: "22:00", notOn: ["2026-12-06", "2027-01-01"],
    },
  });
  const sent = { ...buildNearby(ask({ hours_ahead: 168, include_untimed: true }), [cell([hot({}), bar], [jazz, concert, market, event({})])], now), looking: true };
  const file = join(__dirname, "../../../WorldGuide/WorldGuideTests/nearbyNow.json");
  assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), JSON.parse(JSON.stringify(sent)));
});

test("the same thing keeps its id however it's written", () => {
  assert.equal(stableId("The Blue Door", "Karaoke  Night"), stableId("the blue door ", "karaoke night"));
  assert.notEqual(stableId("a", "bc"), stableId("ab", "c"));
});

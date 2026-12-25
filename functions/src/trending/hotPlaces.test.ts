// How evidence turns into what the app shows: scores, levels, texts, and what is held back.

import { test } from "node:test";
import assert from "node:assert/strict";
import { Timestamp } from "firebase-admin/firestore";
import type { FoundPlace } from "./findHot";
import { assemble, inThePress, needsReason, newHotPlace, withFindings as addFindings, withPress, withRise, type HotFacts } from "./hotPlaces";
import { daysFrom, type Spot } from "./store";
import type { Article } from "./wikipediaViews";

const now = Timestamp.fromDate(new Date("2026-12-24T18:00:00Z"));
const later = (days: number) => daysFrom(now, days);
const article: Article = { pageId: 7, title: "Old Pier (Austin)", lat: 30.2, lng: -97.7, category: "sightseeing" };
const onWikipedia: Spot = { placeId: "ChIJpier00000", lat: 30.2, lng: -97.7, cell: "302_-977", locatedAt: null };
const onGoogle: Spot = { ...onWikipedia, placeId: "ChIJsals00000", locatedAt: now };

const pier = () => newHotPlace(onWikipedia, { name: "Old Pier", city: "Austin, Texas", category: "sightseeing" }, now);
const sals = () => newHotPlace(onGoogle, { name: "Sal's Counter", city: "Austin, Texas", category: "food" }, now);
const rise = (score: number, weekPct: number) => ({ score, weekPct, monthPct: 10 });
const PASTA = "New pasta bar, opened in December";
/** What a search found out, and who wrote so when. */
const found = (reason = PASTA, pages: Record<string, string> = { "citymag.example": "2026-12-20", "eats.example": "2026-12-10" }): FoundPlace => ({
  name: "Sal's Counter", address: "", category: "food", bad: false, reason,
  articles: Object.entries(pages).map(([host, date]) => ({ url: `https://${host}/${date}`, host, date, reason })),
});
const badNews: FoundPlace = { ...found("A fire", {}), bad: true };
const withFindings = (f: HotFacts, what: FoundPlace | null, at: Timestamp) => addFindings(f, what, at, at.toDate().toISOString().slice(0, 10));
const shown = (f: HotFacts, at = now) => { const h = assemble(f, at); return [h.level, h.reasons]; };

test("two publishers in the last weeks make a place hot, and the row says who wrote about it", () => {
  const h = assemble(withFindings(sals(), found(), now), now);
  assert.deepEqual([h.level, h.reasons, h.sourceName, h.sourceUrl], ["hot", [PASTA], "citymag.example", "https://citymag.example/2026-12-20"]);
  assert.deepEqual(h.signals, [{ source: "articles", label: "In the press", value: "2 publishers in 45 days" }]);
});

test("a copy of an article is no second publisher, and the original is the one shown", () => {
  const shows = (...hosts: string[]) => {
    const h = assemble(withFindings(sals(), found(PASTA, Object.fromEntries(hosts.map((host) => [host, "2026-12-20"]))), now), now);
    return [h.level, h.sourceName, h.signals[0].value];
  };
  assert.deepEqual(shows("aol.com", "citymag.example"), ["warming_up", "citymag.example", "1 publisher in 45 days"]);
  assert.deepEqual(shows("uk.news.yahoo.com", "citymag.example", "eats.example"), ["hot", "citymag.example", "2 publishers in 45 days"]);
  assert.deepEqual(shows("msn.com"), ["warming_up", "msn.com", "1 publisher in 45 days"]);
  assert.deepEqual(shows("citymag.example", "notmsn.com"), ["hot", "citymag.example", "2 publishers in 45 days"]);
  // Nor does it make old news new.
  const score = (pages: Record<string, string>) => assemble(withFindings(sals(), found(PASTA, pages), now), now).score;
  const before = { "citymag.example": "2026-12-02", "eats.example": "2026-12-01" };
  assert.deepEqual([score({ "msn.com": "2026-12-22", ...before }), score({ "msn.com": "2026-12-22" })], [score(before), 50]);
  // But an older article that says nothing about what's new doesn't make its news old.
  const copied = withFindings(sals(), found(PASTA, { "msn.com": "2026-12-22" }), now);
  assert.equal(assemble(withPress(copied, found("", { "citymag.example": "2026-11-20" }), today), now).score, 50);
  const old = withFindings(sals(), found(PASTA, { "msn.com": "2026-11-20" }), later(-30));
  assert.equal(assemble(withPress(old, found("", { "yahoo.com": "2026-12-22" }), today), now).level, "none", "and another copy doesn't make it new");
  // One publisher, whatever the city or the section. Two blogs on one site are two.
  assert.deepEqual(shows("austin.eater.com", "eater.com")[2], "1 publisher in 45 days");
  assert.deepEqual(shows("food.telegraph.co.uk", "telegraph.co.uk", "guardian.co.uk")[2], "2 publishers in 45 days");
  assert.deepEqual(shows("tacos.substack.com", "wine.substack.com")[2], "2 publishers in 45 days");
});

const today = "2026-12-24";

test("the other articles about a place make it hotter, and what is new there stays what it was", () => {
  const first = withFindings(sals(), found(PASTA, { "citymag.example": "2026-12-10" }), now);
  const more = found("Something else", { "citymag.example": "2026-12-10", "eats.example": "2026-12-20", "news.example": "2026-12-22", "cooks.example": "2026-12-01" });
  const f = withPress(first, more, today);
  assert.deepEqual([shown(first), shown(f)], [["warming_up", [PASTA]], ["on_fire", [PASTA]]]);
  assert.deepEqual(f.articles.map((a) => [a.host, a.reason]), [["citymag.example", PASTA], ["eats.example", ""], ["news.example", ""], ["cooks.example", ""]]);
  const h = assemble(f, now);
  assert.deepEqual([h.sourceName, h.signals[0].value], ["citymag.example", "4 publishers in 45 days"]);
  // They only count while one says what is new there. Papers go on naming a place that is no longer news.
  assert.deepEqual([31, 32].map((days) => shown(f, later(days))), [["warming_up", [PASTA]], ["none", []]], "after 45 days");
});

test("a list that was known and has been updated since keeps its place on the meter", () => {
  const url = "https://eats.example/heatmap";
  const listed = (date: string, end = ""): FoundPlace => ({ ...found(), articles: [{ url: url + end, host: "eats.example", date, reason: PASTA }] });
  const first = withFindings(sals(), listed("2026-12-03"), now);
  assert.deepEqual(withPress(first, { ...listed("2026-12-22"), reason: "" }, today).articles, listed("2026-12-22").articles);
  assert.deepEqual(withPress(first, listed("2026-11-20"), today).articles, listed("2026-12-03").articles);
  // Also when a search spells its address in another way.
  assert.deepEqual(withPress(first, listed("2026-12-22", "/?ref=home"), today).articles, listed("2026-12-22").articles);
  assert.deepEqual(withFindings(first, listed("2026-12-22", "?ref=home"), now).articles, listed("2026-12-22", "?ref=home").articles);
});

test("who else wrote about it is asked where something is new, the newest finds first", () => {
  const at = (name: string, days: number, date = "2026-12-20", hosts = ["citymag.example"]) =>
    withFindings({ ...sals(), name, firstSeenAt: later(days) }, found(PASTA, Object.fromEntries(hosts.map((host) => [host, date]))), now);
  const rows = [
    at("old", -20), at("new", 0), at("new and hot", 0, undefined, ["citymag.example", "eats.example"]), at("over", 0, "2026-10-01"),
    withFindings(at("bad", 0), badNews, now), pier(), at("only its own page", 0, undefined, ["yelp.com"]),
    // For a sight the readers are counted, and papers write about it all year.
    withFindings(withRise(pier(), article, rise(65, 48), now), found(), now),
  ];
  assert.deepEqual(inThePress(rows, now).map((h) => h.name), ["new and hot", "new", "old"]);
});

test("only what publishers wrote counts, also in what was stored before", () => {
  const shows = (f: HotFacts, ...hosts: string[]) => {
    const h = assemble(withFindings(f, found("New show", Object.fromEntries(hosts.map((host) => [host, "2026-12-20"]))), now), now);
    return [h.level, h.reasons[0], h.sourceName, h.signals.map((s) => s.value)];
  };
  assert.deepEqual(shows(sals(), "yelp.com", "opentable.com", "salscounter.com"), ["none", undefined, "", []]);
  assert.deepEqual(shows(sals(), "yelp.com", "citymag.example")[3], ["1 publisher in 45 days"]);
  // Why readers came may be on the place's own page. That it has one doesn't make it hotter.
  const counted = withRise(pier(), article, rise(65, 48), now);
  const readers = "Readers up 48% this week";
  assert.deepEqual(shows(counted, "oldpier.org", "ticketmaster.com"), ["hot", "New show", "oldpier.org", [readers]]);
  assert.deepEqual(shows(counted, "yahoo.com", "citymag.example"), ["hot", "New show", "citymag.example", [readers, "1 publisher in 45 days"]], "the original, not the copy");
});

test("bad news that the search by name finds counts from the day of its last article", () => {
  const first = withFindings(sals(), found("Reopened after the fire", { "citymag.example": "2026-12-20", "eats.example": "2026-12-22" }), now);
  const news = (...dates: string[]): FoundPlace => ({ ...found("", {}), bad: true, articles: dates.map((date) => ({ url: `https://news.example/${date}`, host: "news.example", date, reason: "" })) });
  const level = (f: HotFacts, days = 0) => assemble(f, later(days)).level;
  // The fire of five weeks ago, and it has reopened since.
  assert.deepEqual([level(withPress(first, news("2026-11-18"), today)), level(withPress(first, news("2026-12-21"), today))], ["hot", "none"]);
  // Without a date it's about today: the place has closed.
  const closed = withPress(first, news(), today);
  assert.deepEqual([closed.badDay, level(closed), level(closed, 22)], [today, "none", "none"]);
  // A block that is there already isn't cut short.
  const robbed = withFindings(first, badNews, now);
  assert.deepEqual(withPress(robbed, news("2026-12-10"), today).blockedUntil, robbed.blockedUntil);
});

test("a place cools down as its articles age, and its row goes with Google's coordinates", () => {
  const f = withFindings(sals(), found(), now);
  assert.deepEqual([0, 3, 4, 30].map((d) => assemble(f, later(d)).level), ["hot", "hot", "warming_up", "warming_up"]);
  assert.equal(assemble(f, later(60)).level, "none");
  assert.equal(assemble(f, now).expiresAt.toMillis(), later(28).toMillis());
});

test("more readers count only once someone checked why", () => {
  const counted = withRise(pier(), article, rise(65, 48), now);
  assert.deepEqual(shown(counted), ["none", []]);
  assert.deepEqual(shown(withFindings(counted, null, now)), ["hot", ["Looked up 48% more than usual this week"]]);
  assert.deepEqual(shown(withFindings(counted, found("Reopened after two years"), now)), ["hot", ["Reopened after two years"]]);
});

test("a jump that nobody can explain is not shown", () => {
  const jumped = withFindings(withRise(pier(), article, rise(95, 400), now), null, now);
  assert.deepEqual(shown(jumped), ["none", []]);
});

test("when a rise becomes news, what was found out before no longer counts", () => {
  const festival = withFindings(withRise(pier(), article, rise(65, 52), now), found("Summer festival all month"), now);
  const grown = (...pcts: number[]) => pcts.reduce((f, pct, i) => withRise(f, article, rise(95, pct), later(i + 1)), festival);
  const level = (f: HotFacts) => assemble(f, later(4)).level;
  assert.equal(level(grown(90, 140)), "on_fire");
  // Something else has happened. Until someone has looked, not even the festival shows.
  for (const jumped of [grown(400), grown(90, 140, 160)]) {
    assert.deepEqual([jumped.wikipedia?.checked, level(jumped)], [null, "none"]);
    assert.equal(level(withFindings(jumped, badNews, later(4))), "none");
    assert.equal(level(withFindings(jumped, null, later(4))), "warming_up", "the festival alone, without the readers");
  }
  // The same goes for a rise that was big already, but not news yet.
  const big = withFindings(withRise(pier(), article, rise(90, 120), now), found("Summer festival all month"), now);
  assert.deepEqual([140, 180].map((pct) => withRise(big, article, rise(95, pct), later(1)).wikipedia?.checked?.why), ["Summer festival all month", undefined]);
  // News that was explained may grow to twice its size before it is something new.
  const explained = withFindings(grown(400), found("The festival's last days"), later(1));
  assert.deepEqual([750, 850].map((pct) => withRise(explained, article, rise(100, pct), later(2)).wikipedia?.checked?.why), ["The festival's last days", undefined]);
});

test("the source is the page that says why, and Wikipedia only for the number of readers", () => {
  const counted = withFindings(withRise(pier(), article, rise(65, 48), now), null, now);
  const from = (f: HotFacts, at = now) => { const h = assemble(f, at); return [h.reasons[0], h.sourceName]; };
  assert.deepEqual(from(counted), ["Looked up 48% more than usual this week", "Wikipedia"]);
  assert.deepEqual(from(withFindings(counted, found(), now)), [PASTA, "citymag.example"]);
  // A later search that found something else goes first, even with an older article, for as long as that counts.
  const both = withFindings(withFindings(sals(), found(), now), found("Light show until January", { "news.example": "2026-12-02" }), now);
  assert.deepEqual([from(both), from(both, later(23)), from(both, later(24))],
    [["Light show until January", "news.example"], ["Light show until January", "news.example"], [PASTA, "citymag.example"]]);
  assert.equal(both.articles.length, 3);
});

test("a reason goes with its article, and more readers are still more readers", () => {
  const lights = found("New light show", { "news.example": "2026-11-18" });   // counts for nine more days
  const risen = withRise(pier(), article, rise(65, 90), now);
  const on = (days: number, f: HotFacts) => { const h = assemble(withRise(f, article, rise(65, 90), later(days)), later(days)); return [h.reasons, h.sourceName]; };
  const alone = withFindings(risen, lights, now);
  assert.deepEqual(on(9, alone), [["New light show"], "news.example"]);
  assert.deepEqual(on(10, alone), [["Looked up 90% more than usual this week"], "Wikipedia"]);
  // What an earlier search found may count for longer, but it isn't why readers came.
  const both = withFindings(withFindings(risen, found(), now), lights, now);
  assert.deepEqual(on(9, both)[0], ["New light show"]);
  assert.deepEqual(on(10, both), [["Looked up 90% more than usual this week", PASTA], "Wikipedia"]);
});

test("bad news takes a place off the meter for three weeks, and what was written before it for good", () => {
  const levels = (f: HotFacts) => [0, 20, 22].map((d) => assemble(f, later(d)).level);
  const burnedDown = withFindings(withFindings(sals(), found(), now), badNews, now);
  assert.deepEqual(levels(burnedDown), ["none", "none", "none"]);
  // An article from before may turn up again in a later search.
  assert.deepEqual(levels(withFindings(burnedDown, found(), later(2))), ["none", "none", "none"]);
  const reopened = found("Reopened after the fire", { "citymag.example": "2027-01-04", "eats.example": "2027-01-05" });
  assert.deepEqual(levels(withFindings(burnedDown, reopened, later(13))), ["none", "none", "warming_up"]);
});

test("a row with nothing but bad news outlasts every article from before it, without Google's coordinates", () => {
  const where = (f: HotFacts) => { const { expiresAt, locatedAt, lat, lng } = assemble(f, now); return [expiresAt.toDate().toISOString(), locatedAt, lat, lng]; };
  const forgotten = "2027-02-08T00:00:00.000Z"; // when an article from December 24 no longer counts
  assert.deepEqual(where(withFindings(withRise(pier(), article, rise(65, 48), now), badNews, now)), [forgotten, null, 30.2, -97.7]);
  assert.deepEqual(where(withFindings(sals(), badNews, now)), [forgotten, null, 30.25, -97.65], "the middle of its cell");
  // What was written since brings the place back, so that needs to know where it is.
  const reopened = withFindings(withFindings(sals(), badNews, now), found("Reopened", { "citymag.example": "2026-12-25" }), now);
  assert.deepEqual(where({ ...reopened, ...onGoogle }), [later(28).toDate().toISOString(), now, 30.2, -97.7]);
});

test("after bad news, more readers say nothing without an article from later", () => {
  const show = found("New light show", { "news.example": "2026-12-20" });
  const crowded = withRise(pier(), article, rise(65, 90), now);
  const burned = withFindings(withFindings(crowded, show, now), badNews, now);
  const level = (f: HotFacts, days: number) => assemble(withRise(f, article, rise(65, 90), later(days)), later(days)).level;
  assert.equal(level(withFindings(burned, show, later(10)), 22), "none", "the light show isn't why they came");
  assert.equal(level(withFindings(burned, null, later(22)), 22), "none");
  assert.equal(level(withFindings(burned, found("Reopened", { "citymag.example": "2027-01-10" }), later(20)), 22), "hot");
  assert.equal(level(withFindings(burned, null, later(46)), 46), "hot", "by then they come for something else");
});

test("the same old news, found once more, keeps a place off the meter but not what was written since", () => {
  const fire = (date: string): FoundPlace => ({ ...found("A fire", { "news.example": date }), bad: true });
  const reopened = found("Reopened after the fire", { "citymag.example": "2027-01-09", "eats.example": "2027-01-10" });
  const back = withFindings(withFindings(withFindings(sals(), found(), now), fire("2026-12-23"), now), reopened, later(18));
  const level = (f: HotFacts, days: number) => assemble(f, later(days)).level;
  assert.deepEqual([level(back, 18), level(back, 22)], ["none", "hot"]);
  const again = withFindings(assemble(back, later(18)), fire("2026-12-23"), later(18));
  assert.deepEqual([level(again, 22), level(again, 38), level(again, 40)], ["none", "none", "warming_up"]);
  // Papers go on writing about a fire for days. That is the same news too, and what they wrote before it is over.
  for (const dates of [["2026-12-23", "2026-12-28"], ["2026-12-28"]]) {
    const goesOn = { ...fire(""), articles: dates.flatMap((date) => fire(date).articles).reverse() };
    const f = withFindings(assemble(back, later(18)), goesOn, later(18));
    assert.deepEqual([f.badDay, level(f, 40)], ["2026-12-28", "warming_up"]);
  }
  // Another fire, or news without a date, is new. Then only what is written after the day it's found counts.
  for (const news of [fire("2027-01-08"), badNews]) assert.equal(level(withFindings(back, news, later(18)), 40), "none");
  // The day it's found is the one there. In Sydney it's tomorrow already, in the articles too.
  assert.equal(addFindings(sals(), badNews, now, "2026-12-25").badDay, "2026-12-25");
  // Its row stays for as long as the place is blocked.
  const lasts = (f: HotFacts, days: number) => assemble(f, later(days)).expiresAt.toMillis();
  const old = withFindings(withFindings(pier(), fire("2026-12-23"), now), fire("2026-12-23"), later(40));
  assert.equal(lasts(old, 40), later(61).toMillis());
});

test("a rise lasts three days without a new count, and the reason survives the next counts", () => {
  const counted = withRise(pier(), article, rise(65, 48), now);
  const alone = withFindings(counted, null, now);
  assert.equal(assemble(alone, now).expiresAt.toMillis(), later(3).toMillis());
  assert.equal(assemble(alone, later(4)).level, "none");
  const explained = withFindings(counted, found("Light show until January"), now);
  const hot = ["hot", ["Light show until January"]];
  assert.deepEqual(shown(withRise(explained, article, rise(62, 40), later(1)), later(1)), hot);
  // After two weeks it's looked up again, and people see the last reason until that is done.
  const counts = (...days: number[]) => days.reduce((f, d) => withRise(f, article, rise(62, 40), later(d)), explained);
  assert.deepEqual([needsReason(counts(12, 13), later(13)), needsReason(counts(12, 13, 15), later(15))], [false, true]);
  assert.equal(counts(12, 13, 15).wikipedia?.checked?.why, "Light show until January");
  assert.equal(needsReason(explained, later(15)), false, "nobody has counted since");
  // When it stopped in between, or nobody counted, it may be something else by now.
  const over = withRise(counts(12, 13), article, rise(10, 5), later(14));
  assert.deepEqual([withRise(over, article, rise(62, 40), later(15)), counts(12, 16)].map((f) => f.wikipedia?.checked), [null, null]);
});

test("readers and articles that agree beat either alone", () => {
  const both = withFindings(withRise(pier(), article, rise(65, 48), now), found(), now);
  const h = assemble(both, now);
  assert.equal(h.score, 75);
  assert.equal(h.reasons[0], PASTA);
  assert.equal(h.signals.length, 2);
});

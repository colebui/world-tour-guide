import CoreLocation
import Foundation
import Testing
import UIKit
@testable import WorldGuide

/// Gives its answers one after another, and then keeps repeating the last one.
@MainActor
final class FakeNow: NowSource {
    var answers: [NowReply] = [NowReply()]
    /// Which questions get lost on the way, counted from 1.
    var lost: Set<Int> = []
    var atPlace = NowReply()
    var found: [LocalEvent] = []
    var error: Error?
    var delay = Duration.zero
    private(set) var asked = 0

    func around(_ center: CLLocationCoordinate2D) async throws -> NowReply {
        asked += 1
        if lost.contains(asked) { throw URLError(.networkConnectionLost) }
        if let error { throw error }
        let answer = answers[min(asked, answers.count) - 1]
        if delay > .zero { try? await Task.sleep(for: delay) }
        return answer
    }

    func at(_ place: Place) async throws -> NowReply {
        if let error { throw error }
        return atPlace
    }

    func findEvents(at placeID: String) async throws -> [LocalEvent] {
        if let error { throw error }
        if delay > .zero { try? await Task.sleep(for: delay) }
        return found
    }
}

/// What the backend sends. functions/src/trending/nearby.test.ts keeps the file equal to its real answer.
private func sampleText() throws -> String {
    try String(contentsOf: #require(Bundle(for: FakeNow.self).url(forResource: "nearbyNow", withExtension: "json")), encoding: .utf8)
}

private func sample() throws -> NowReply { try JSONDecoder().decode(NowReply.self, from: Data(sampleText().utf8)) }

private func time(_ text: String) throws -> Date { try Date(text, strategy: .iso8601) }

struct NowReplyTests {
    @Test func readsWhatTheBackendSends() throws {
        let reply = try sample()
        #expect(reply.looking && !reply.outOfTokens && reply.hot.count == 2 && reply.events.count == 4)

        let pier = reply.hot[0], bar = reply.hot[1]
        #expect(pier.place.name == "Old Pier" && pier.place.isLocated && pier.place.category == .attraction)
        #expect(pier.level == .hot && pier.score == 72 && pier.weekPercent == 90 && pier.monthPercent == 20)
        #expect(pier.place.latitude == 40.758 && pier.place.longitude == -73.9855)
        #expect(pier.sourceURL?.host() == "en.wikipedia.org" && !pier.isFoundByAI)
        #expect(bar.place.category == .drinks && bar.weekPercent == nil && bar.isFoundByAI)

        let karaoke = reply.events[0], market = reply.events[1], concert = reply.events[2], jazz = reply.events[3]
        #expect(karaoke.kind == .karaoke && karaoke.isWeekly && karaoke.place == bar.place)
        #expect(karaoke.place.name == "The Blue Door" && karaoke.sourceURL?.host() == "thebluedoor.example")
        #expect(try karaoke.startsAt == time("2026-12-25T01:00:00Z"))
        #expect(karaoke.timeZone.identifier == "America/New_York")
        #expect(try !concert.isWeekly && concert.endsAt == time("2026-12-27T03:00:00Z"))
        #expect(jazz.startsAt == nil && jazz.checkedAt != nil)
        #expect(market.date == "2026-12-24" && market.lastDate == "2027-01-03" && !market.isWeekly && karaoke.lastDate == nil)
        #expect(reply.events.map(\.weekdays) == [[4], [0, 4, 5, 6], [], [0]])
        #expect(reply.events.map(\.daysOff) == [[], ["2027-01-01"], [], []])
    }

    @Test func aRowItCannotReadDoesNotHideTheOthers() throws {
        var text = try sampleText()
        text = text.replacing("\"level\": \"hot\",\n      \"score\": 72", with: "\"level\": \"volcanic\",\n      \"score\": 72")
        text = text.replacing("\"category\": \"karaoke\"", with: "\"category\": \"silent_disco\"")
        text = text.replacing("https://citymag.example/blue-door", with: "javascript:alert(1)")
        let reply = try JSONDecoder().decode(NowReply.self, from: Data(text.utf8))
        #expect(reply.hot.map(\.place.name) == ["The Blue Door"], "a level this version doesn't know")
        #expect(reply.hot[0].sourceURL == nil, "only links a browser would open")
        #expect(reply.events[0].kind == .other)
    }

    @Test func everySymbolExists() {
        for kind in EventKind.allCases { #expect(UIImage(systemName: kind.symbol) != nil, "\(kind)") }
    }
}

struct LocalEventTests {
    private let us = Locale(identifier: "en_US")
    /// Dates come with a narrow space before "PM", and with one that doesn't break in "January 3".
    private func plain(_ text: String?) -> String? { text?.replacing("\u{202F}", with: " ").replacing("\u{00A0}", with: " ") }

    private func event(_ title: String, _ date: String, from start: String? = nil, to end: String? = nil, in zone: String,
                       on weekdays: [Int] = [], until last: String? = nil) throws -> LocalEvent {
        try LocalEvent(id: title + date, title: title, kind: .liveMusic, place: makePlace("Bar"), isWeekly: last == nil, weekdays: weekdays,
                       date: date, lastDate: last, startsAt: start.map(time), endsAt: end.map(time), timeZone: #require(TimeZone(identifier: zone)),
                       sourceName: "Demo", sourceURL: nil, checkedAt: nil)
    }

    @Test func saysWhichDayTheWayPeopleDo() throws {
        let events = try sample().events, karaoke = events[0], concert = events[2], jazz = events[3]
        func label(_ event: LocalEvent, _ now: String) throws -> String { try event.dayLabel(now: time(now), locale: us) }
        #expect(try label(karaoke, "2026-12-24T12:00:00-05:00") == "Tonight")
        #expect(try label(karaoke, "2026-12-24T20:30:00-05:00") == "On now")
        #expect(try label(concert, "2026-12-25T23:30:00-05:00") == "Tomorrow")
        #expect(try label(concert, "2026-12-24T12:00:00-05:00") == "Saturday")
        #expect(try label(concert, "2026-12-18T12:00:00-05:00") == "Dec 26")
        #expect(try label(jazz, "2026-12-27T12:00:00-05:00") == "Today")
        #expect(try concert.dayTitle(now: time("2026-12-24T12:00:00-05:00"), locale: us) == "Saturday, Dec 26")
        #expect(karaoke.occurs(locale: us) == "Every Thursday" && concert.occurs(locale: us) == "Saturday, December 26")
    }

    @Test(arguments: [
        ([4], "Every Thursday"), ([0, 1, 2, 3, 4, 5, 6], "Every day"), ([1, 2, 3, 4, 5], "Monday to Friday"),
        ([0, 5, 6], "Friday to Sunday"), ([0, 1, 2, 5, 6], "Friday to Tuesday"), ([5, 6], "Every Friday and Saturday"),
        ([0, 3, 5], "Every Wednesday, Friday, and Sunday"), ([0, 1, 3, 4], "Every Monday, Wednesday, Thursday, and Sunday"),
    ])
    func saysAllItsDays(_ weekdays: [Int], _ text: String) throws {
        #expect(try event("Jazz", "2026-12-24", in: "America/New_York", on: weekdays).occurs(locale: us) == text)
    }

    @Test func whatRunsForWeeksSaysItsLastDay() throws {
        let market = try sample().events[1], noon = try time("2026-12-24T12:00:00-05:00")
        #expect(plain(market.occurs(locale: us)) == "Thursday to Sunday, until January 3")
        #expect(market.dayLabel(now: noon, locale: us) == "On now" && plain(market.timeLabel(now: noon, locale: us)) == "until 10 PM")
        // On its last day, and for an event of one day, there is only that day to name.
        #expect(try event("Market", "2027-01-03", in: "America/New_York", until: "2027-01-03").occurs(locale: us) == "Sunday, January 3")
        let zone = "Pacific/Auckland"
        #expect(try plain(event("Market", "2027-01-02", in: zone, until: "2027-01-03").occurs(locale: us)) == "Until January 3")
        #expect(try plain(event("Market", "2027-01-02", in: zone, on: Array(0...6), until: "2027-01-03").occurs(locale: us)) == "Until January 3")
        #expect(try plain(event("Market", "2027-01-02", in: zone, on: [6], until: "2027-01-10").occurs(locale: us)) == "Every Saturday, until January 10")
    }

    /// Two nights of a concert aren't "every Friday and Saturday", and an exhibition's last week isn't either.
    @Test(arguments: [
        ("2026-12-25", "2026-12-26", [5, 6], "Friday and Saturday, until December 26"),
        ("2026-12-31", "2027-01-01", [4], "Thursday, December 31"),   // a party that ends after midnight
        ("2026-12-31", "2027-01-06", [4], "Thursday, December 31"),
        ("2027-01-29", "2027-02-04", [0, 2, 5], "Tuesday, Friday, and Sunday, until February 4"),
        ("2027-01-29", "2027-02-05", [0, 2, 5], "Every Tuesday, Friday, and Sunday, until February 5"),
        ("2027-03-28", "2027-04-04", [0], "Every Sunday, until April 4"),   // the clocks change on the 28th in Lisbon
        ("2027-03-26", "2027-03-28", [0, 5], "Friday and Sunday, until March 28"),
        // What a gallery shows for four days, with the days the gallery is always open.
        ("2026-12-31", "2027-01-03", [1, 2, 3, 4, 5, 6], "Thursday to Saturday, until January 3"),
        ("2027-01-02", "2027-01-03", [1, 2, 3, 4, 5, 6], "Saturday, January 2"),
    ])
    func whatIsOverWithinAWeekIsNotOnEveryWeek(_ day: String, _ last: String, _ weekdays: [Int], _ text: String) throws {
        #expect(try plain(event("Concert", day, in: "Europe/Lisbon", on: weekdays, until: last).occurs(locale: us)) == text)
    }

    @Test func aMessageSaysWhenItIsNextOn() throws {
        let events = try sample().events, zone = "America/New_York"
        func message(_ event: LocalEvent, _ now: String = "2026-12-24T12:00:00-05:00") throws -> String? {
            try plain(event.summary(now: time(now), locale: us))
        }
        #expect(try message(events[0]) == "Every Thursday, 8 PM" && message(events[3]) == "Every Sunday")
        #expect(try message(events[2]) == "Saturday, December 26, 7:30 PM to 10 PM")
        #expect(try message(events[1]) == "Thursday to Sunday, until January 3, 10 AM to 10 PM")
        // It hasn't begun, or it's closed today.
        let ballet = try event("Ballet", "2026-12-30", from: "2026-12-30T10:00:00-05:00", to: "2026-12-30T19:00:00-05:00", in: zone, until: "2027-01-17")
        #expect(try message(ballet) == "Next on Wednesday, December 30. Until January 17, 10 AM to 7 PM")
        #expect(try message(ballet, "2026-12-30T08:00:00-05:00") == "Until January 17, 10 AM to 7 PM")
        // One night, and its date once.
        let party = try event("Party", "2026-12-31", from: "2026-12-31T21:00:00-05:00", to: "2027-01-01T03:00:00-05:00", in: zone, on: [4], until: "2027-01-01")
        #expect(try message(party) == "Thursday, December 31, 9 PM to 3 AM")
    }

    @Test func aNightThatTakesABreakSaysWhenItIsBack() throws {
        let karaoke = try event("Karaoke", "2027-01-07", from: "2027-01-07T21:00:00-06:00", in: "America/Chicago", on: [4])
        #expect(try karaoke.isPaused(now: time("2026-12-30T23:00:00-06:00")))
        #expect(try karaoke.isPaused(now: time("2026-12-31T18:00:00-06:00")), "tonight's is off")
        #expect(try !karaoke.isPaused(now: time("2026-12-31T23:30:00-06:00")), "tonight's is over, and this is the next one")
        let happyHour = try event("Happy Hour", "2026-12-28", from: "2026-12-28T17:00:00-06:00", in: "America/Chicago", on: [1, 2, 3, 4, 5])
        #expect(try happyHour.isPaused(now: time("2026-12-24T15:00:00-06:00")), "off on Thursday and Friday")
        #expect(try !happyHour.isPaused(now: time("2026-12-26T15:00:00-06:00")), "never on at weekends")
        for now in ["2026-12-22T12:00:00-06:00", "2026-12-31T18:00:00-06:00"] {
            #expect(try plain(karaoke.summary(now: time(now), locale: us)) == "Next on Thursday, January 7. Every Thursday, 9 PM")
        }
        let friday = try event("Happy Hour", "2027-01-15", from: "2027-01-15T17:00:00-06:00", in: "America/Chicago", on: [1, 2, 3, 4, 5])
        #expect(try plain(friday.summary(now: time("2027-01-13T15:00:00-06:00"), locale: us)) == "Monday to Friday, 5 PM", "opened under Friday, and it's on today too")
        // Off on Christmas Day, a Friday. The planner must not suggest it for tonight.
        let concert = try event("Concert", "2026-12-26", from: "2026-12-26T22:30:00-06:00", in: "America/Chicago", on: [5, 6])
        let tonight = try time("2026-12-25T21:00:00-06:00")
        #expect(plain(concert.summary(isSoonest: true, now: tonight, locale: us)) == "Next on Saturday, December 26. Every Friday and Saturday, 10:30 PM")
        #expect(try plain(concert.summary(isSoonest: true, now: time("2026-12-26T12:00:00-06:00"), locale: us)) == "Every Friday and Saturday, 10:30 PM")
        #expect(try !sample().events[2].isPaused(now: time("2026-12-01T12:00:00-05:00")), "a concert has a date and no breaks")
    }

    @Test func whatIsOnSeveralDaysComesOnce() throws {
        let events = try [
            event("Happy Hour", "2026-12-24", from: "2026-12-24T17:00:00-05:00", in: "America/New_York", on: [4, 5]),
            event("Jazz", "2026-12-24", from: "2026-12-24T20:00:00-05:00", in: "America/New_York", on: [4]),
            event("Happy hour", "2026-12-25", from: "2026-12-25T17:00:00-05:00", in: "America/New_York", on: [4, 5]),
            event("Happy Hour", "2026-12-26", from: "2026-12-26T15:00:00-05:00", in: "America/New_York", on: [6]),
        ]
        #expect(events.withoutRepeats() == [events[0], events[1], events[3]], "Saturday's is at another time")
        #expect(try events.upcoming(at: time("2026-12-24T19:30:00-05:00")).withoutRepeats().map(\.date) == ["2026-12-24", "2026-12-25", "2026-12-26"])
    }

    @Test func saysTheTimeAtTheVenue() throws {
        let events = try sample().events, karaoke = events[0], concert = events[2], jazz = events[3]
        let before = try time("2026-12-24T12:00:00-05:00"), during = try time("2026-12-26T20:00:00-05:00")
        #expect(plain(karaoke.timeLabel(now: before, locale: us)) == "8 PM")
        #expect(plain(karaoke.timeLabel(now: before, locale: Locale(identifier: "pt_PT"))) == "20:00")
        #expect(try plain(karaoke.timeLabel(now: time("2026-12-24T20:30:00-05:00"), locale: us)) == "since 8 PM", "no end is known")
        #expect(plain(concert.hours(locale: us)) == "7:30 PM to 10 PM")
        #expect(plain(concert.timeLabel(now: during, locale: us)) == "until 10 PM")
        #expect(jazz.timeLabel(now: before, locale: us) == nil && jazz.hours(locale: us) == nil)
        #expect(plain(karaoke.when(now: before, locale: us)) == "Tonight, 8 PM")
        #expect(plain(concert.when(now: before, locale: us)) == "Saturday, Dec 26, 7:30 PM to 10 PM")
        #expect(plain(concert.when(now: during, locale: us)) == "On now, 7:30 PM to 10 PM")
        #expect(jazz.when(now: before, locale: us) == "Sunday, Dec 27, time not given")
    }

    @Test func saysWhenItsTimesAreNotThePhones() throws {
        let events = try sample().events, karaoke = events[0], jazz = events[3]
        let newYork = karaoke.timeZone, lisbon = try #require(TimeZone(identifier: "Europe/Lisbon"))
        #expect(karaoke.isInAnotherTimeZone(phone: lisbon) && !karaoke.isInAnotherTimeZone(phone: newYork))
        #expect(!jazz.isInAnotherTimeZone(phone: lisbon), "no time is known")
    }

    @Test func whatIsOverIsLeftOut() throws {
        let events = try sample().events.filter { $0.lastDate == nil }   // Thursday 8 PM, Saturday until 10 PM, Sunday without a time
        func left(_ now: String) throws -> [String] { try events.upcoming(at: time(now)).map(\.title) }
        #expect(try left("2026-12-24T21:59:00-05:00").count == 3)
        #expect(try left("2026-12-24T22:00:00-05:00") == ["Winter Concert", "Sunday Jazz"], "two hours when no end is known")
        #expect(try left("2026-12-26T22:00:00-05:00") == ["Sunday Jazz"])
        #expect(try left("2026-12-27T23:59:00-05:00") == ["Sunday Jazz"])
        #expect(try left("2026-12-28T00:00:00-05:00").isEmpty)
    }

    @Test func whatHasClosedForTodayIsOnAgainTheNextDayItOpens() throws {
        let market = try sample().events[1]   // Thursday to Sunday, 10 AM to 10 PM, until January 3, but not on the 1st
        func next(_ event: LocalEvent, _ now: String) throws -> [String]? {
            try event.next(at: time(now)).map { event in
                [event.date] + [event.startsAt, event.endsAt].compactMap { $0?.formatted(Date.ISO8601FormatStyle(timeZoneSeparator: .colon, timeZone: event.timeZone)) }
            }
        }
        #expect(try market.next(at: time("2026-12-24T21:59:00-05:00")) == market)
        #expect(try next(market, "2026-12-24T22:00:00-05:00") == ["2026-12-25", "2026-12-25T10:00:00-05:00", "2026-12-25T22:00:00-05:00"])
        #expect(try next(market, "2026-12-27T22:00:00-05:00")?.first == "2026-12-31", "closed from Monday to Wednesday")
        #expect(try next(market, "2026-12-31T22:00:00-05:00")?.first == "2027-01-02", "closed on New Year's Day")
        #expect(try next(market, "2027-01-02T12:00:00-05:00")?.first == "2027-01-02", "the app was away for days")
        #expect(try next(market, "2027-01-02T22:00:00-05:00")?.first == "2027-01-03" && next(market, "2027-01-03T22:00:00-05:00") == nil)

        let zone = "Europe/Lisbon"   // where the clocks go forward on March 28
        let fair = try event("Fair", "2027-03-27", from: "2027-03-27T10:00:00Z", to: "2027-03-27T18:00:00Z", in: zone, until: "2027-03-29")
        #expect(try next(fair, "2027-03-27T18:00:00Z") == ["2027-03-28", "2027-03-28T10:00:00+01:00", "2027-03-28T18:00:00+01:00"])
        let nights = try event("Nights", "2027-01-10", from: "2027-01-10T22:00:00Z", to: "2027-01-11T02:00:00Z", in: zone, until: "2027-01-20")
        #expect(try next(nights, "2027-01-14T01:00:00Z")?.first == "2027-01-13" && next(nights, "2027-01-14T02:00:00Z")?.first == "2027-01-14")
        let untimed = try event("Show", "2027-01-10", in: zone, until: "2027-01-12")
        #expect(try next(untimed, "2027-01-10T23:59:00Z") == ["2027-01-10"] && next(untimed, "2027-01-11T00:00:00Z") == ["2027-01-11"])
        #expect(try next(untimed, "2027-01-13T00:00:00Z") == nil)
        // Whether there is another Thursday, only the backend knows.
        #expect(try next(sample().events[0], "2026-12-24T22:00:00-05:00") == nil && next(sample().events[2], "2026-12-27T12:00:00-05:00") == nil)
    }

    @Test func aPageLeftOpenOvernightSaysWhenItIsOnNow() throws {
        let events = try sample().events, friday = try time("2026-12-25T11:00:00-05:00")
        let market = events[1].current(at: friday), karaoke = events[0].current(at: friday)
        #expect(plain(market.when(now: friday, locale: us)) == "On now, 10 AM to 10 PM")
        #expect(try market.calendarTimes().start == time("2026-12-25T10:00:00-05:00"))
        #expect(plain(karaoke.when(now: friday, locale: us)) == "Thursday, Dec 24, 8 PM", "only the backend knows the next one")
    }

    /// The backend lists them the same way.
    @Test func whatIsOnAgainTomorrowComesAfterWhatHasATimeThen() throws {
        let events = try sample().events   // karaoke and the market on Thursday, a concert on Saturday, jazz on Sunday
        #expect(try events.upcoming(at: time("2026-12-24T12:00:00-05:00")) == events)
        let dance = try event("Dance", "2026-12-25", from: "2026-12-25T21:00:00-05:00", in: "America/New_York")
        let left = try [events[0], events[1], dance, events[2]].upcoming(at: time("2026-12-24T22:00:00-05:00"))
        #expect(left.map(\.title) == ["Dance", events[1].title, "Winter Concert"] && left.map(\.date) == ["2026-12-25", "2026-12-25", "2026-12-26"])
    }

    @Test func everyDayComesOnceInWhateverOrderTheEventsAre() throws {
        let events = try [
            event("Quiz", "2026-12-26", from: "2026-12-26T19:00:00+11:00", in: "Australia/Sydney"),
            event("Market", "2026-12-27", from: "2026-12-27T08:00:00+11:00", in: "Australia/Sydney"),
            event("Jazz", "2026-12-26", in: "Australia/Sydney"),
            event("Brunch", "2026-12-27", from: "2026-12-27T11:00:00+11:00", in: "Australia/Sydney"),
        ]
        let days = try events.days(at: time("2026-12-25T12:00:00+11:00"), locale: us)
        #expect(days.map(\.title) == ["Tomorrow", "Sunday, Dec 27"])
        #expect(days.map { $0.events.map(\.title) } == [["Quiz", "Jazz"], ["Market", "Brunch"]])
    }

    @Test func aNightThatRunsPastMidnightIsStillToday() throws {
        let events = try [
            event("Thursday's", "2026-12-24", from: "2026-12-24T22:00:00-05:00", to: "2026-12-25T02:00:00-05:00", in: "America/New_York"),
            event("Friday's", "2026-12-25", from: "2026-12-25T22:00:00-05:00", in: "America/New_York"),
        ]
        let now = try time("2026-12-25T00:30:00-05:00"), days = events.days(at: now, locale: us)
        #expect(days.map(\.title) == ["Today"] && days[0].events.count == 2)
        #expect(events[0].dayLabel(now: now, locale: us) == "On now" && events[1].dayLabel(now: now, locale: us) == "Tonight")
    }

    /// In Egypt the clocks went forward at midnight that Friday, so the day had 23 hours.
    @Test func aShortDayIsStillADay() throws {
        let concert = try event("Concert", "2026-04-25", in: "Africa/Cairo")
        #expect(try concert.dayLabel(now: time("2026-04-24T12:00:00+03:00"), locale: us) == "Tomorrow")
    }

    @Test func aCalendarEntryIsOnTheRightDayWhereverThePhoneIs() throws {
        let newYork = try #require(TimeZone(identifier: "America/New_York"))
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = newYork
        let allDay = try event("Sunday Jazz", "2026-12-27", in: "Asia/Tokyo").calendarTimes(phone: newYork)
        #expect(allDay.isAllDay && calendar.component(.day, from: allDay.start) == 27 && calendar.component(.day, from: allDay.end) == 27)
        let timed = try event("Quiz", "2026-12-27", from: "2026-12-27T20:00:00+09:00", in: "Asia/Tokyo").calendarTimes(phone: newYork)
        #expect(try !timed.isAllDay && timed.start == time("2026-12-27T11:00:00Z") && timed.end == time("2026-12-27T13:00:00Z"))
    }
}

/// Stands still until a test moves it.
@MainActor
private final class FakeClock {
    var now = Date(timeIntervalSince1970: 1_798_000_000)
    func wait(hours: Double) { now += hours * 3_600 }
}

@MainActor
struct HeatStoreTests {
    let source = FakeNow()
    private let clock = FakeClock()
    let lisbon = CLLocationCoordinate2D(latitude: 38.71, longitude: -9.14)
    let paris = CLLocationCoordinate2D(latitude: 48.86, longitude: 2.35)
    let tower = HotPlace(place: makePlace("Tower"), level: .onFire, score: 90, reason: "New light show", sourceName: "Demo", sourceURL: nil)
    let bar = HotPlace(place: makePlace("Bar"), level: .hot, score: 65, reason: "Just opened", sourceName: "Demo", sourceURL: nil)

    private func hotPlace(_ name: String, latitude: Double = 38.71, score: Double = 65) -> HotPlace {
        HotPlace(place: makePlace(name, latitude: latitude), level: .hot, score: score, reason: "Just opened", sourceName: "Demo", sourceURL: nil)
    }

    private func makeStore(asksAgain count: Int = 3) -> HeatStore {
        HeatStore(source: source, waits: Array(repeating: .milliseconds(5), count: count), now: { clock.now })
    }

    @Test func asksAgainWhileTheBackendIsLooking() async {
        source.answers = [NowReply(looking: true), NowReply(hot: [tower], looking: true), NowReply(hot: [tower, bar])]
        let heat = makeStore()
        heat.show(lisbon)
        #expect(await eventually { heat.hot.count == 2 && !heat.isLooking })
        #expect(source.asked == 3)
        #expect(heat.level(for: "tower") == .onFire && heat.level(for: "museum") == nil)
    }

    @Test func stopsAskingInTheEnd() async {
        source.answers = [NowReply(looking: true)]
        let heat = makeStore()
        heat.show(lisbon)
        #expect(await eventually { source.asked == 4 && !heat.isLooking })
        try? await Task.sleep(for: .milliseconds(50))
        #expect(source.asked == 4)
    }

    @Test func aLostAnswerDoesNotEndTheWait() async {
        source.answers = [NowReply(looking: true), NowReply(looking: true), NowReply(hot: [tower])]
        source.lost = [2]
        let heat = makeStore()
        heat.show(lisbon)
        #expect(await eventually { heat.hot == [tower] })
        #expect(source.asked == 3)
    }

    @Test func withoutAConnectionAtFirstItAsksAgain() async {
        source.answers = [NowReply(hot: [tower])]
        source.lost = [1, 2]
        let heat = makeStore()
        heat.show(lisbon)
        #expect(await eventually { heat.hot == [tower] })
        #expect(source.asked == 3)
    }

    /// The rows below would jump away while someone uses them.
    @Test func resultsThatComeLateWaitForATap() async {
        source.answers = [NowReply(looking: true), NowReply(hot: [tower], looking: true), NowReply(hot: [tower, bar])]
        let heat = makeStore()
        heat.show(lisbon)
        #expect(!heat.hasNews)
        #expect(await eventually { heat.hot.count == 2 })
        #expect(heat.hasNews && heat.onDiscover == NowReply(), "only the map has them yet")
        heat.showNews()
        #expect(!heat.hasCard && heat.onDiscover.hot == [tower, bar])
    }

    /// Without its card, too, the rows would move.
    @Test func whenNothingIsFoundTheCardStaysUntilSomeoneComesBack() async {
        source.answers = [NowReply(looking: true), NowReply(looking: true), NowReply()]
        let heat = HeatStore(source: source, waits: [.milliseconds(5), .milliseconds(60)])
        heat.show(lisbon)
        #expect(await eventually { source.asked == 2 })
        heat.refresh()
        #expect(heat.hasCard && heat.isLooking, "the backend isn't done yet")
        #expect(await eventually { !heat.isLooking })
        #expect(heat.hasCard && !heat.hasNews)
        heat.refresh()
        #expect(!heat.hasCard && source.asked == 3)
    }

    /// What's hot and what's on are two searches, and one can take a minute longer.
    @Test func aSecondListWaitsUntilSomeoneComesBack() async throws {
        let events = try sample().events
        source.answers = [NowReply(looking: true), NowReply(hot: [tower], looking: true), NowReply(hot: [tower], looking: true),
                          NowReply(hot: [tower, bar], events: events)]
        let heat = HeatStore(source: source, waits: [.milliseconds(5), .milliseconds(60), .milliseconds(5)])
        heat.show(lisbon)
        #expect(await eventually { heat.hasNews })
        heat.showNews()
        #expect(await eventually { !heat.isLooking })
        #expect(heat.onDiscover == NowReply(hot: [tower, bar]) && !heat.hasCard, "it would open above the rows they're using")
        #expect(heat.events == events, "its page and the map don't wait")
        heat.refresh()
        #expect(heat.onDiscover == NowReply(hot: [tower, bar], events: events) && source.asked == 4)
    }

    /// More rows would push everything below down, and a list that closes would pull it up.
    @Test func listsStayAsTheyAreWhileTheBackendLooks() async throws {
        let events = try sample().events
        source.answers = [NowReply(hot: [bar], events: [events[0]], looking: true), NowReply(hot: [tower, bar], events: events, looking: true),
                          NowReply(events: events)]
        let heat = makeStore()
        heat.show(lisbon)
        #expect(await eventually { !heat.isLooking && heat.events == events })
        #expect(heat.onDiscover == NowReply(hot: [bar, tower], events: [events[0]]), "a new hot place goes last, where it moves nothing")
        #expect(heat.hot.isEmpty && heat.hotOnPage == [bar, tower], "the page behind the row isn't empty")
        heat.refresh()
        #expect(heat.onDiscover == NowReply(events: events) && heat.hotOnPage.isEmpty && source.asked == 3)
    }

    @Test func whatIsOnStaysOnItsPageToo() async throws {
        let events = try sample().events
        source.answers = [NowReply(events: events, looking: true), NowReply(hot: [tower])]
        let heat = makeStore()
        heat.show(lisbon)
        #expect(await eventually { !heat.isLooking && heat.hot == [tower] })
        #expect(heat.events.isEmpty && heat.onDiscover.events == events && heat.eventsOnPage == events)
        heat.refresh()
        #expect(heat.eventsOnPage.isEmpty)
    }

    /// Its hours are the same every day, so nobody has to ask for the next one.
    @Test func aMarketThatHasClosedIsOnAgainWithoutAsking() async throws {
        let market = try sample().events[1]   // Thursday to Sunday, 10 AM to 10 PM
        source.answers = [NowReply(events: [market])]
        let heat = makeStore()
        clock.now = try time("2026-12-24T21:55:00-05:00")
        heat.show(lisbon)
        #expect(await eventually { heat.onDiscover.events == [market] })
        clock.wait(hours: 0.2)
        heat.refresh()
        try? await Task.sleep(for: .milliseconds(20))   // time to ask, if it were going to
        #expect(heat.onDiscover.events.upcoming(at: clock.now).map(\.date) == ["2026-12-25"] && source.asked == 1)
    }

    @Test func pullingToRefreshShowsTheSecondListToo() async throws {
        let events = try sample().events
        source.answers = [NowReply(events: events, looking: true), NowReply(hot: [tower], events: events, looking: true)]
        let heat = HeatStore(source: source, waits: [.milliseconds(5), .seconds(60)], now: { clock.now })
        heat.show(lisbon)
        #expect(await eventually { source.asked == 2 && heat.hot == [tower] })
        #expect(heat.onDiscover == NowReply(events: events) && !heat.hasCard)
        await heat.reload()
        #expect(heat.onDiscover == NowReply(hot: [tower], events: events) && heat.isLooking)
    }

    @Test func resultsThatAreReadyShowAtOnce() async {
        source.answers = [NowReply(hot: [tower], looking: true), NowReply(hot: [tower, bar])]
        let heat = makeStore()
        heat.show(lisbon)
        #expect(await eventually { heat.onDiscover.hot == [tower, bar] })
        #expect(!heat.hasCard)
    }

    @Test func comingBackShowsWhatWasFound() async {
        source.answers = [NowReply(looking: true), NowReply(hot: [tower])]
        let heat = makeStore()
        heat.show(lisbon)
        #expect(await eventually { heat.hasNews })
        heat.refresh()
        #expect(!heat.hasCard && heat.onDiscover.hot == [tower])
    }

    /// "This takes a few minutes", so people leave. What is there when they come back can't push rows
    /// away under a finger.
    @Test func backInTheAppTheNextAnswerShowsAtOnce() async throws {
        let all = try NowReply(hot: [tower, bar], events: sample().events)
        source.answers = [NowReply(looking: true), all]
        let heat = HeatStore(source: source, waits: [.seconds(60)])
        heat.show(lisbon)
        #expect(await eventually { heat.hasCard })
        heat.stopAsking()
        heat.refresh()
        #expect(heat.hasCard && heat.isLooking)
        #expect(await eventually { heat.onDiscover == all && !heat.hasCard })
    }

    /// With a bad connection it can take minutes, and by then they're using the rows below the card.
    @Test func backInTheAppAnAnswerThatIsLateWaitsBehindTheCard() async throws {
        source.answers = [NowReply(looking: true), try NowReply(hot: [tower], events: sample().events)]
        source.lost = [2, 3]
        let heat = HeatStore(source: source, waits: [.milliseconds(20), .milliseconds(20)], now: { clock.now })
        heat.show(lisbon)
        #expect(await eventually { heat.hasCard })
        heat.stopAsking()
        heat.refresh()
        clock.wait(hours: 0.01)
        #expect(await eventually { heat.hasNews })
        #expect(heat.hasCard && heat.onDiscover == NowReply() && source.asked == 4)
        heat.refresh()
        #expect(!heat.hasCard && heat.onDiscover.hot == [tower])
    }

    /// They may leave and come back once more before it arrives.
    @Test func whoeverHasJustComeBackSeesTheNextAnswerAtOnce() async throws {
        let all = try NowReply(hot: [tower], events: sample().events)
        source.answers = [NowReply(looking: true), all]
        source.lost = [2]
        let heat = HeatStore(source: source, waits: [.milliseconds(20)], now: { clock.now })
        heat.show(lisbon)
        #expect(await eventually { heat.hasCard })
        heat.stopAsking()
        heat.refresh()
        #expect(await eventually { source.asked == 2 })
        clock.wait(hours: 0.01)
        heat.refresh()
        #expect(await eventually { heat.onDiscover == all && !heat.hasCard })
        #expect(source.asked == 3)
    }

    /// The same goes for lists that are there. Where nothing is, there is nothing to tell them of it either.
    @Test func anAnswerThatIsLateOnlyShowsWhereNothingElseDoes() async throws {
        let events = try sample().events
        source.answers = [NowReply(), NowReply(events: events), NowReply(), NowReply(hot: [tower], events: events)]
        source.lost = [1, 3]
        let heat = HeatStore(source: source, waits: [.milliseconds(20)], now: { clock.now })
        clock.now = try time("2026-12-24T12:00:00-05:00")
        heat.show(lisbon)
        clock.wait(hours: 0.01)
        #expect(await eventually { heat.onDiscover == NowReply(events: events) && source.asked == 2 })
        clock.wait(hours: 1)
        heat.refresh()
        clock.wait(hours: 0.01)
        #expect(await eventually { heat.hot == [tower] })
        #expect(heat.onDiscover == NowReply(events: events) && source.asked == 4)
        heat.refresh()
        #expect(heat.onDiscover == NowReply(hot: [tower], events: events))
    }

    /// The next morning, last night's karaoke isn't there any more.
    @Test func anAnswerThatIsLateShowsWhereEverythingIsOver() async throws {
        let events = try sample().events
        source.answers = [NowReply(events: [events[0]]), NowReply(), NowReply(events: [events[2]])]
        source.lost = [2]
        let heat = HeatStore(source: source, waits: [.milliseconds(20)], now: { clock.now })
        clock.now = try time("2026-12-24T17:00:00-05:00")
        heat.show(lisbon)
        #expect(await eventually { heat.onDiscover.events == [events[0]] })
        clock.wait(hours: 16)
        heat.refresh()
        clock.wait(hours: 0.01)
        #expect(await eventually { heat.onDiscover.events == [events[2]] })
        #expect(source.asked == 3)
    }

    /// The heading says Brooklyn by then, so Manhattan's lists can't stay.
    @Test func anAnswerThatIsLateShowsWhereTheLastTownIsStillListed() async throws {
        let nextTown = CLLocationCoordinate2D(latitude: 38.76, longitude: -9.14), all = try NowReply(hot: [bar], events: sample().events)
        source.answers = [NowReply(hot: [tower]), NowReply(), all]
        source.lost = [2]
        let heat = HeatStore(source: source, waits: [.milliseconds(20)], now: { clock.now })
        clock.now = try time("2026-12-24T12:00:00-05:00")
        heat.show(lisbon)
        #expect(await eventually { heat.onDiscover.hot == [tower] })
        heat.show(nextTown)
        #expect(heat.onDiscover.hot == [tower], "until there is something better")
        clock.wait(hours: 0.01)
        #expect(await eventually { heat.onDiscover == all && source.asked == 3 })
    }

    /// They may be reading a row further down, and the lists above would push it away.
    @Test func afterAShortRideTheListsStayUntilSomeoneComesBack() async throws {
        let nextStop = CLLocationCoordinate2D(latitude: 38.74, longitude: -9.14), events = try sample().events
        source.answers = [NowReply(hot: [tower], events: events), NowReply(hot: [bar], events: [events[0]])]
        let heat = makeStore()
        clock.now = try time("2026-12-24T12:00:00-05:00")
        heat.show(lisbon)
        #expect(await eventually { heat.onDiscover.events == events })
        clock.wait(hours: 0.01)
        heat.show(nextStop, isClose: true)
        #expect(await eventually { heat.events == [events[0]] })
        #expect(heat.onDiscover == NowReply(hot: [tower, bar], events: events), "a new hot place goes last, where it moves nothing")
        heat.show(lisbon, isClose: true)
        heat.show(nextStop, isClose: true)
        #expect(heat.onDiscover.events == events, "nor when both are known")
        heat.refresh()
        #expect(heat.onDiscover == NowReply(hot: [bar], events: [events[0]]) && source.asked == 2)
    }

    /// The phone often tells an old spot first, and the right one a second or two later. Nobody is reading yet.
    @Test func whoeverHasJustOpenedTheAppSeesTheListOfWhereTheyAre() async {
        source.answers = [NowReply(hot: [tower]), NowReply(hot: [bar])]
        let heat = makeStore()
        heat.show(lisbon)
        #expect(await eventually { heat.onDiscover.hot == [tower] })
        clock.wait(hours: 0.0005)
        heat.show(CLLocationCoordinate2D(latitude: 38.75, longitude: -9.14), isClose: true)
        #expect(await eventually { heat.hot == [bar] })
        #expect(heat.onDiscover.hot == [bar])
    }

    /// Three stops on, the list is about places they can't walk to any more.
    @Test func afterALongRideTheNewListShows() async throws {
        source.answers = [NowReply(hot: [tower]), NowReply(), NowReply(hot: [bar])]
        let heat = makeStore()
        heat.show(lisbon)
        #expect(await eventually { heat.onDiscover.hot == [tower] })
        clock.wait(hours: 0.01)
        heat.show(CLLocationCoordinate2D(latitude: 38.75, longitude: -9.14), isClose: true)
        #expect(await eventually { heat.hot.isEmpty })
        #expect(heat.onDiscover.hot == [tower])
        heat.show(CLLocationCoordinate2D(latitude: 38.79, longitude: -9.14), isClose: true)
        clock.wait(hours: 0.01)
        #expect(await eventually { heat.onDiscover.hot == [bar] })
    }

    /// Without the card's last word they wouldn't know what became of it.
    @Test func backInTheAppTheCardSaysThatNothingWasFound() async {
        source.answers = [NowReply(looking: true), NowReply()]
        let heat = HeatStore(source: source, waits: [.seconds(60)])
        heat.show(lisbon)
        #expect(await eventually { heat.hasCard })
        heat.stopAsking()
        heat.refresh()
        #expect(await eventually { !heat.isLooking })
        #expect(heat.hasCard && !heat.hasNews && source.asked == 2)
    }

    @Test func backInACityTheNextAnswerShowsAtOnceToo() async throws {
        let all = try NowReply(hot: [bar], events: sample().events)
        source.answers = [NowReply(hot: [tower], looking: true), NowReply(), all]
        let heat = HeatStore(source: source, waits: [.seconds(60)])
        heat.show(lisbon)
        #expect(await eventually { heat.onDiscover.hot == [tower] })
        heat.show(paris)
        #expect(await eventually { source.asked == 2 })
        heat.show(lisbon)
        #expect(heat.onDiscover.hot == [tower] && heat.isLooking)
        #expect(await eventually { heat.onDiscover == all }, "the tower has cooled down")
    }

    @Test func pullingToRefreshShowsWhatWasFoundToo() async {
        source.answers = [NowReply(looking: true), NowReply(hot: [tower])]
        let heat = HeatStore(source: source, waits: [.seconds(60)])
        heat.show(lisbon)
        #expect(await eventually { heat.isLooking })
        await heat.reload()
        #expect(!heat.hasCard && heat.onDiscover.hot == [tower] && source.asked == 2)
    }

    @Test func goingBackToACityShowsItAtOnce() async {
        source.answers = [NowReply(hot: [tower]), NowReply(hot: [bar])]
        let heat = makeStore()
        heat.show(lisbon)
        #expect(await eventually { heat.hot == [tower] })
        clock.wait(hours: 0.1)
        heat.show(paris)
        #expect(heat.hot.isEmpty && heat.onDiscover.hot.isEmpty, "Lisbon's places don't belong in Paris")
        #expect(await eventually { heat.hot == [bar] })
        heat.show(lisbon)
        #expect(heat.hot == [tower])
        #expect(heat.level(for: "bar") == .hot, "pins keep their flames")
        try? await Task.sleep(for: .milliseconds(20))   // time to ask, if it were going to
        #expect(source.asked == 2)
    }

    /// In the morning the hotel's area was still being looked up. In the evening that is no news.
    @Test func anAnswerWithNothingInItDoesNotReplaceTheListLater() async {
        source.answers = [NowReply(looking: true), NowReply(hot: [tower]), NowReply(hot: [bar])]
        let heat = HeatStore(source: source, waits: [], now: { clock.now })
        heat.show(lisbon)
        #expect(await eventually { source.asked == 1 && !heat.isLooking })
        heat.show(CLLocationCoordinate2D(latitude: 38.74, longitude: -9.14))
        #expect(await eventually { heat.hot == [tower] })
        clock.wait(hours: 6)
        heat.show(lisbon)
        #expect(heat.hot == [tower] && !heat.isLooking)
        #expect(await eventually { heat.onDiscover.hot == [bar] })
        #expect(!heat.hasCard)
    }

    @Test func anAnswerForACitySomeoneLeftDoesNotShow() async {
        source.answers = [NowReply(hot: [tower]), NowReply(hot: [bar], looking: true)]
        let heat = makeStore(asksAgain: 400)
        heat.show(lisbon)
        #expect(await eventually { heat.hot == [tower] })
        heat.show(paris)
        #expect(await eventually { heat.hot == [bar] && heat.isLooking })
        heat.show(lisbon)   // while Paris is still being looked up
        let asked = source.asked
        try? await Task.sleep(for: .milliseconds(50))
        #expect(heat.hot == [tower] && !heat.isLooking && source.asked == asked)
    }

    @Test func aSlowAnswerForACitySomeoneLeftDoesNotShowEither() async {
        source.answers = [NowReply(hot: [tower]), NowReply(hot: [bar])]
        source.delay = .milliseconds(30)
        let heat = makeStore()
        heat.show(lisbon)
        #expect(await eventually { source.asked == 1 })
        heat.show(paris)
        #expect(await eventually { heat.hot == [bar] })
        try? await Task.sleep(for: .milliseconds(60))
        #expect(heat.hot == [bar] && heat.level(for: "tower") == nil)
    }

    @Test func pullingToRefreshInACitySomeoneLeavesDoesNotBringItBack() async {
        source.answers = [NowReply(hot: [tower]), NowReply(hot: [tower]), NowReply(hot: [bar])]
        let heat = makeStore()
        heat.show(lisbon)
        #expect(await eventually { heat.hot == [tower] })
        source.delay = .milliseconds(30)
        let pull = Task { await heat.reload() }
        #expect(await eventually { source.asked == 2 })
        heat.show(paris)
        await pull.value
        #expect(await eventually { heat.hot == [bar] })
        try? await Task.sleep(for: .milliseconds(60))
        #expect(heat.hot == [bar])
    }

    /// Discover follows someone on a bus, and every few streets it asks again.
    @Test func aFewStreetsOnTheListStaysUntilTheNextOneIsThere() async {
        source.answers = [NowReply(hot: [tower]), NowReply(hot: [bar])]
        let heat = makeStore()
        heat.show(lisbon)
        #expect(await eventually { heat.hot == [tower] })
        source.delay = .milliseconds(30)
        heat.show(CLLocationCoordinate2D(latitude: 38.74, longitude: -9.14))
        #expect(heat.hot == [tower], "3 km away")
        #expect(await eventually { heat.hot == [bar] })
        heat.show(CLLocationCoordinate2D(latitude: 38.95, longitude: -9.14))
        #expect(heat.hot.isEmpty, "23 km away")
    }

    @Test func anOldAnswerIsAskedForAgain() async {
        source.answers = [NowReply(hot: [tower]), NowReply(hot: [bar])]
        let heat = makeStore()
        heat.show(lisbon)
        #expect(await eventually { heat.hot == [tower] })
        clock.wait(hours: 0.2)
        heat.refresh()
        try? await Task.sleep(for: .milliseconds(20))   // time to ask, if it were going to
        #expect(source.asked == 1)
        clock.wait(hours: 0.1)
        heat.refresh()
        #expect(await eventually { heat.hot == [bar] })
    }

    @Test func pullingToRefreshAsksAgainAndWaitsForTheAnswer() async {
        source.answers = [NowReply(hot: [tower]), NowReply(hot: [tower, bar])]
        let heat = makeStore()
        heat.show(lisbon)
        #expect(await eventually { heat.hot == [tower] })
        heat.refresh()   // too soon to ask again
        await heat.reload()
        #expect(heat.hot == [tower, bar] && source.asked == 2)
    }

    @Test func withoutAnAnswerNothingShowsAndItTriesAgainLater() async {
        source.error = BackendFailure.notThere
        let heat = makeStore()
        #expect(!heat.isAvailable, "nothing is offered before the backend says it's there")
        heat.show(lisbon)
        #expect(await eventually { source.asked == 1 })
        try? await Task.sleep(for: .milliseconds(20))
        #expect(heat.hot.isEmpty && !heat.isLooking && !heat.isAvailable, "an older backend, without these routes")
        #expect(source.asked == 1)
        source.error = nil
        source.answers = [NowReply(hot: [tower])]
        heat.refresh()
        #expect(await eventually { heat.hot == [tower] && heat.isAvailable })
    }

    @Test func aPlacesPageKnowsItsOwnHeatAndEvents() async throws {
        let karaoke = try sample().events[0]
        source.atPlace = NowReply(hot: [bar], events: [karaoke])
        let heat = makeStore()
        heat.check(bar.place)
        #expect(await eventually { heat.hot(at: "bar") == bar })
        #expect(heat.events(at: "bar") == [karaoke] && heat.level(for: "bar") == .hot)
    }

    /// Only the backend knows when it's on again.
    @Test func onceTonightsKaraokeIsOverAPageAsksForTheNextOne() async throws {
        let karaoke = try sample().events[0]   // without an end, so for two hours from 8 PM
        source.atPlace = NowReply(events: [karaoke])
        let heat = makeStore()
        clock.now = try time("2026-12-24T21:50:00-05:00")
        heat.check(bar.place)
        #expect(await eventually { heat.events(at: "bar") == [karaoke] })
        source.atPlace = NowReply(hot: [bar])
        clock.wait(hours: 0.1)
        heat.check(bar.place)
        try? await Task.sleep(for: .milliseconds(20))
        #expect(heat.events(at: "bar") == [karaoke], "still on, and asked six minutes ago")
        clock.wait(hours: 0.1)
        heat.check(bar.place)
        #expect(await eventually { heat.events(at: "bar").isEmpty && heat.hot(at: "bar") == bar })
    }

    @Test func whenAMarketHasClosedForTodayItsPageDoesNotAskAgain() async throws {
        let market = try sample().events[1]   // until 10 PM, and tomorrow again
        source.atPlace = NowReply(events: [market])
        let heat = makeStore()
        clock.now = try time("2026-12-24T21:55:00-05:00")
        heat.check(bar.place)
        #expect(await eventually { heat.events(at: "bar") == [market] })
        source.atPlace = NowReply()
        clock.wait(hours: 0.2)
        heat.check(bar.place)
        try? await Task.sleep(for: .milliseconds(20))
        #expect(heat.events(at: "bar") == [market])
    }

    @Test func theLatestNewsAboutAPlaceWins() async throws {
        let karaoke = try sample().events[0]   // at a place with another ID
        source.answers = [NowReply(hot: [tower, bar])]
        let heat = makeStore()
        heat.show(lisbon)
        #expect(await eventually { heat.level(for: "bar") == .hot })

        clock.wait(hours: 0.1)
        heat.check(bar.place)   // it cooled down
        #expect(await eventually { heat.level(for: "bar") == nil })
        #expect(heat.hot(at: "bar") == nil && heat.hot(at: "tower") == tower)

        clock.wait(hours: 0.1)
        source.answers = [NowReply(hot: [bar], events: [karaoke])]
        await heat.reload()
        #expect(heat.hot(at: "bar") == bar && heat.level(for: "tower") == nil)
        #expect(heat.events(at: karaoke.place.id) == [karaoke])
    }

    /// Its page said it was hot. Then the area's answer doesn't name it any more.
    @Test func aNewerAnswerAboutTheAreaPutsFlamesOut() async {
        let edge = hotPlace("Edge", latitude: 38.778), far = hotPlace("Far", latitude: 38.79)
        let heat = makeStore()
        for item in [bar, edge, far] {
            source.atPlace = NowReply(hot: [item])
            heat.check(item.place)
            #expect(await eventually { heat.level(for: item.id) == .hot })
        }
        clock.wait(hours: 0.1)
        source.answers = [NowReply(hot: [tower])]
        heat.show(lisbon)
        #expect(await eventually { heat.level(for: "tower") == .onFire })
        #expect(heat.level(for: "bar") == nil && heat.hot(at: "bar") == nil && heat.level(for: "edge") == nil)
        #expect(heat.level(for: "far") == .hot, "9 km away, so the answer isn't about it")
    }

    @Test func aFullListOnlyLeavesOutWhatIsCooler() async {
        let heat = makeStore()
        for item in [bar, tower] {
            source.atPlace = NowReply(hot: [item])
            heat.check(item.place)
            #expect(await eventually { heat.level(for: item.id) == item.level })
        }
        clock.wait(hours: 0.1)
        source.answers = [NowReply(hot: (1...20).map { hotPlace("Sight \($0)", score: 90 - Double($0)) })]
        heat.show(lisbon)
        #expect(await eventually { heat.hot.count == 20 })
        #expect(heat.level(for: "bar") == .hot, "its 65 may still be true, with 70 as the last on the list")
        #expect(heat.level(for: "tower") == nil, "its 90 can't be")
    }

    @Test func whatTheAreaFoundMeanwhileShowsOnAPageThatHadNothing() async throws {
        let karaoke = try sample().events[0]
        source.atPlace = NowReply(looking: true)
        let heat = makeStore()
        heat.check(karaoke.place)
        #expect(await eventually { heat.isAvailable })
        source.answers = [NowReply(events: [karaoke])]
        heat.show(lisbon)
        #expect(await eventually { heat.events(at: karaoke.place.id) == [karaoke] })
    }

    @Test func aFlameGoesOutWhenNobodyConfirmsIt() async {
        source.answers = [NowReply(hot: [tower]), NowReply(hot: [bar])]
        let heat = makeStore()
        heat.show(lisbon)
        #expect(await eventually { heat.level(for: "tower") == .onFire })
        clock.wait(hours: 25)
        heat.show(paris)
        #expect(await eventually { heat.level(for: "bar") == .hot })
        #expect(heat.level(for: "tower") == nil)
    }

    @Test func aLimitIsForgottenWhenAPageIsOpenedAgainOrSomeoneSignsOut() async {
        let heat = makeStore()
        for (limit, outcome) in [(ServerLimit.daily, HeatStore.Search.limitReached), (.monthly, .outOfTokens)] {
            source.error = BackendFailure.limited(limit)
            for forget in [{ heat.check(bar.place) }, { heat.forgetPerson() }] {
                heat.findEvents(at: bar.place)
                #expect(await eventually { heat.searches["bar"] == outcome })
                forget()
                #expect(heat.searches["bar"] == nil)
            }
        }
    }

    @Test func withoutTokensDiscoverSaysWhyThereIsNothing() async throws {
        let reply = try JSONDecoder().decode(NowReply.self, from: Data(#"{"hot": [], "events": [], "looking": false, "out_of_tokens": true}"#.utf8))
        source.answers = [reply]
        let heat = makeStore()
        heat.show(lisbon)
        #expect(await eventually { heat.onDiscover.outOfTokens })
        #expect(!heat.hasCard && source.asked == 1, "nobody is looking, so there's nothing to wait for")
        source.answers = [NowReply(hot: [tower])]
        heat.show(paris)
        #expect(!heat.onDiscover.outOfTokens, "that was about the other city")
        #expect(await eventually { heat.onDiscover == NowReply(hot: [tower]) })
    }

    @Test func theNextPersonDoesNotSeeHowALookUpWent() async {
        let heat = makeStore()
        source.delay = .milliseconds(20)
        heat.findEvents(at: bar.place)
        #expect(heat.searches["bar"] == .running)
        heat.forgetPerson()
        try? await Task.sleep(for: .milliseconds(80))
        #expect(heat.searches.isEmpty)
    }

    @Test func lookingAVenueUpSaysHowItWent() async throws {
        let heat = makeStore()
        func outcome() async -> HeatStore.Search? {
            heat.findEvents(at: bar.place)
            #expect(heat.searches["bar"] == .running)
            _ = await eventually { heat.searches["bar"] != .running }
            return heat.searches["bar"]
        }
        #expect(await outcome() == .nothingFound)
        source.error = BackendFailure.limited(.daily)
        #expect(await outcome() == .limitReached)
        source.error = URLError(.notConnectedToInternet)
        #expect(await outcome() == .failed)
        source.error = nil
        source.found = try [sample().events[0]]
        #expect(await outcome() == nil)
        #expect(heat.events(at: "bar").map(\.title) == ["Karaoke Night"])
    }
}

@MainActor
struct NowRequestTests {
    private func json(_ body: some Encodable) throws -> [String: Any] {
        try #require(JSONSerialization.jsonObject(with: JSONEncoder().encode(body)) as? [String: Any])
    }

    /// The backend ignores names it doesn't know, so a typo here would quietly ask for something else.
    @Test func asksAboutACityWithoutSayingWhereSomeoneIs() throws {
        let body = try json(NearbyRequest(around: CLLocationCoordinate2D(latitude: 40.758123, longitude: -73.985499)))
        #expect(body["lat"] as? Double == 40.76 && body["lng"] as? Double == -73.99)
        #expect(body["radius_m"] as? Int == 8_000 && body["hours_ahead"] as? Int == 168)
        #expect(body["include_untimed"] as? Bool == true && body["place_ids"] == nil && body["tz_offset_minutes"] is Int)
    }

    @Test func asksAboutOnePlaceByItsID() throws {
        let body = try json(NearbyRequest(at: makePlace("Bar", id: "ChIJbar00000")))
        #expect(body["place_ids"] as? [String] == ["ChIJbar00000"] && body["hours_ahead"] as? Int == 336)
        #expect(body["lat"] as? Double == 38.71 && body["include_untimed"] as? Bool == true)
        #expect(try json(VenueRequest(place_id: "ChIJbar00000"))["place_id"] as? String == "ChIJbar00000")
    }

    @Test func tellsWhyThereIsNoAnswer() {
        func failure(_ status: Int, _ body: String = "") -> BackendFailure? {
            do {
                let _: [Int] = try Backend.read(Data(body.utf8), status: status)
                return nil
            } catch { return error as? BackendFailure }
        }
        #expect(failure(200, "[1]") == nil)
        #expect(failure(404) == .notThere)
        #expect(failure(429, #"{"error": "daily_cap_reached"}"#) == .limited(.daily))
        #expect(failure(429, #"{"error": "network_limit"}"#) == .limited(.network), "passes within the hour")
        #expect(failure(503) == .refused(503, code: nil))
    }
}

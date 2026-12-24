import CoreLocation
import Foundation
import Testing
import UIKit
@testable import WorldGuide

/// Gives its answers one after another, and then keeps repeating the last one.
@MainActor
final class FakeNow: NowSource {
    var answers: [NowReply] = [NowReply()]
    var atPlace = NowReply()
    var found: [LocalEvent] = []
    var error: Error?
    var delay = Duration.zero
    private(set) var asked = 0

    func around(_ center: CLLocationCoordinate2D) async throws -> NowReply {
        asked += 1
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
        return found
    }
}

/// What the backend sends. functions/src/trending/nearby.test.ts keeps the file equal to its real answer.
private func sample() throws -> NowReply {
    let file = URL(filePath: #filePath).deletingLastPathComponent().appending(path: "nearbyNow.json")
    return try JSONDecoder().decode(NowReply.self, from: Data(contentsOf: file))
}

private func time(_ text: String) throws -> Date { try Date(text, strategy: .iso8601) }

struct NowReplyTests {
    @Test func readsWhatTheBackendSends() throws {
        let reply = try sample()
        #expect(reply.looking && reply.hot.count == 2 && reply.events.count == 3)

        let pier = reply.hot[0], bar = reply.hot[1]
        #expect(pier.place.name == "Old Pier" && pier.place.isLocated && pier.place.category == .attraction)
        #expect(pier.level == .hot && pier.score == 72 && pier.weekPercent == 90 && pier.monthPercent == 20)
        #expect(pier.sourceURL?.host() == "en.wikipedia.org")
        #expect(bar.place.category == .drinks && bar.weekPercent == nil)

        let karaoke = reply.events[0], concert = reply.events[1], jazz = reply.events[2]
        #expect(karaoke.kind == .karaoke && karaoke.isWeekly && karaoke.place == bar.place)
        #expect(try karaoke.startsAt == time("2026-12-25T01:00:00Z"))
        #expect(karaoke.timeZone.identifier == "America/New_York")
        #expect(try !concert.isWeekly && concert.endsAt == time("2026-12-27T03:00:00Z"))
        #expect(jazz.startsAt == nil && jazz.checkedAt != nil)
    }

    @Test func aRowItCannotReadDoesNotHideTheOthers() throws {
        var text = try String(contentsOf: URL(filePath: #filePath).deletingLastPathComponent().appending(path: "nearbyNow.json"), encoding: .utf8)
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
    /// Dates come with a narrow space before "PM".
    private func plain(_ text: String?) -> String? { text?.replacing("\u{202F}", with: " ") }

    @Test func saysWhichDayTheWayPeopleDo() throws {
        let events = try sample().events, karaoke = events[0], concert = events[1], jazz = events[2]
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

    @Test func saysTheTimeAtTheVenue() throws {
        let events = try sample().events, karaoke = events[0], concert = events[1], jazz = events[2]
        let before = try time("2026-12-24T12:00:00-05:00"), during = try time("2026-12-26T20:00:00-05:00")
        #expect(plain(karaoke.timeLabel(now: before, locale: us)) == "8 PM")
        #expect(plain(karaoke.timeLabel(now: before, locale: Locale(identifier: "pt_PT"))) == "20:00")
        #expect(plain(concert.hours(locale: us)) == "7:30 PM to 10 PM")
        #expect(plain(concert.timeLabel(now: during, locale: us)) == "until 10 PM")
        #expect(jazz.timeLabel(now: before, locale: us) == nil && jazz.hours(locale: us) == nil)
    }
}

@MainActor
struct HeatStoreTests {
    let source = FakeNow()
    let lisbon = CLLocationCoordinate2D(latitude: 38.71, longitude: -9.14)
    let paris = CLLocationCoordinate2D(latitude: 48.86, longitude: 2.35)
    let tower = HotPlace(place: makePlace("Tower"), level: .onFire, score: 90, reason: "New light show", sourceName: "Demo", sourceURL: nil)
    let bar = HotPlace(place: makePlace("Bar"), level: .hot, score: 65, reason: "Just opened", sourceName: "Demo", sourceURL: nil)

    private func makeStore(asksAgain count: Int = 3) -> HeatStore {
        HeatStore(source: source, waits: Array(repeating: .milliseconds(5), count: count))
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

    @Test func goingBackToACityShowsItAtOnce() async {
        source.answers = [NowReply(hot: [tower]), NowReply(hot: [bar])]
        let heat = makeStore()
        heat.show(lisbon)
        #expect(await eventually { heat.hot == [tower] })
        heat.show(paris)
        #expect(heat.hot.isEmpty, "Lisbon's places don't belong in Paris")
        #expect(await eventually { heat.hot == [bar] })
        heat.show(lisbon)
        #expect(heat.hot == [tower] && source.asked == 2)
        #expect(heat.level(for: "bar") == .hot, "pins keep their flames")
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
        heat.show(lisbon)
        #expect(await eventually { source.asked == 1 })
        try? await Task.sleep(for: .milliseconds(20))
        #expect(heat.hot.isEmpty && !heat.isLooking && !heat.isAvailable, "an older backend, without these routes")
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

    @Test func lookingAVenueUpSaysHowItWent() async throws {
        let heat = makeStore()
        func outcome() async -> HeatStore.Search? {
            heat.findEvents(at: bar.place)
            #expect(heat.searches["bar"] == .running)
            _ = await eventually { heat.searches["bar"] != .running }
            return heat.searches["bar"]
        }
        #expect(await outcome() == .nothingFound)
        source.error = BackendFailure.limitReached
        #expect(await outcome() == .limitReached)
        source.error = URLError(.notConnectedToInternet)
        #expect(await outcome() == .failed)
        source.error = nil
        source.found = try [sample().events[0]]
        #expect(await outcome() == nil)
        #expect(heat.events(at: "bar").map(\.title) == ["Karaoke Night"])
    }
}

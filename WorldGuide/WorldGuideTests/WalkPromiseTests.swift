import Foundation
import XCTest
@testable import WorldGuide

/// What Walk mode's screens promise in words, each checked once.
@MainActor
final class WalkPromiseTests: XCTestCase {
    private var calendar: Calendar = {
        var c = Calendar(identifier: .gregorian)
        c.timeZone = TimeZone(identifier: "Europe/Paris")!
        return c
    }()
    private let noon = Date(timeIntervalSince1970: 1_781_085_600)   // June 10, 2026 in Paris
    private let here = GeoPoint(lat: 48.85661, lng: 2.35223)

    /// Remembers what it was asked, and answers with the backend's own words.
    private final class Backend: WalkSource {
        var asked: [String: [GeoPoint]] = [:]
        var askedTeasers: [String] = []
        var reply = #"{"places":[]}"#

        func popular(around point: GeoPoint, interests: [String]) async throws -> [WalkCandidate] {
            asked["popular", default: []].append(point)
            return try JSONDecoder().decode(WalkNearbyReply.self, from: Data(reply.utf8)).candidates
        }
        func trending(around point: GeoPoint) async throws -> WalkTrends {
            asked["trending", default: []].append(point)
            return WalkTrends()
        }
        func teasers(for placeIDs: [String]) async throws -> [WalkTeaser] {
            askedTeasers += placeIDs
            return []
        }
    }

    private func fix(_ point: GeoPoint, _ date: Date) -> WalkEngine.Fix { .init(point: point, accuracy: 10, speed: 1, date: date) }

    private func place(_ id: String, _ kind: WalkKind = .popular, north: Double = 0, rating: Double = 4.7) -> WalkCandidate {
        WalkCandidate(placeID: id, name: id, point: GeoPoint(lat: here.lat + north / 111_195, lng: here.lng), kind: kind,
                      rating: rating, ratingCount: 50_000)
    }

    /// "It sends World Guide's server your location, rounded to about 100 meters, and the IDs of places near you."
    func testOnlyARoundedPlaceLeavesThePhone() async {
        let backend = Backend(), session = WalkSession(places: WalkPlaces(source: backend))
        var state = WalkState()
        // The rounded place is 43 m north of the real one. Which IDs go out must not tell them apart.
        state.saved = [("970 m south", -970.0), ("1,030 m north", 1_030), ("1,050 m north", 1_050)].map { name, north in
            WalkSavedPlace(placeID: name, name: name, point: place(name, north: north).point, types: [], isDone: false)
        }
        session.places.saved = state.saved
        _ = session.receive(fix(here, noon), state: &state, calendar: calendar)
        await session.places.finishLooking()
        XCTAssertEqual(backend.asked, ["popular": [GeoPoint(lat: 48.857, lng: 2.352)], "trending": [GeoPoint(lat: 48.86, lng: 2.35)]])
        XCTAssertEqual(backend.askedTeasers, ["1,030 m north"])
    }

    /// Nor does anything leave it for what is switched off. Those lookups would also cost money.
    func testNothingIsLookedUpThatIsSwitchedOff() async {
        let backend = Backend(), session = WalkSession(places: WalkPlaces(source: backend))
        var state = WalkState()
        (state.settings.popular, state.settings.hot, state.settings.events) = (false, false, false)
        _ = session.receive(fix(here, noon), state: &state, calendar: calendar)
        await session.places.finishLooking()
        XCTAssertEqual(backend.asked, [:])
    }

    /// "Well-known places, at most one every 10 minutes and 12 a day."
    func testTheTextNamesTheRealLimits() {
        for frequency in WalkSettings.Frequency.allCases {
            let limits = "at most one every \(Int(frequency.gap / 60)) minutes and \(frequency.perDay) a day."
            XCTAssertTrue(frequency.explanation.hasSuffix(limits), frequency.explanation)
        }
    }

    /// "Alerts stay on this iPhone only, for up to 30 days."
    func testOldAlertsAreDeleted() {
        func days(_ count: Double) -> Date { noon.addingTimeInterval(-count * 86_400) }
        var state = WalkState()
        for age in [31.0, 29] {
            let tower = place("tower\(Int(age))")
            state.memory.remember(WalkRecord(tower, note: "", at: days(age)), key: tower.memoryKey)
            state.memory.opened[tower.placeID] = days(age)
        }
        state.memory.justSaved = ["now": noon.addingTimeInterval(-2 * 3_600), "earlier": noon.addingTimeInterval(-4 * 3_600)]
        state.memory.prune(now: noon)
        XCTAssertEqual(state.memory.alerts.map(\.name), ["tower29"])
        XCTAssertEqual(Array(state.memory.lastAlert.keys), ["tower29"])
        XCTAssertEqual(Array(state.memory.opened.keys), ["tower29"])
        XCTAssertEqual(state.memory.sent, [], "those only count for today")
        XCTAssertEqual(Array(state.memory.justSaved.keys), ["now"], "that only matters for three hours")
    }

    /// Yesterday's lookups don't count today, or popular places would end for good after the first long day.
    func testTheLookupsStartOverAtMidnight() {
        var state = WalkState()
        for _ in 0..<WalkSearchPolicy.perDay { state.countSearch(at: noon, calendar: calendar) }
        XCTAssertEqual(state.searches(on: noon.addingTimeInterval(11 * 3_600), calendar: calendar), WalkSearchPolicy.perDay)
        let tomorrow = noon.addingTimeInterval(13 * 3_600)
        XCTAssertEqual(state.searches(on: tomorrow, calendar: calendar), 0)
        state.countSearch(at: tomorrow, calendar: calendar)
        XCTAssertEqual(state.searches(on: tomorrow, calendar: calendar), 1)
    }

    /// Saved places first, then events, trending and popular places. Of one kind, the better and closer one.
    func testWhatComesFirstWhenSeveralAreClose() {
        var event = place("event", .event)
        event.event = .init(name: "Karaoke", startsAt: noon)
        var left = [place("plain", north: 150, rating: 4.5), place("far", north: 150), place("near", north: 20),
                    place("trending", .hot, north: 150), event, place("saved", .favorite, north: 180)]
        var order: [String] = []
        while case .alert(let next, _) = WalkEngine().evaluate(fix(here, noon), candidates: left, settings: WalkSettings(),
                                                               memory: WalkMemory(), calendar: calendar) {
            order.append(next.placeID)
            left.removeAll { $0.placeID == next.placeID }
        }
        XCTAssertEqual(order, ["saved", "event", "trending", "near", "far", "plain"])
    }

    /// From Google's opening hours in the backend's answer to silence, and to an alert once it's open.
    func testAMuseumThatOpensLaterWaitsUntilThen() async {
        let backend = Backend(), session = WalkSession(places: WalkPlaces(source: backend))
        backend.reply = #"{"places":[{"place_id":"m","name":"M","lat":48.8570,"lng":2.3522,"types":["museum"],"rating":4.7,"rating_count":50000,"open_now":false,"opens_at":"2026-06-10T12:10:00+02:00","closes_at":null}]}"#
        var state = WalkState(), alerts: [Int] = []
        for second in stride(from: 0, to: 900, by: 6) {
            // Up and down the street, because someone who stands still doesn't hear anything.
            let point = GeoPoint(lat: here.lat + 100 * sin(Double(second) / 60) / 111_195, lng: here.lng)
            let step = session.receive(fix(point, noon.addingTimeInterval(Double(second))), state: &state, calendar: calendar)
            if step?.alert != nil { alerts.append(second) }
            await session.places.finishLooking()
        }
        XCTAssertEqual(alerts.count, 1)
        XCTAssertGreaterThanOrEqual(alerts.first ?? 0, 600)
    }
}

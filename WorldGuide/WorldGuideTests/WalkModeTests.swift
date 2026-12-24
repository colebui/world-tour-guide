import Foundation
import XCTest
@testable import WorldGuide

/// Replays walks through Walk mode's rules, one location fix at a time, without a phone or a network.
final class WalkModeTests: XCTestCase {
    // Fifth Avenue at Washington Square, heading uptown.
    private let start = GeoPoint(lat: 40.7312, lng: -73.9971)
    private var calendar: Calendar = {
        var c = Calendar(identifier: .gregorian)
        c.timeZone = TimeZone(identifier: "America/New_York")!
        return c
    }()

    private func date(_ text: String) -> Date {
        let f = DateFormatter()
        f.locale = Locale(identifier: "en_US_POSIX")
        f.timeZone = calendar.timeZone
        f.dateFormat = "yyyy-MM-dd HH:mm"
        return f.date(from: text)!
    }

    private func north(_ meters: Double, east: Double = 0) -> GeoPoint {
        GeoPoint(lat: start.lat + meters / 111_195, lng: start.lng + east / (111_195 * cos(start.lat * .pi / 180)))
    }

    private func popular(_ id: String, at point: GeoPoint, rating: Double = 4.7, count: Int = 20_000) -> WalkCandidate {
        WalkCandidate(id: id, placeID: id, name: id, point: point, kind: .popular, typeLabel: "Museum",
                      rating: rating, ratingCount: count)
    }

    private func favorite(_ id: String, at point: GeoPoint) -> WalkCandidate {
        WalkCandidate(id: id, placeID: id, name: id, point: point, kind: .favorite, listName: "New York")
    }

    /// Walks north in a straight line and returns every alert, with how far along the walk it came.
    private func walk(meters: Double, speed: Double = 1.3, from begin: Date, among places: [WalkCandidate],
                      settings: WalkSettings = WalkSettings(), memory: inout WalkMemory,
                      reportsSpeed: Bool = true) -> [(id: String, at: Double, meters: Double)] {
        var engine = WalkEngine()
        var alerts: [(id: String, at: Double, meters: Double)] = []
        var travelled = 0.0, now = begin
        while travelled <= meters {
            let fix = WalkEngine.Fix(point: north(travelled), accuracy: 10, speed: reportsSpeed ? speed : nil, date: now)
            engine.track(fix)
            if case .alert(let place, let distance) = engine.evaluate(fix, candidates: places, settings: settings,
                                                                      memory: memory, calendar: calendar) {
                alerts.append((place.id, travelled, distance))
                memory.remember(WalkRecord(id: UUID(), date: now, kind: place.kind, candidateID: place.id,
                                           placeID: place.placeID, name: place.name, point: place.point,
                                           types: place.types, note: ""), key: place.memoryKey)
            }
            travelled += speed
            now = now.addingTimeInterval(1)
        }
        return alerts
    }

    // MARK: - Walking past places

    func testAlertsOnceWhenWalkingPastAFavorite() {
        var memory = WalkMemory()
        let alerts = walk(meters: 1_200, from: date("2026-12-24 14:00"), among: [favorite("cafe", at: north(600, east: 60))],
                          memory: &memory)
        XCTAssertEqual(alerts.map(\.id), ["cafe"])
        XCTAssertEqual(alerts[0].meters, 200, accuracy: 3)      // as soon as it's within a short walk
        XCTAssertEqual(alerts[0].at, 409, accuracy: 5)
    }

    func testPlacesOutsideTheChosenDistanceStayQuiet() {
        var settings = WalkSettings()
        let place = favorite("cafe", at: north(300, east: 150))
        settings.distance = .near
        var memory = WalkMemory()
        XCTAssertTrue(walk(meters: 800, from: date("2026-12-24 14:00"), among: [place], settings: settings, memory: &memory).isEmpty)
        settings.distance = .medium
        XCTAssertEqual(walk(meters: 800, from: date("2026-12-24 14:00"), among: [place], settings: settings, memory: &memory).count, 1)
    }

    func testAnHourInABusyAreaKeepsToTheGap() {
        // A well-known place every 60 m for 4.7 km, which is about an hour on foot.
        let places = (0..<78).map { popular("p\($0)", at: north(Double($0) * 60, east: 40)) }
        for (frequency, most) in [(WalkSettings.Frequency.few, 3), (.balanced, 7), (.many, 21)] {
            var settings = WalkSettings()
            settings.frequency = frequency
            var memory = WalkMemory()
            let alerts = walk(meters: 4_680, from: date("2026-12-24 13:00"), among: places, settings: settings, memory: &memory)
            XCTAssertLessThanOrEqual(alerts.count, most, frequency.rawValue)
            XCTAssertGreaterThanOrEqual(alerts.count, 2, frequency.rawValue)
            XCTAssertEqual(Set(alerts.map(\.id)).count, alerts.count, "never the same place twice")
            for pair in zip(memory.alerts, memory.alerts.dropFirst()) {
                XCTAssertGreaterThanOrEqual(pair.1.date.timeIntervalSince(pair.0.date), frequency.gap)
            }
        }
    }

    func testAFavoriteDoesNotWaitForTheGapButNeverLandsOnTopOfAnotherAlert() {
        var memory = WalkMemory()
        let alerts = walk(meters: 700, from: date("2026-12-24 14:00"),
                          among: [popular("museum", at: north(230)), favorite("cafe", at: north(225))], memory: &memory)
        XCTAssertEqual(alerts.map(\.id), ["cafe"], "the favorite goes first and the museum is behind us before the gap ends")

        memory = WalkMemory()
        let later = walk(meters: 700, from: date("2026-12-24 14:00"),
                         among: [popular("museum", at: north(200)), favorite("cafe", at: north(300))], memory: &memory)
        XCTAssertEqual(later.map(\.id), ["museum", "cafe"])
        XCTAssertGreaterThanOrEqual(memory.alerts[1].date.timeIntervalSince(memory.alerts[0].date), WalkSettings.favoriteGap)
    }

    // MARK: - Not on foot, bad signal

    func testNothingFromACarAndThenItRecovers() {
        var memory = WalkMemory()
        let place = favorite("cafe", at: north(3_000))
        for reportsSpeed in [true, false] {
            XCTAssertTrue(walk(meters: 6_000, speed: 12, from: date("2026-12-24 14:00"), among: [place], memory: &memory,
                               reportsSpeed: reportsSpeed).isEmpty)
        }
        XCTAssertEqual(walk(meters: 3_000, from: date("2026-12-24 14:30"), among: [place], memory: &memory).count, 1)

        var settings = WalkSettings()
        settings.onlyWalking = false
        memory = WalkMemory()
        XCTAssertEqual(walk(meters: 6_000, speed: 12, from: date("2026-12-24 14:00"), among: [place], settings: settings,
                            memory: &memory).count, 1)
    }

    func testARedLightIsNotAWalkAndOneJumpIsNotACar() {
        var engine = WalkEngine()
        let t = date("2026-12-24 14:00")
        for s in 0..<5 { engine.track(.init(point: north(Double(s) * 12), accuracy: 10, speed: 12, date: t.addingTimeInterval(Double(s)))) }
        XCTAssertTrue(engine.isMovingFast(at: t.addingTimeInterval(30)), "stopped at a light")
        XCTAssertFalse(engine.isMovingFast(at: t.addingTimeInterval(80)), "got off the bus")

        engine = WalkEngine()
        engine.track(.init(point: north(0), accuracy: 10, speed: 1.2, date: t))
        engine.track(.init(point: north(90), accuracy: 10, speed: 25, date: t.addingTimeInterval(1)))
        engine.track(.init(point: north(3), accuracy: 10, speed: 1.2, date: t.addingTimeInterval(2)))
        XCTAssertFalse(engine.isMovingFast(at: t.addingTimeInterval(3)))
    }

    func testAWeakSignalIsNotTrusted() {
        let engine = WalkEngine()
        let fix = WalkEngine.Fix(point: north(0), accuracy: 180, speed: 1, date: date("2026-12-24 14:00"))
        let outcome = engine.evaluate(fix, candidates: [favorite("cafe", at: north(10))], settings: WalkSettings(),
                                      memory: WalkMemory(), calendar: calendar)
        XCTAssertEqual(outcome, .hold(.weakSignal))
    }

    // MARK: - Quiet hours

    func testQuietHoursAcrossMidnight() {
        let settings = WalkSettings()   // 10 PM to 8 AM
        XCTAssertNil(settings.quietUntil(date("2026-12-24 21:59"), calendar: calendar))
        XCTAssertEqual(settings.quietUntil(date("2026-12-24 22:00"), calendar: calendar), date("2026-12-25 08:00"))
        XCTAssertEqual(settings.quietUntil(date("2026-12-25 07:59"), calendar: calendar), date("2026-12-25 08:00"))
        XCTAssertNil(settings.quietUntil(date("2026-12-25 08:00"), calendar: calendar))
    }

    func testQuietHoursInOneDayOffAndAcrossAClockChange() {
        var settings = WalkSettings()
        settings.quietStart = 13 * 60
        settings.quietEnd = 14 * 60 + 30
        XCTAssertEqual(settings.quietUntil(date("2026-12-24 13:15"), calendar: calendar), date("2026-12-24 14:30"))
        XCTAssertNil(settings.quietUntil(date("2026-12-24 14:30"), calendar: calendar))
        settings.quietEnd = settings.quietStart
        XCTAssertNil(settings.quietUntil(date("2026-12-24 13:15"), calendar: calendar), "same start and end means never quiet")
        settings = WalkSettings()
        settings.quietHours = false
        XCTAssertNil(settings.quietUntil(date("2026-12-24 23:00"), calendar: calendar))
        // Clocks go forward on 14 March 2027; 8 AM is still 8 AM.
        XCTAssertEqual(WalkSettings().quietUntil(date("2027-03-13 23:30"), calendar: calendar), date("2027-03-14 08:00"))
    }

    func testNoAlertsDuringQuietHours() {
        var memory = WalkMemory()
        XCTAssertTrue(walk(meters: 800, from: date("2026-12-24 23:00"), among: [favorite("cafe", at: north(300))], memory: &memory).isEmpty)
    }

    // MARK: - What counts as worth it

    func testHowGoodAPlaceHasToBe() {
        let landmark = popular("a", at: start, rating: 4.7, count: 90_000)
        let museum = popular("b", at: start, rating: 4.6, count: 2_000)
        let gallery = popular("c", at: start, rating: 4.6, count: 300)
        let plaque = popular("d", at: start, rating: 5.0, count: 4)
        func passes(_ place: WalkCandidate, _ frequency: WalkSettings.Frequency) -> Bool {
            var settings = WalkSettings()
            settings.frequency = frequency
            return WalkEngine.isEligible(place, at: date("2026-12-24 14:00"), settings: settings, memory: WalkMemory())
        }
        XCTAssertEqual([landmark, museum, gallery, plaque].map { passes($0, .few) }, [true, false, false, false])
        XCTAssertEqual([landmark, museum, gallery, plaque].map { passes($0, .balanced) }, [true, true, false, false])
        XCTAssertEqual([landmark, museum, gallery, plaque].map { passes($0, .many) }, [true, true, true, false])
    }

    func testMutedOpenedVisitedAndNotWorthyPlacesAreSkipped() {
        let now = date("2026-12-24 14:00"), settings = WalkSettings()
        let place = popular("museum", at: start)
        var memory = WalkMemory()
        XCTAssertTrue(WalkEngine.isEligible(place, at: now, settings: settings, memory: memory))
        memory.opened["museum"] = now
        XCTAssertFalse(WalkEngine.isEligible(place, at: now, settings: settings, memory: memory))
        XCTAssertTrue(WalkEngine.isEligible(favorite("museum", at: start), at: now, settings: settings, memory: memory),
                      "opening a favorite's guide doesn't silence it")
        memory = WalkMemory()
        memory.mute(id: "museum", name: "Museum")
        memory.mute(id: "museum", name: "Museum")
        XCTAssertEqual(memory.muted.count, 1)
        XCTAssertFalse(WalkEngine.isEligible(favorite("museum", at: start), at: now, settings: settings, memory: memory))
        var dull = place
        dull.notifyWorthy = false
        XCTAssertFalse(WalkEngine.isEligible(dull, at: now, settings: settings, memory: WalkMemory()))
        var off = settings
        off.popular = false
        XCTAssertFalse(WalkEngine.isEligible(place, at: now, settings: off, memory: WalkMemory()))
        off = settings
        off.interests = []
        XCTAssertFalse(WalkEngine.isEligible(place, at: now, settings: off, memory: WalkMemory()))
    }

    func testAPlaceStaysQuietForItsCooldown() {
        let now = date("2026-12-24 14:00"), day: TimeInterval = 86_400
        var memory = WalkMemory()
        memory.lastAlert["cafe"] = now
        let cafe = favorite("cafe", at: start)
        XCTAssertFalse(WalkEngine.isEligible(cafe, at: now.addingTimeInterval(2.9 * day), settings: WalkSettings(), memory: memory))
        XCTAssertTrue(WalkEngine.isEligible(cafe, at: now.addingTimeInterval(3.1 * day), settings: WalkSettings(), memory: memory))
        memory.lastAlert["museum"] = now
        XCTAssertFalse(WalkEngine.isEligible(popular("museum", at: start), at: now.addingTimeInterval(29 * day), settings: WalkSettings(), memory: memory))
        memory.prune(now: now.addingTimeInterval(31 * day))
        XCTAssertTrue(memory.lastAlert.isEmpty)
    }

    func testTheDailyLimitLeavesFavoritesAlone() {
        let morning = date("2026-12-24 09:00")
        var memory = WalkMemory()
        for i in 0..<WalkSettings.Frequency.balanced.perDay {
            memory.remember(WalkRecord(id: UUID(), date: morning.addingTimeInterval(Double(i) * 700), kind: .popular,
                                       candidateID: "p\(i)", placeID: nil, name: "", point: start, types: [], note: ""), key: "p\(i)")
        }
        let now = date("2026-12-24 15:00")
        XCTAssertNil(WalkEngine.waitUntil(.favorite, at: now, settings: WalkSettings(), memory: memory, calendar: calendar))
        XCTAssertEqual(WalkEngine.waitUntil(.popular, at: now, settings: WalkSettings(), memory: memory, calendar: calendar),
                       date("2026-12-25 00:00"))
        XCTAssertNil(WalkEngine.waitUntil(.popular, at: date("2026-12-25 09:00"), settings: WalkSettings(), memory: memory, calendar: calendar))
    }

    func testEventsOnlyWhenTheyAreOnOrAboutToStart() {
        func karaoke(_ starts: String, _ ends: String?) -> WalkCandidate {
            WalkCandidate(id: "k", placeID: "bar", name: "Winnie's", point: start, kind: .event,
                          reason: "Karaoke starts at 8 PM", eventID: "k", startsAt: date(starts), endsAt: ends.map(date))
        }
        func eligible(_ event: WalkCandidate, _ now: String, _ memory: WalkMemory = WalkMemory()) -> Bool {
            WalkEngine.isEligible(event, at: date(now), settings: WalkSettings(), memory: memory)
        }
        let thursday = karaoke("2026-12-24 20:00", "2026-12-24 23:00")
        XCTAssertFalse(eligible(thursday, "2026-12-24 17:30"))
        XCTAssertTrue(eligible(thursday, "2026-12-24 18:30"))
        XCTAssertTrue(eligible(thursday, "2026-12-24 21:00"))
        XCTAssertFalse(eligible(thursday, "2026-12-24 23:30"))
        XCTAssertFalse(eligible(karaoke("2026-12-24 20:00", nil), "2026-12-24 22:30"), "no end time: assume two hours")

        var memory = WalkMemory()
        memory.lastAlert[thursday.memoryKey] = date("2026-12-24 18:30")
        XCTAssertFalse(eligible(thursday, "2026-12-24 21:00", memory))
        XCTAssertTrue(eligible(karaoke("2026-12-31 20:00", nil), "2026-12-31 19:00", memory), "next week's is news again")
    }

    // MARK: - One entry per place

    func testMergeKeepsTheStrongestReason() {
        let saved = [WalkSavedPlace(placeID: "bar", name: "Winnie's", point: start, types: ["bar"], listName: "New York", isDone: false),
                     WalkSavedPlace(placeID: "arch", name: "Arch", point: start, types: [], listName: "New York", isDone: true)]
        var trending = popular("bar", at: start)
        trending.kind = .hot
        trending.reason = "Up a lot this week"
        let unmatched = WalkCandidate(id: "hot-7", placeID: nil, name: "Pop-up", point: start, kind: .hot, reason: "New this month")
        let event = WalkCandidate(id: "e1", placeID: "bar", name: "Winnie's", point: start, kind: .event,
                                  reason: "Karaoke starts at 8 PM", eventID: "e1", startsAt: date("2026-12-24 20:00"))
        let merged = WalkCandidate.merge(saved: saved, popular: [popular("arch", at: start), popular("museum", at: start)],
                                         hot: [trending, unmatched], events: [event])
        XCTAssertEqual(merged.map(\.id), ["bar", "hot-7", "museum", "e1"], "a ticked-off place is not suggested again")
        XCTAssertEqual(merged[0].kind, .favorite)
        XCTAssertEqual(merged[0].reason, "Up a lot this week")
        XCTAssertEqual(merged[3].listName, "New York")
    }

    // MARK: - Words

    func testAlertText() {
        func check(_ place: WalkCandidate, _ meters: Double, title: String, body: String, note: String, line: UInt = #line) {
            XCTAssertEqual(WalkCopy(place, meters: meters), WalkCopy(title: title, body: body, note: note), line: line)
        }
        var museum = popular("The Whitney", at: start)
        check(museum, 190, title: "The Whitney is 3 minutes away", body: "Museum. Rated 4.7 on Google Maps.", note: "Museum.")
        museum.blurb = "The building tilts toward the river on purpose!"
        check(museum, 30, title: "The Whitney is right here",
              body: "The building tilts toward the river on purpose! Rated 4.7 on Google Maps.",
              note: "The building tilts toward the river on purpose!")
        check(favorite("Cafe", at: start), 70, title: "Cafe is a minute away", body: "On your New York list.", note: "On your New York list.")
        var hot = popular("Pop-up", at: start)
        hot.kind = .hot
        hot.typeLabel = nil
        hot.reason = "New this month"
        check(hot, 130, title: "Pop-up is 2 minutes away", body: "New this month.", note: "New this month.")
        let event = WalkCandidate(id: "e", placeID: nil, name: "Winnie's", point: start, kind: .event, reason: "Karaoke starts at 8 PM")
        check(event, 130, title: "Karaoke starts at 8 PM", body: "Winnie's is 2 minutes away.", note: "Karaoke starts at 8 PM")
    }

    // MARK: - Settings

    func testSettingsSurviveUnknownAndMissingValues() throws {
        let old = #"{"favorites":false,"distance":"teleport","quietEnd":9999,"interests":["food"]}"#
        let settings = try JSONDecoder().decode(WalkSettings.self, from: Data(old.utf8))
        XCTAssertFalse(settings.favorites)
        XCTAssertEqual(settings.distance, .medium)
        XCTAssertEqual(settings.quietEnd, 1_439)
        XCTAssertEqual(settings.interests, ["food"])
        XCTAssertEqual(settings.autoOff, .h4)
        XCTAssertEqual(try JSONDecoder().decode(WalkSettings.self, from: JSONEncoder().encode(settings)), settings)
    }

    // MARK: - Looking places up

    /// On a long wander, nothing within the longest alert distance is ever outside the last lookup.
    func testLookupsAlwaysCoverWhatCouldTriggerAnAlert() {
        var x = 0.0, y = 0.0, heading = 0.3
        var last: WalkSearchPolicy.Mark?
        var searches = 0
        var now = date("2026-12-24 10:00")
        for step in 0..<9_000 {
            heading += sin(Double(step) / 170) * 0.03
            x += cos(heading) * 1.4
            y += sin(heading) * 1.4
            now = now.addingTimeInterval(1)
            let here = north(y, east: x)
            if WalkSearchPolicy.shouldSearch(at: here, now: now, last: last, searchesToday: searches, ready: nil) {
                last = .init(point: here.rounded(decimals: 3), date: now)
                searches += 1
            }
            guard searches < WalkSearchPolicy.perDay, let last else { continue }
            XCTAssertLessThanOrEqual(last.point.distance(to: here) + WalkSettings.Distance.far.meters, WalkSearchPolicy.radius)
        }
        XCTAssertGreaterThan(searches, 3)
        XCTAssertLessThan(searches, 26)
    }

    func testNoLookupWhenItCouldNotLeadToAnAlert() {
        let now = date("2026-12-24 14:00")
        let last = WalkSearchPolicy.Mark(point: start, date: now.addingTimeInterval(-600))
        XCTAssertTrue(WalkSearchPolicy.shouldSearch(at: north(600), now: now, last: last, searchesToday: 3, ready: nil))
        XCTAssertFalse(WalkSearchPolicy.shouldSearch(at: north(400), now: now, last: last, searchesToday: 3, ready: nil), "still covered")
        XCTAssertFalse(WalkSearchPolicy.shouldSearch(at: north(600), now: now, last: last, searchesToday: 3,
                                                     ready: now.addingTimeInterval(400)), "the next alert is minutes away")
        XCTAssertFalse(WalkSearchPolicy.shouldSearch(at: north(600), now: now, last: last,
                                                     searchesToday: WalkSearchPolicy.perDay, ready: nil), "daily limit")
    }

    func testCoordinatesAreRoundedBeforeTheyLeaveThePhone() {
        let exact = GeoPoint(lat: 40.731246, lng: -73.997132)
        XCTAssertEqual(exact.rounded(decimals: 3), GeoPoint(lat: 40.731, lng: -73.997))
        XCTAssertEqual(exact.rounded(decimals: 2), GeoPoint(lat: 40.73, lng: -74.0))
        XCTAssertEqual(start.distance(to: north(500)), 500, accuracy: 1)
    }

    // MARK: - Anonymous totals

    func testTotalsKeepWhatWasCountedWhileSending() throws {
        var tally = WalkTally()
        tally.sessions = 1
        tally.secondsOn = 150
        tally.countSent(.favorite)
        tally.countSent(.popular)
        let delivered = tally
        tally.countSent(.favorite)
        tally.countOpened(.favorite)
        tally.subtract(delivered)
        XCTAssertEqual(tally.sent, ["favorite": 1])
        XCTAssertEqual(tally.opened, ["favorite": 1])
        XCTAssertEqual(tally.sessions, 0)
        XCTAssertFalse(tally.isEmpty)

        let json = try JSONSerialization.jsonObject(with: JSONEncoder().encode(WalkReport(delivered, settings: WalkSettings()))) as? [String: Any]
        XCTAssertEqual(Set(json?.keys.map { $0 } ?? []), ["sessions", "minutes_on", "sent", "opened", "muted", "ended", "settings"],
                       "nothing about where or who")
        XCTAssertEqual(json?["minutes_on"] as? Int, 3)
    }
}

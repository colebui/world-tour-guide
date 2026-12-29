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
        WalkCandidate(placeID: id, name: id, point: point, kind: .popular, typeLabel: "Museum",
                      rating: rating, ratingCount: count)
    }

    /// One that we know from Wikipedia, without asking Google.
    private func sight(_ id: String, richness: Int?) -> WalkCandidate {
        WalkCandidate(placeID: id, name: id, point: start, kind: .popular, richness: richness)
    }

    private func favorite(_ id: String, at point: GeoPoint) -> WalkCandidate {
        WalkCandidate(placeID: id, name: id, point: point, kind: .favorite, listName: "New York")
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
                alerts.append((place.placeID, travelled, distance))
                memory.remember(WalkRecord(place, note: "", at: now), key: place.memoryKey)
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

        // While the GPS rests, minutes can pass without a position, and the next one has no speed.
        for (meters, isRide) in [(380.0, false), (2_000, true)] {
            engine = WalkEngine()
            engine.track(.init(point: north(0), accuracy: 10, speed: 1.2, date: t))
            engine.track(.init(point: north(meters), accuracy: 65, speed: nil, date: t.addingTimeInterval(290)))
            XCTAssertEqual(engine.isMovingFast(at: t.addingTimeInterval(291)), isRide, "\(meters) m in five minutes")
        }
    }

    /// The GPS rests for 30 s at a time during a ride, so the last fast reading can be that old when
    /// the bus stops. The quiet minute has to start then, not with that reading.
    func testAStopStaysQuietUntilThePersonHasWalkedAway() {
        let t = date("2026-12-24 14:00")
        func fix(_ meters: Double, _ speed: Double, after seconds: Double, accuracy: Double = 10) -> WalkEngine.Fix {
            .init(point: north(meters), accuracy: accuracy, speed: speed, date: t.addingTimeInterval(seconds))
        }
        func ride(to meters: Double = 300, accuracy: Double = 10) -> WalkEngine {
            var engine = WalkEngine()
            for s in 0..<4 { engine.track(fix(Double(s) * 12, 12, after: Double(s))) }
            engine.track(fix(meters, 0, after: 33, accuracy: accuracy))   // the first look after a rest: it stands
            return engine
        }

        var engine = ride()
        XCTAssertTrue(engine.isRiding(fix(300, 0, after: 90)), "57 s at a red light")
        XCTAssertTrue(engine.isRiding(fix(302, 0, after: 400)), "a train that waits in a station")
        XCTAssertFalse(engine.canRest(at: t.addingTimeInterval(100)), "the walk may go on any moment")
        XCTAssertTrue(engine.canRest(at: t.addingTimeInterval(400)))
        XCTAssertFalse(engine.isRiding(fix(302, 0, after: 700)), "coffee at the station")

        engine = ride()
        for s in 40..<80 { engine.track(fix(300 + Double(s - 40) * 1.3, 1.3, after: Double(s))) }
        XCTAssertTrue(engine.isRiding(fix(352, 1.3, after: 80)), "less than a minute")
        XCTAssertFalse(engine.isRiding(fix(370, 1.3, after: 94)), "got off and walked on")

        engine = ride()
        engine.track(fix(375, 1.3, after: 100, accuracy: 40))
        XCTAssertTrue(engine.isRiding(fix(375, 0, after: 101)), "75 m could be nothing, with positions this rough")

        engine = ride(accuracy: 5)
        engine.track(fix(345, 1.3, after: 100, accuracy: 5))
        XCTAssertTrue(engine.isRiding(fix(345, 1.3, after: 101)), "however exact, 45 m can be the same platform")
        engine.track(fix(352, 1.3, after: 106, accuracy: 5))
        XCTAssertFalse(engine.isRiding(fix(352, 1.3, after: 107)))

        engine = ride(to: 345, accuracy: 40)   // from Wi-Fi, and 45 m off
        for s in 34..<150 { engine.track(fix(285, 0, after: Double(s))) }   // 15 m off to the other side
        XCTAssertTrue(engine.isRiding(fix(285, 0, after: 150)), "still in the train")
        for s in 150..<195 { engine.track(fix(285 + Double(s - 149) * 1.3, 1.3, after: Double(s))) }
        XCTAssertFalse(engine.isRiding(fix(344, 1.3, after: 195)), "off the train, and it's clear by now where that stood")

        engine = ride(accuracy: 65)
        for s in 34..<98 { engine.track(fix(300 + Double(s - 33) * 1.3, 1.3, after: Double(s), accuracy: 8 + 57 * exp(-Double(s - 33) / 15))) }
        XCTAssertFalse(engine.isRiding(fix(384, 1.3, after: 98)), "the stop doesn't come along while the GPS gets better")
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

    func testAPauseOrQuietHoursMeanSilenceUnlessTheWalkBeganInThem() {
        var state = WalkState()
        func isQuiet(_ time: String) -> Bool { state.isQuiet(at: date(time), calendar: calendar) }
        state.start(at: date("2026-12-24 21:00"), calendar: calendar)
        XCTAssertFalse(isQuiet("2026-12-24 21:30"))
        XCTAssertTrue(isQuiet("2026-12-24 22:30"))
        state.pausedUntil = date("2026-12-24 21:45")
        XCTAssertTrue(isQuiet("2026-12-24 21:30"))
        XCTAssertFalse(isQuiet("2026-12-24 21:50"))
        state.start(at: date("2026-12-24 23:00"), calendar: calendar)
        XCTAssertFalse(isQuiet("2026-12-25 01:00"), "turned on at that hour, so it's wanted")
        XCTAssertTrue(isQuiet("2026-12-25 22:30"))

        // Other settings don't change that, but new quiet hours count from then on.
        func set(_ change: (inout WalkSettings) -> Void) {
            var settings = state.settings
            change(&settings)
            state.change(to: settings, at: date("2026-12-24 23:10"), calendar: calendar)
        }
        set { $0.distance = .far }
        XCTAssertFalse(isQuiet("2026-12-25 01:00"))
        set { $0.quietEnd = 7 * 60 }
        XCTAssertFalse(isQuiet("2026-12-25 01:00"), "the ones that have begun are still skipped")
        set { $0.quietStart = 30 }
        XCTAssertFalse(isQuiet("2026-12-25 00:15"))
        XCTAssertTrue(isQuiet("2026-12-25 01:00"))
        state.start(at: date("2026-12-25 01:00"), calendar: calendar)
        XCTAssertFalse(isQuiet("2026-12-25 02:00"))
        set { $0.quietHours = false }
        set { $0.quietHours = true }
        XCTAssertTrue(isQuiet("2026-12-25 02:00"), "switching them on says so clearly")

        // Making them shorter while they're on doesn't skip them.
        state = WalkState()
        state.start(at: date("2026-12-24 21:50"), calendar: calendar)
        set { $0.quietEnd = 7 * 60 }
        XCTAssertTrue(isQuiet("2026-12-25 01:00"))
        state.start(at: date("2026-12-23 23:00"), calendar: calendar)
        set { $0.quietEnd = 6 * 60 }
        XCTAssertTrue(isQuiet("2026-12-25 01:00"), "it was the night before that they skipped")
    }

    func testTheWalksHoursCanBeChangedOnTheWay() {
        var state = WalkState()
        state.start(at: date("2026-12-24 14:00"), calendar: calendar)
        var settings = state.settings
        settings.autoOff = .h1
        state.change(to: settings, at: date("2026-12-24 14:30"), calendar: calendar)
        XCTAssertEqual(state.endsAt, date("2026-12-24 15:30"))
        state.pause(until: date("2026-12-24 15:00"), at: date("2026-12-24 14:40"))
        settings.autoOff = .h2
        state.change(to: settings, at: date("2026-12-24 14:45"), calendar: calendar)
        XCTAssertEqual(state.endsAt, date("2026-12-24 17:00"), "two hours after the pause")
        settings.distance = .far
        state.change(to: settings, at: date("2026-12-24 15:10"), calendar: calendar)
        XCTAssertEqual(state.endsAt, date("2026-12-24 17:00"))
        state.stop()
        settings.autoOff = .h1
        state.change(to: settings, at: date("2026-12-24 15:20"), calendar: calendar)
        XCTAssertNil(state.endsAt)
        XCTAssertEqual(state.settings, settings)
    }

    func testAPauseDoesNotUseUpTheWalksHours() {
        var state = WalkState()
        state.settings.autoOff = .h1
        state.start(at: date("2026-12-24 14:00"), calendar: calendar)
        state.pause(until: date("2026-12-24 15:40"), at: date("2026-12-24 14:40"))
        XCTAssertEqual(state.endsAt, date("2026-12-24 16:00"), "20 minutes were left, and after the pause they still are")
        state.pause(until: date("2026-12-24 15:45"), at: date("2026-12-24 14:45"))
        XCTAssertEqual(state.endsAt, date("2026-12-24 16:05"), "pausing twice doesn't add an hour twice")
        state.pause(until: nil, at: date("2026-12-24 14:50"))
        XCTAssertNil(state.pausedUntil)
        XCTAssertEqual(state.endsAt, date("2026-12-24 15:10"), "back after ten minutes")
        state.endsAt = nil
        state.pause(until: date("2026-12-24 16:00"), at: date("2026-12-24 15:00"))
        XCTAssertNil(state.endsAt, "this one only ends by hand")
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
            return WalkEngine.isEligible(place, at: date("2026-12-24 14:00"), settings: settings, memory: WalkMemory(), calendar: calendar)
        }
        XCTAssertEqual([landmark, museum, gallery, plaque].map { passes($0, .few) }, [true, false, false, false])
        XCTAssertEqual([landmark, museum, gallery, plaque].map { passes($0, .balanced) }, [true, true, false, false])
        XCTAssertEqual([landmark, museum, gallery, plaque].map { passes($0, .many) }, [true, true, true, false])

        // Sights have no rating, so it goes by how much there is to tell.
        let sights = [90, 65, 50, 30].map { sight("s", richness: $0) }
        XCTAssertEqual(sights.map { passes($0, .few) }, [true, false, false, false])
        XCTAssertEqual(sights.map { passes($0, .balanced) }, [true, true, false, false])
        XCTAssertEqual(sights.map { passes($0, .many) }, [true, true, true, false])
        XCTAssertFalse(passes(sight("s", richness: nil), .many), "nothing is known about it")
    }

    func testMutedOpenedVisitedAndNotWorthyPlacesAreSkipped() {
        let now = date("2026-12-24 14:00"), settings = WalkSettings()
        let place = popular("museum", at: start)
        var memory = WalkMemory()
        XCTAssertTrue(WalkEngine.isEligible(place, at: now, settings: settings, memory: memory, calendar: calendar))
        memory.opened["museum"] = now
        XCTAssertFalse(WalkEngine.isEligible(place, at: now, settings: settings, memory: memory, calendar: calendar))
        XCTAssertTrue(WalkEngine.isEligible(favorite("museum", at: start), at: now, settings: settings, memory: memory, calendar: calendar),
                      "opening a favorite's guide doesn't silence it")
        memory = WalkMemory()
        XCTAssertTrue(memory.mute(WalkMutedPlace(id: "museum", name: "Museum")))
        XCTAssertFalse(memory.mute(WalkMutedPlace(id: "museum", name: "Museum")), "muted already")
        XCTAssertEqual(memory.muted.count, 1)
        XCTAssertFalse(WalkEngine.isEligible(favorite("museum", at: start), at: now, settings: settings, memory: memory, calendar: calendar))
        var dull = place
        dull.notifyWorthy = false
        XCTAssertFalse(WalkEngine.isEligible(dull, at: now, settings: settings, memory: WalkMemory(), calendar: calendar))
        var off = settings
        off.popular = false
        XCTAssertFalse(WalkEngine.isEligible(place, at: now, settings: off, memory: WalkMemory(), calendar: calendar))
        off = settings
        off.interests = []
        XCTAssertFalse(WalkEngine.isEligible(place, at: now, settings: off, memory: WalkMemory(), calendar: calendar))
    }

    /// Muted, or silent because they spent a while next to it. Then they save it.
    func testSavingAPlaceMakesItNewsAgain() {
        let now = date("2026-12-24 14:00"), later = date("2026-12-24 14:20")
        var memory = WalkMemory()
        memory.remember(WalkRecord(popular("museum", at: start), note: "", at: now), key: "museum")
        memory.lastAlert["church"] = now
        memory.mute(WalkMutedPlace(id: "church", name: "Church"))
        memory.mute(WalkMutedPlace(id: "bar", name: "Bar"))
        func isNews(_ id: String) -> Bool {
            WalkEngine.isEligible(favorite(id, at: start), at: later, settings: WalkSettings(), memory: memory, calendar: calendar)
        }
        XCTAssertFalse(isNews("church"))
        memory.wantToHear(about: ["church", "museum"])
        XCTAssertTrue(isNews("church"))
        XCTAssertFalse(isNews("museum"), "they just had an alert about it")
        XCTAssertFalse(isNews("bar"), "still muted")
    }

    func testClosedPlacesStayQuietUnlessThereIsSomethingToSeeOutside() {
        func eligible(_ types: [String], _ hours: WalkCandidate.Hours?, at now: String, kind: WalkKind = .popular) -> Bool {
            var place = popular("place", at: start)
            place.types = types
            place.kind = kind
            place.hours = hours
            return WalkEngine.isEligible(place, at: date(now), settings: WalkSettings(), memory: WalkMemory(), calendar: calendar)
        }
        let open = WalkCandidate.Hours(isOpen: true, closesAt: date("2026-12-24 17:00"))
        let closed = WalkCandidate.Hours(isOpen: false, opensAt: date("2026-12-24 10:00"))
        XCTAssertTrue(eligible(["museum"], open, at: "2026-12-24 16:59"))
        XCTAssertFalse(eligible(["museum"], open, at: "2026-12-24 17:00"), "it closed since we looked")
        XCTAssertFalse(eligible(["museum"], closed, at: "2026-12-24 09:59"))
        XCTAssertTrue(eligible(["museum"], closed, at: "2026-12-24 10:00"), "it opened since we looked")
        XCTAssertFalse(eligible(["museum"], .init(isOpen: false), at: "2026-12-24 14:00"), "closed, and Google doesn't say until when")
        XCTAssertTrue(eligible(["museum"], .init(isOpen: true), at: "2026-12-24 23:00"), "never closes")
        XCTAssertTrue(eligible(["museum"], nil, at: "2026-12-24 14:00"), "Google doesn't know")

        XCTAssertTrue(eligible(["church", "tourist_attraction"], closed, at: "2026-12-24 09:00"), "a cathedral is worth a look anyway")
        XCTAssertFalse(eligible(["historical_landmark", "museum"], closed, at: "2026-12-24 09:00"))
        XCTAssertFalse(eligible(["park"], closed, at: "2026-12-24 09:00"), "the gates are locked")
        XCTAssertFalse(eligible(["night_club"], closed, at: "2026-12-24 09:00", kind: .hot))
        XCTAssertTrue(eligible(["museum"], closed, at: "2026-12-24 09:00", kind: .favorite), "they asked for it by name")
    }

    /// The backend doesn't know when trending places are open.
    func testATrendingPlaceComesUpWhenItsKindIsUsuallyOpen() {
        func hours(_ type: String?, _ known: WalkCandidate.Hours? = nil) -> [Int] {
            var place = WalkCandidate(placeID: "new", name: "New", point: start, types: type.map { [$0] } ?? [], kind: .hot)
            place.hours = known
            return (0..<24).filter { hour in
                WalkEngine.isEligible(place, at: date("2026-12-24 00:30").addingTimeInterval(Double(hour) * 3_600), settings: WalkSettings(),
                                      memory: WalkMemory(), calendar: calendar)
            }
        }
        XCTAssertEqual(hours("museum"), Array(10..<17))
        XCTAssertEqual(hours("bar"), [0, 1] + Array(16..<24), "until 2 AM")
        XCTAssertEqual(hours("night_club"), [0, 1, 2, 3, 22, 23])
        XCTAssertEqual(hours("tourist_attraction").count, 24)
        XCTAssertEqual(hours(nil).count, 24)
        XCTAssertEqual(hours("bar", .init(isOpen: true, closesAt: date("2026-12-24 05:00"))), Array(0..<5), "known hours go first")

        // The same for sights, because Google isn't asked about them. What someone saved comes up at any hour.
        func isWorthGoing(_ type: String, _ kind: WalkKind, at time: String) -> Bool {
            var place = sight("sight", richness: 90)
            place.types = [type]
            place.kind = kind
            return place.isWorthGoing(at: date("2026-12-24 \(time)"), calendar: calendar)
        }
        XCTAssertFalse(isWorthGoing("museum", .popular, at: "23:00"))
        XCTAssertTrue(isWorthGoing("museum", .popular, at: "14:00"))
        XCTAssertFalse(isWorthGoing("zoo", .popular, at: "20:00"))
        XCTAssertTrue(isWorthGoing("church", .popular, at: "23:00"), "there's something to see from outside")
        XCTAssertTrue(isWorthGoing("museum", .favorite, at: "23:00"))
    }

    func testAPlaceStaysQuietForItsCooldown() {
        let now = date("2026-12-24 14:00"), day: TimeInterval = 86_400
        var memory = WalkMemory()
        memory.lastAlert["cafe"] = now
        let cafe = favorite("cafe", at: start)
        XCTAssertFalse(WalkEngine.isEligible(cafe, at: now.addingTimeInterval(2.9 * day), settings: WalkSettings(), memory: memory, calendar: calendar))
        XCTAssertTrue(WalkEngine.isEligible(cafe, at: now.addingTimeInterval(3.1 * day), settings: WalkSettings(), memory: memory, calendar: calendar))
        memory.lastAlert["museum"] = now
        XCTAssertFalse(WalkEngine.isEligible(popular("museum", at: start), at: now.addingTimeInterval(29 * day), settings: WalkSettings(), memory: memory, calendar: calendar))
        memory.prune(now: now.addingTimeInterval(31 * day))
        XCTAssertTrue(memory.lastAlert.isEmpty)
    }

    func testTheDailyLimitLeavesFavoritesAlone() {
        let morning = date("2026-12-24 09:00")
        var memory = WalkMemory()
        for i in 0..<WalkSettings.Frequency.balanced.perDay {
            memory.remember(WalkRecord(popular("p\(i)", at: start), note: "", at: morning.addingTimeInterval(Double(i) * 700)), key: "p\(i)")
        }
        let now = date("2026-12-24 15:00")
        XCTAssertNil(WalkEngine.waitUntil(.favorite, at: now, settings: WalkSettings(), memory: memory, calendar: calendar))
        XCTAssertEqual(WalkEngine.waitUntil(.popular, at: now, settings: WalkSettings(), memory: memory, calendar: calendar),
                       date("2026-12-25 00:00"))
        XCTAssertNil(WalkEngine.waitUntil(.popular, at: date("2026-12-25 09:00"), settings: WalkSettings(), memory: memory, calendar: calendar))

        memory.alerts = []
        XCTAssertNotNil(WalkEngine.waitUntil(.popular, at: now, settings: WalkSettings(), memory: memory, calendar: calendar),
                        "clearing the list doesn't bring 12 more")
        XCTAssertNil(WalkEngine.waitUntil(.popular, at: date("2026-12-23 12:00"), settings: WalkSettings(), memory: memory, calendar: calendar),
                     "the clock was a day ahead and is right again")

        memory = WalkMemory()
        for i in 0..<WalkSettings.Frequency.balanced.perDay {
            memory.remember(WalkRecord(favorite("f\(i)", at: start), note: "", at: morning.addingTimeInterval(Double(i) * 700)), key: "f\(i)")
        }
        XCTAssertNil(WalkEngine.waitUntil(.popular, at: now, settings: WalkSettings(), memory: memory, calendar: calendar), "they don't use it up either")
    }

    func testEventsOnlyWhenTheyAreOnOrAboutToStart() {
        func karaoke(_ starts: String, _ ends: String?) -> WalkCandidate {
            WalkCandidate(placeID: "bar", name: "Winnie's", point: start, kind: .event,
                          event: .init(name: "Karaoke", startsAt: date(starts), endsAt: ends.map(date)))
        }
        func eligible(_ event: WalkCandidate, _ now: String, _ memory: WalkMemory = WalkMemory()) -> Bool {
            WalkEngine.isEligible(event, at: date(now), settings: WalkSettings(), memory: memory, calendar: calendar)
        }
        let thursday = karaoke("2026-12-24 20:00", "2026-12-24 23:00")
        XCTAssertFalse(eligible(thursday, "2026-12-24 17:30"))
        XCTAssertTrue(eligible(thursday, "2026-12-24 18:30"))
        XCTAssertTrue(eligible(thursday, "2026-12-24 21:00"))
        XCTAssertTrue(eligible(thursday, "2026-12-24 22:30"))
        XCTAssertFalse(eligible(thursday, "2026-12-24 22:31"), "over before they've had a drink")
        XCTAssertFalse(eligible(thursday, "2026-12-24 23:30"))
        XCTAssertTrue(eligible(karaoke("2026-12-24 20:00", nil), "2026-12-24 21:30"))
        XCTAssertFalse(eligible(karaoke("2026-12-24 20:00", nil), "2026-12-24 21:31"), "no end time: assume two hours")

        var memory = WalkMemory()
        memory.lastAlert[thursday.memoryKey] = date("2026-12-24 21:00")
        XCTAssertFalse(eligible(thursday, "2026-12-24 21:10", memory))
        XCTAssertTrue(eligible(karaoke("2026-12-31 20:00", nil), "2026-12-31 18:30", memory), "next week's is news again")
        XCTAssertFalse(eligible(karaoke("2026-12-25 20:00", nil), "2026-12-25 19:00", memory), "what's on every day isn't news every day")

        var today = karaoke("2026-12-24 10:00", "2026-12-24 22:00"), nextWeek = karaoke("2026-12-31 10:00", "2026-12-31 22:00")
        today.event?.isLongRunning = true
        nextWeek.event?.isLongRunning = true
        memory = WalkMemory()
        XCTAssertTrue(eligible(nextWeek, "2026-12-31 12:00", memory))
        memory.lastAlert[today.memoryKey] = date("2026-12-24 12:00")
        XCTAssertFalse(eligible(nextWeek, "2026-12-31 12:00", memory), "a Christmas market is news once")
    }

    func testMutingAnEventLeavesThePlaceAloneButNotTheOtherWayAround() {
        let now = date("2026-12-24 19:00")
        let bar = favorite("bar", at: start)
        let karaoke = WalkCandidate(placeID: "bar", name: "Winnie's", point: start, kind: .event, event: .init(name: "Karaoke", startsAt: now))
        var other = karaoke
        other.event?.name = "Trivia"
        func passes(_ place: WalkCandidate, _ memory: WalkMemory) -> Bool {
            WalkEngine.isEligible(place, at: now, settings: WalkSettings(), memory: memory, calendar: calendar)
        }
        var memory = WalkMemory()
        let alert = WalkRecord(karaoke, note: "", at: now)
        XCTAssertEqual(alert.muted.name, "Karaoke at Winnie's")
        memory.mute(alert.muted)
        XCTAssertEqual([karaoke, other, bar].map { passes($0, memory) }, [false, true, true])

        memory = WalkMemory()
        memory.mute(WalkRecord(bar, note: "", at: now).muted)
        XCTAssertEqual([karaoke, other, bar].map { passes($0, memory) }, [false, false, false])
    }

    // MARK: - One entry per place

    func testMergeKeepsTheStrongestReason() {
        let saved = [WalkSavedPlace(placeID: "bar", name: "Winnie's", point: start, types: ["bar"], listName: "New York", isDone: false),
                     WalkSavedPlace(placeID: "arch", name: "Arch", point: start, types: [], listName: "New York", isDone: true)]
        var trending = popular("bar", at: start)
        trending.kind = .hot
        trending.reason = "Up a lot this week"
        let popUp = WalkCandidate(placeID: "pop-up", name: "Pop-up", point: start, kind: .hot, reason: "New this month")
        let event = WalkCandidate(placeID: "bar", name: "Winnie's", point: start, kind: .event,
                                  event: .init(name: "Karaoke", startsAt: date("2026-12-24 20:00")))
        let merged = WalkCandidate.merge(saved: saved, popular: [popular("arch", at: start), popular("museum", at: start)],
                                         hot: [trending, popUp], events: [event])
        XCTAssertEqual(merged.map(\.memoryKey), ["bar", "pop-up", "museum", event.memoryKey], "a ticked-off place is not suggested again")
        XCTAssertEqual(merged[0].kind, .favorite)
        XCTAssertEqual(merged[0].reason, "Up a lot this week")
        XCTAssertEqual(merged[3].listName, "New York")
    }

    /// Of a trending place we only know roughly what it is. Google knows it's a church, so it's worth a
    /// look from the street when it's closed.
    func testATrendingPlaceIsWhatGoogleSaysItIs() {
        let sight = WalkCandidate(placeID: "church", name: "St. John", point: start, types: ["tourist_attraction"], kind: .hot,
                                  typeLabel: "Attraction", reason: "Up a lot this week")
        var church = popular("church", at: start)
        church.types = ["church", "tourist_attraction"]
        church.typeLabel = "Church"
        church.hours = .init(isOpen: false)
        let merged = WalkCandidate.merge(saved: [], popular: [church], hot: [sight], events: [])
        XCTAssertEqual(merged.map(\.kind), [.hot])
        XCTAssertEqual(merged[0].typeLabel, "Church")
        XCTAssertEqual(merged[0].reason, "Up a lot this week")
        XCTAssertTrue(merged[0].isWorthGoing(at: date("2026-12-24 19:30"), calendar: calendar))

        // Museums are usually open at 2 PM, but Google knows that this one isn't today.
        var museum = popular("museum", at: start), hot = sight
        (museum.types, museum.hours, hot.placeID) = (["museum"], .init(isOpen: false), "museum")
        let closed = WalkCandidate.merge(saved: [], popular: [museum], hot: [hot], events: [])
        XCTAssertFalse(closed[0].isWorthGoing(at: date("2026-12-24 14:00"), calendar: calendar))
    }

    // MARK: - Words

    func testAlertText() {
        let now = date("2026-12-24 19:00")
        func check(_ place: WalkCandidate, _ meters: Double, title: String, subtitle: String, body: String, note: String,
                   locale: String = "en_US", line: UInt = #line) {
            var copy = WalkCopy(place, meters: meters, at: now, zone: calendar.timeZone, locale: Locale(identifier: locale))
            copy.body.replace("\u{202F}", with: " ")   // the thin space before "PM"
            copy.note.replace("\u{202F}", with: " ")
            XCTAssertEqual(copy, WalkCopy(title: title, subtitle: subtitle, body: body, note: note), line: line)
        }
        var museum = popular("The Whitney", at: start)
        check(museum, 190, title: "The Whitney", subtitle: "Museum, 3 minutes away", body: "Rated 4.7 on Google Maps.", note: "Museum.")
        museum.blurb = "The building tilts toward the river on purpose!"
        check(museum, 30, title: "The Whitney", subtitle: "Museum, right here",
              body: "The building tilts toward the river on purpose! Rated 4.7 on Google Maps.",
              note: "The building tilts toward the river on purpose!")
        var park = popular("Prospect Park", at: start)
        park.types = ["park"]
        park.typeLabel = "Park"
        check(park, 390, title: "Prospect Park", subtitle: "Park, close by", body: "Rated 4.7 on Google Maps.", note: "Park.")

        // Google has no part in a sight that we know from Wikipedia.
        var theatre = sight("Beacon Theatre", richness: 70)
        theatre.typeLabel = "Theatre"
        check(theatre, 30, title: "Beacon Theatre", subtitle: "Theatre, right here", body: "One of the best-known places around here.", note: "Theatre.")
        theatre.blurb = "It opened as a movie palace."
        check(theatre, 30, title: "Beacon Theatre", subtitle: "Theatre, right here", body: "It opened as a movie palace.", note: "It opened as a movie palace.")

        var cafe = favorite("Cafe", at: start)
        check(cafe, 70, title: "Cafe", subtitle: "A minute away", body: "On your list “New York”.", note: "On your list “New York”.")
        cafe.listName = nil
        cafe.event = .init(name: "Open mic", startsAt: date("2026-12-24 20:30"))
        check(cafe, 70, title: "Cafe", subtitle: "A minute away", body: "One of your favorites. Open mic starts at 8:30 PM.",
              note: "One of your favorites. Open mic at 8:30 PM.")
        cafe.event = .init(name: "Open mic", startsAt: date("2026-12-24 18:00"))
        check(cafe, 70, title: "Cafe", subtitle: "A minute away", body: "One of your favorites. Open mic on now.", note: "One of your favorites. Open mic.")

        let hot = WalkCandidate(placeID: "pop-up", name: "Pop-up", point: start, kind: .hot, typeLabel: "Restaurant", reason: "New this month")
        check(hot, 130, title: "Pop-up", subtitle: "Restaurant, 2 minutes away", body: "New this month.", note: "New this month. Restaurant.")

        var karaoke = WalkCandidate(placeID: "bar", name: "Winnie's", point: start, kind: .event,
                                    event: .init(name: "Karaoke", startsAt: date("2026-12-24 20:00"), endsAt: date("2026-12-24 23:30")))
        check(karaoke, 130, title: "Karaoke", subtitle: "2 minutes away at Winnie's", body: "Starts at 8 PM.", note: "Karaoke at 8 PM.")
        check(karaoke, 130, title: "Karaoke", subtitle: "2 minutes away at Winnie's", body: "Starts at 20:00.", note: "Karaoke at 20:00.", locale: "de_DE")
        karaoke.event?.startsAt = date("2026-12-24 18:00")
        karaoke.listName = "New York"
        check(karaoke, 20, title: "Karaoke", subtitle: "Right here at Winnie's", body: "On until 11:30 PM. Winnie's is on your list “New York”.",
              note: "Karaoke until 11:30 PM.")
        karaoke.event?.endsAt = nil
        karaoke.listName = nil
        check(karaoke, 20, title: "Karaoke", subtitle: "Right here at Winnie's", body: "On now.", note: "Karaoke.")

        // Who plays is what makes them go.
        var show = karaoke
        show.event = .init(name: "Live music", title: "Ada and the Owls", startsAt: date("2026-12-24 20:00"), endsAt: date("2026-12-24 23:30"))
        check(show, 130, title: "Live music", subtitle: "2 minutes away at Winnie's", body: "Starts at 8 PM: Ada and the Owls.",
              note: "Live music at 8 PM: Ada and the Owls.")
        cafe.event = show.event
        check(cafe, 70, title: "Cafe", subtitle: "A minute away", body: "One of your favorites. Live music starts at 8 PM: Ada and the Owls.",
              note: "One of your favorites. Live music at 8 PM: Ada and the Owls.")
        show.event?.startsAt = date("2026-12-24 18:00")
        show.listName = "New York"
        check(show, 130, title: "Live music", subtitle: "2 minutes away at Winnie's",
              body: "On until 11:30 PM: Ada and the Owls. Winnie's is on your list “New York”.", note: "Live music until 11:30 PM: Ada and the Owls.")
        show.event?.endsAt = nil
        show.listName = nil
        check(show, 130, title: "Live music", subtitle: "2 minutes away at Winnie's", body: "On now: Ada and the Owls.", note: "Live music: Ada and the Owls.")
    }

    func testWhatItSaysWhenTheAlertsStop() {
        XCTAssertEqual(WalkNotice.ended(hours: 4).title, "Walk mode is off")
        XCTAssertEqual(WalkNotice.ended(hours: 4).body, "It turned itself off after 4 hours. Open World Guide to start it again.")
        XCTAssertEqual(WalkNotice.ended(hours: 1).body, "It turned itself off after an hour. Open World Guide to start it again.")
        XCTAssertEqual(WalkNotice.closed(until: nil).title, "Walk mode stopped")
        XCTAssertEqual(WalkNotice.closed(until: nil).body, "Open World Guide to carry on. It was closed.")
        let end = date("2026-12-24 14:00")
        XCTAssertEqual(WalkNotice.closed(until: end).body, "Open World Guide to carry on until \(end.clockTime()). It was closed.")
        XCTAssertEqual(WalkNotice.locationOff.title, "Walk mode is off")
        XCTAssertEqual(WalkNotice.locationOff.body, "World Guide can’t use your location anymore. Open it to start again.")
        XCTAssertEqual(WalkNotice.noLocation.title, "Walk mode is waiting")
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
            let fix = WalkEngine.Fix(point: here, accuracy: 10, date: now)
            if WalkSearchPolicy.shouldSearch(at: fix, last: last, earliest: last?.date.addingTimeInterval(WalkSearchPolicy.interval(at: fix, last: last)),
                                             searchesToday: searches, ready: nil) {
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
        func asks(after meters: Double, age: TimeInterval = 600, earliest: Date? = nil, today: Int = 3, ready: Date? = nil) -> Bool {
            WalkSearchPolicy.shouldSearch(at: .init(point: north(meters), accuracy: 10, date: now),
                                          last: .init(point: start, date: now.addingTimeInterval(-age)),
                                          earliest: earliest, searchesToday: today, ready: ready)
        }
        XCTAssertTrue(asks(after: 600))
        XCTAssertFalse(asks(after: 400), "still covered")
        XCTAssertTrue(asks(after: 400, age: 4 * 3_600), "what was open then may be closed")
        XCTAssertFalse(asks(after: 30, age: 20 * 3_600), "a phone on a nightstand")
        XCTAssertFalse(asks(after: 600, earliest: now.addingTimeInterval(1)))
        XCTAssertFalse(asks(after: 600, ready: now.addingTimeInterval(400)), "the next alert is minutes away")
        XCTAssertFalse(asks(after: 600, today: WalkSearchPolicy.perDay), "daily limit")
    }

    func testLookupsAreFartherApartInACar() {
        let now = date("2026-12-24 14:00")
        func interval(_ meters: Double, speed: Double?) -> TimeInterval {
            WalkSearchPolicy.interval(at: .init(point: north(meters), accuracy: 65, speed: speed, date: now),
                                      last: .init(point: start, date: now.addingTimeInterval(-100)))
        }
        XCTAssertEqual(interval(130, speed: 1.3), 90)
        XCTAssertEqual(interval(1_400, speed: 14), 300)
        XCTAssertEqual(interval(130, speed: nil), 90)
        XCTAssertEqual(interval(1_400, speed: nil), 300, "positions from Wi-Fi come without a speed")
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

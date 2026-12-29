import Foundation
import XCTest
@testable import WorldGuide

/// Whole walks through a made-up city: lookups, alerts and the GPS resting in between, in simulated
/// time. The session under test is the one the app runs; only Core Location is missing.
@MainActor
final class WalkSessionTests: XCTestCase {
    private let center = GeoPoint(lat: 48.8566, lng: 2.3522)
    private var calendar: Calendar = {
        var c = Calendar(identifier: .gregorian)
        c.timeZone = TimeZone(identifier: "Europe/Paris")!
        return c
    }()

    private func date(_ text: String) -> Date {
        let f = DateFormatter()
        f.locale = Locale(identifier: "en_US_POSIX")
        f.timeZone = calendar.timeZone
        f.dateFormat = "yyyy-MM-dd HH:mm"
        return f.date(from: text)!
    }

    private func point(north: Double, east: Double) -> GeoPoint {
        GeoPoint(lat: center.lat + north / 111_195, lng: center.lng + east / (111_195 * cos(center.lat * .pi / 180)))
    }

    // MARK: - The made-up city

    /// Answers like the backend: the 20 most reviewed places within a kilometer.
    private final class City: WalkSource {
        var places: [WalkCandidate] = []
        var hot: [WalkCandidate] = []
        var events: [WalkCandidate] = []
        var isDown = false
        /// What the lookup for popular places fails with then.
        var error: any Error = URLError(.notConnectedToInternet)
        /// Only the lookup for trending places fails.
        var isTrendingDown = false
        /// What it fails with, then or when everything is down.
        var trendingError: any Error = WalkSourceMissing()
        var popularCalls: [Date] = []
        var trendingCalls: [Date] = []
        /// Until then, the backend doesn't know what's on here yet.
        var looksUntil = Date.distantPast
        var teaserCalls = 0
        var now = Date.distantPast

        func popular(around point: GeoPoint, interests: [String]) async throws -> [WalkCandidate] {
            popularCalls.append(now)
            if isDown { throw error }
            return Array(places.filter { $0.point.distance(to: point) <= WalkSearchPolicy.radius }
                .sorted { ($0.ratingCount ?? 0) > ($1.ratingCount ?? 0) }.prefix(20))
        }

        func trending(around point: GeoPoint) async throws -> WalkTrends {
            trendingCalls.append(now)
            if isDown || isTrendingDown { throw trendingError }
            let isLooking = now < looksUntil
            return WalkTrends(hot: isLooking ? [] : hot, events: isLooking ? [] : events, isLooking: isLooking)
        }

        func teasers(for placeIDs: [String]) async throws -> [WalkTeaser] {
            teaserCalls += 1
            if isDown { throw URLError(.notConnectedToInternet) }
            return placeIDs.map { WalkTeaser(placeID: $0, blurb: "Teaser for \($0)") }
        }
    }

    /// The same "random" numbers every time, so a failure can be repeated.
    private struct Dice: RandomNumberGenerator {
        var state: UInt64
        mutating func next() -> UInt64 {
            state &+= 0x9E37_79B9_7F4A_7C15
            var z = state
            z = (z ^ (z >> 30)) &* 0xBF58_476D_1CE4_E5B9
            z = (z ^ (z >> 27)) &* 0x94D0_49BB_1331_11EB
            return z ^ (z >> 31)
        }
    }

    /// Ten well-known places per square kilometer, 14 km across.
    private func bigCity(_ dice: inout Dice) -> City {
        let city = City()
        city.places = (0..<1_960).map { i in
            WalkCandidate(placeID: "p\(i)", name: "Place \(i)",
                          point: point(north: .random(in: -7_000...7_000, using: &dice), east: .random(in: -7_000...7_000, using: &dice)),
                          kind: .popular, typeLabel: "Museum", rating: .random(in: 4.3...4.8, using: &dice),
                          ratingCount: Int(pow(10, Double.random(in: 2.5...4.8, using: &dice))))
        }
        return city
    }

    private func museum(_ id: String, at point: GeoPoint) -> WalkCandidate {
        WalkCandidate(placeID: id, name: id, point: point, kind: .popular, typeLabel: "Museum", rating: 4.7, ratingCount: 50_000)
    }

    private func favorite(_ id: String, at point: GeoPoint) -> WalkSavedPlace {
        WalkSavedPlace(placeID: id, name: id, point: point, types: [], listName: "Paris", isDone: false)
    }

    /// The last exact position the app had on screen.
    private func exact(_ point: GeoPoint, at date: Date) -> WalkEngine.Fix { .init(point: point, accuracy: 10, speed: nil, date: date) }

    /// Someone saves these. The app tells the walk, and keeps which of them may be close by.
    private func save(_ places: [WalkSavedPlace], in session: WalkSession, _ state: inout WalkState, at now: Date, near here: WalkEngine.Fix?) {
        session.justSaved(Set(places.map(\.placeID)), at: now, near: here)
        for place in places {
            state.saved.removeAll { $0.placeID == place.placeID }
            state.saved.append(place)
            state.memory.justSaved[place.placeID] = session.mayHaveSavedNearby(place, within: state.settings.distance.meters) ? now : nil
        }
        session.places.saved = state.saved
    }

    // MARK: - Walking

    private struct Outcome {
        var alerts: [WalkRecord] = []
        var seconds = 0
        var gpsSeconds = 0
        var statuses: [WalkStatus] = []
        var gpsShare: Double { Double(gpsSeconds) / Double(max(seconds, 1)) }
    }

    /// Runs a walk second by second, the way WalkMode does. The first four positions after the GPS
    /// comes on are rough: 420 m off, though they say 400. While it rests, one like that comes in every
    /// ten seconds. `signal` is how exact the GPS gets at each second. With `wifi`, those rough ones are that exact, and
    /// half of that too far south. `slow` is how many of them come before the GPS has found out.
    private func run(_ session: WalkSession, in city: City, state: inout WalkState, from begin: Date, seconds: Int,
                     signal: (Int) -> Double = { _ in 10 }, wifi: Double? = nil, slow: Int = 4, speed: (Int) -> Double? = { _ in nil }, gpsRests: Bool = true,
                     position: (Int) -> GeoPoint) async -> Outcome {
        var outcome = Outcome()
        var restUntil: Date?, locating = slow
        var hasNews = false
        session.places.onChange = { hasNews = true }

        func apply(_ step: WalkSession.Step?, at now: Date) {
            guard let step else { return }
            if let alert = step.alert { outcome.alerts.append(alert.record) }
            if outcome.statuses.last != step.status { outcome.statuses.append(step.status) }
            restUntil = gpsRests ? step.rest.map { now.addingTimeInterval($0) } : nil
        }

        for second in 0..<seconds {
            let now = begin.addingTimeInterval(Double(second)), here = position(second)
            city.now = now
            outcome.seconds += 1
            if let until = restUntil, now >= until {
                restUntil = nil
                locating = slow
            }
            let isResting = restUntil != nil
            if !isResting { outcome.gpsSeconds += 1 }
            if isResting, second % 10 != 0 { continue }
            var fix = WalkEngine.Fix(point: here, accuracy: signal(second), speed: speed(second), date: now)
            if isResting || locating > 0 {
                fix = .init(point: GeoPoint(lat: here.lat + (wifi.map { -$0 / 2 } ?? 420) / 111_195, lng: here.lng), accuracy: wifi ?? 400,
                            speed: nil, date: now)
                locating = max(0, locating - 1)
            }
            apply(session.receive(fix, state: &state, calendar: calendar), at: now)
            for _ in 0..<5 {   // a lookup's answer can lead to the next lookup
                await session.places.finishLooking()
                guard hasNews else { break }
                hasNews = false
                apply(session.lookAgain(at: now, state: &state, calendar: calendar), at: now)
            }
        }
        return outcome
    }

    /// A stroll at 1.3 m/s that keeps changing direction.
    private func stroll(seconds: Int, dice: inout Dice) -> [GeoPoint] {
        var north = 0.0, east = 0.0, heading = Double.random(in: 0..<(2 * .pi), using: &dice)
        return (0..<seconds).map { second in
            if second % 90 == 0 { heading += [-.pi / 2, 0, 0, .pi / 2].randomElement(using: &dice)! }
            north += cos(heading) * 1.3
            east += sin(heading) * 1.3
            return point(north: north, east: east)
        }
    }

    /// Where the phone thinks it is, `north` meters up the street. One position in three is farther off than it says.
    private func indoors(_ accuracy: Double, north: Double = 0, dice: inout Dice) -> GeoPoint {
        let off = accuracy * (-log(1 - Double.random(in: 0..<1, using: &dice))).squareRoot(), way = Double.random(in: 0..<(2 * .pi), using: &dice)
        return point(north: north + off * cos(way), east: off * sin(way))
    }

    // MARK: - Tests

    /// The promise behind resting the GPS: it costs far less battery and never costs an alert about a
    /// favorite. Every favorite the walk passes has to come up, on 12 different walks.
    func testRestingTheGPSMissesNoFavorite() async {
        var shares: [WalkSettings.Frequency: [Double]] = [:]
        for seed in 1...12 {
            var dice = Dice(state: UInt64(seed))
            let city = bigCity(&dice)
            let path = stroll(seconds: 2 * 3_600, dice: &dice)
            for frequency in WalkSettings.Frequency.allCases {
                var state = WalkState()
                state.settings.frequency = frequency
                // Favorites 60 m off the route, far enough apart that they don't compete for a turn.
                let spots = [1_500, 3_000, 4_500, 6_000].map { path[$0] }
                state.saved = spots.enumerated().map { i, spot in
                    favorite("fav\(i)", at: GeoPoint(lat: spot.lat + 60 / 111_195, lng: spot.lng))
                }
                let session = WalkSession(places: WalkPlaces(source: city))
                session.places.saved = state.saved
                let walk = await run(session, in: city, state: &state, from: date("2026-06-10 11:00"), seconds: path.count) { path[$0] }

                let heard = Set(walk.alerts.filter { $0.kind == .favorite }.map(\.name))
                XCTAssertEqual(heard, ["fav0", "fav1", "fav2", "fav3"], "walk \(seed), \(frequency.rawValue)")
                XCTAssertFalse(walk.statuses.contains(.weakSignal), "a GPS that just came back on isn't a bad signal")
                shares[frequency, default: []].append(walk.gpsShare)
            }
        }
        for (frequency, values) in shares.sorted(by: { $0.key.gap > $1.key.gap }) {
            let mean = values.reduce(0, +) / Double(values.count)
            print("GPS on during a 2-hour city walk, \(frequency.rawValue): \(Int((mean * 100).rounded()))% (worst \(Int((values.max()! * 100).rounded()))%)")
            XCTAssertLessThan(mean, 0.5, frequency.rawValue)
        }
    }

    func testRestingTheGPSBarelyChangesWhatYouHearAbout() async {
        var with = 0, without = 0
        for seed in 1...8 {
            for rests in [true, false] {
                var dice = Dice(state: UInt64(seed))
                let city = bigCity(&dice)
                let path = stroll(seconds: 2 * 3_600, dice: &dice)
                var state = WalkState()
                let session = WalkSession(places: WalkPlaces(source: city))
                let walk = await run(session, in: city, state: &state, from: date("2026-06-10 11:00"), seconds: path.count,
                                     gpsRests: rests) { path[$0] }
                if rests { with += walk.alerts.count } else { without += walk.alerts.count }
                XCTAssertLessThanOrEqual(city.popularCalls.count, WalkSearchPolicy.perDay)
            }
        }
        print("Alerts on 8 two-hour walks: \(with) with the GPS resting, \(without) with it always on")
        XCTAssertGreaterThan(without, 20)
        XCTAssertGreaterThanOrEqual(Double(with), Double(without) * 0.9)
    }

    func testStandingAtHomeCostsAlmostNothing() async {
        var dice = Dice(state: 7)
        let city = bigCity(&dice)
        city.places.removeAll { $0.point.distance(to: center) < 900 }
        var state = WalkState()
        let session = WalkSession(places: WalkPlaces(source: city))
        let hour = await run(session, in: city, state: &state, from: date("2026-06-10 11:00"), seconds: 3_600) { _ in center }
        XCTAssertLessThan(hour.gpsShare, 0.05)
        XCTAssertTrue(hour.alerts.isEmpty)
        state.settings.quietHours = false
        _ = await run(session, in: city, state: &state, from: date("2026-06-10 12:00"), seconds: 14 * 3_600) { _ in center }
        XCTAssertEqual(city.popularCalls.count, 1, "nothing new to find overnight")
    }

    /// Indoors positions jump around, and one in three is farther off than it says. Without allowing for
    /// that, two hours at a table bring a dozen alerts and use up the day's limit.
    func testSittingInACafeBringsNoAlertsUntilYouMoveOn() async {
        for accuracy in [10.0, 35, 65] {
            var dice = Dice(state: 11)
            let city = City()
            city.places = (0..<12).map { museum("table\($0)", at: point(north: 15 * Double($0), east: 60)) }
                + (1...6).map { museum("street\($0)", at: point(north: 500 * Double($0), east: 0)) }
            var state = WalkState()
            let session = WalkSession(places: WalkPlaces(source: city))
            let sits = 2 * 3_600
            let visit = await run(session, in: city, state: &state, from: date("2026-06-10 11:00"), seconds: sits + 2_400, signal: { _ in accuracy }) { second in
                second < sits ? self.indoors(accuracy, dice: &dice) : self.point(north: Double(second - sits) * 1.3, east: 0)
            }
            let atTable = visit.alerts.filter { $0.date < date("2026-06-10 13:00") }
            XCTAssertEqual(atTable.count, 1, "one on arrival, at \(accuracy) m")
            XCTAssertGreaterThanOrEqual(visit.alerts.count, 4, "and the walk afterwards has its own, at \(accuracy) m")
        }
    }

    /// A slow stroll can look just like sitting in a café. Their own places come up anyway.
    func testASlowWalkerStillHearsAboutAFavorite() async {
        let city = City()
        var state = WalkState()
        state.settings.distance = .near
        state.saved = [favorite("cafe", at: point(north: 165, east: 0))]
        let session = WalkSession(places: WalkPlaces(source: city))
        session.places.saved = state.saved
        let begin = date("2026-06-10 11:00")
        let walk = await run(session, in: city, state: &state, from: begin, seconds: 600, signal: { _ in 30 }) { self.point(north: Double($0) * 0.5, east: 0) }
        XCTAssertEqual(walk.alerts.map(\.name), ["cafe"])
        XCTAssertEqual(walk.alerts.first?.date.timeIntervalSince(begin) ?? 0, 160, accuracy: 30, "100 m away after 130 seconds")
    }

    /// The museum had to wait for its turn when they arrived. After 45 minutes inside it isn't news.
    func testAPlaceSomeoneJustSpentTimeInIsNotAnnounced() async {
        let city = City()
        city.places = [museum("square", at: point(north: 100, east: 0)), museum("museum", at: point(north: 500, east: 0)),
                       museum("bridge", at: point(north: 1_200, east: 0))]
        var gallery = museum("gallery", at: point(north: 520, east: 0))
        (gallery.kind, gallery.reason) = (.hot, "Up a lot this week")
        city.hot = [gallery]
        var state = WalkState()
        state.settings.frequency = .few
        let session = WalkSession(places: WalkPlaces(source: city))
        let inside = 385..<(385 + 45 * 60)
        let day = await run(session, in: city, state: &state, from: date("2026-06-10 11:00"), seconds: inside.upperBound + 900) { second in
            let walked = second - max(0, min(second, inside.upperBound) - inside.lowerBound)
            return self.point(north: Double(walked) * 1.3, east: 0)
        }
        XCTAssertEqual(day.alerts.map(\.name), ["square", "bridge"])
    }

    /// Indoor positions wander as far as the next street. What's there is still news after lunch.
    func testLunchOnlySilencesThePlaceItself() async {
        for accuracy in [10.0, 40, 65] {
            var dice = Dice(state: 5)
            let city = City()
            city.places = [museum("table", at: point(north: 20, east: 0)), museum("museum", at: point(north: 130, east: 0))]
            var state = WalkState()
            state.settings.frequency = .few
            let session = WalkSession(places: WalkPlaces(source: city)), sits = 45 * 60
            let day = await run(session, in: city, state: &state, from: date("2026-06-10 12:00"), seconds: sits + 600, signal: { _ in accuracy }) { second in
                self.indoors(accuracy, north: max(0, Double(second - sits)) * 1.3, dice: &dice)
            }
            XCTAssertEqual(day.alerts.map(\.name), ["table", "museum"], "at \(accuracy) m")
            XCTAssertGreaterThan(day.alerts.last?.date ?? .distantPast, date("2026-06-10 12:45"), "nobody walks past it from the table")
        }
    }

    /// Google's point for a museum isn't where people spend their time in it, and no single position is exact.
    func testAMuseumIsNotNewsOnTheWayOutHoweverRoughThePositions() async {
        var alerts = 0
        for seed in 1...40 {
            var dice = Dice(state: UInt64(seed)), state = WalkState()
            let city = City(), inside = 2_700
            city.places = [museum("museum", at: point(north: 0, east: 40))]
            state.memory.sent = [.init(date: date("2026-06-10 10:59"), kind: .popular)]   // so its turn comes when they're inside
            let visit = await run(WalkSession(places: WalkPlaces(source: city)), in: city, state: &state, from: date("2026-06-10 11:00"),
                                  seconds: inside + 600, signal: { $0 < inside ? 65 : 10 }) { second in
                second < inside ? self.indoors(65, dice: &dice) : self.point(north: Double(second - inside) * 1.3, east: 0)
            }
            alerts += visit.alerts.count
        }
        XCTAssertLessThanOrEqual(alerts, 1, "in 40 visits")
    }

    /// Ten minutes after getting out at the door of a saved restaurant, they sit inside.
    func testATaxiToASavedPlaceIsNotNewsAtTheTable() async {
        for sits in [0, 200, 3_600] {
            let city = City()
            var state = WalkState()
            state.saved = [favorite("restaurant", at: point(north: 20, east: 0)), favorite("bar", at: point(north: 500, east: 0))]
            let session = WalkSession(places: WalkPlaces(source: city)), ride = 600
            session.places.saved = state.saved
            let evening = await run(session, in: city, state: &state, from: date("2026-06-10 18:00"), seconds: ride + sits + 600, signal: { _ in 20 },
                                    speed: { $0 < ride ? 10 : $0 < ride + sits ? 0 : 1.3 }) { second in
                self.point(north: second < ride ? Double(second - ride) * 10 : max(0, Double(second - ride - sits)) * 1.3, east: second < ride ? 0 : 15)
            }
            XCTAssertEqual(evening.alerts.map(\.name), sits > 300 ? ["bar"] : ["restaurant", "bar"], "someone who walks on hears about both")
        }
    }

    /// Positions at a table are now and then 45 m off, however exact they claim to be. Nobody has left then, and the
    /// table isn't there either.
    func testPositionsThatWanderAtTheTableAreNotAWalk() async {
        var state = WalkState()
        state.saved = [favorite("restaurant", at: point(north: 30, east: 0))]
        let session = WalkSession(places: WalkPlaces(source: City())), ride = 300
        session.places.saved = state.saved
        let dinner = await run(session, in: City(), state: &state, from: date("2026-06-10 18:00"), seconds: ride + 3_600,
                               signal: { $0 < ride + 100 ? 10 : 9 }, speed: { $0 < ride ? 10 : 0 }) { second in
            self.point(north: min(0, Double(second - ride) * 10), east: second < ride + 100 ? 0 : second < ride + 130 ? 45 : -8)
        }
        XCTAssertEqual(dinner.alerts, [])
    }

    /// Positions are rough at first when they get out of the taxi, and again when they leave. The spot they know the
    /// restaurant from must not come along then, because they may turn around.
    func testTheRestaurantTheyAteAtIsNotNewsWhenTheyTurnAround() async {
        var state = WalkState()
        state.saved = [favorite("restaurant", at: point(north: 0, east: 20))]
        let session = WalkSession(places: WalkPlaces(source: City())), ride = 600, leaves = 4_200
        session.places.saved = state.saved
        let evening = await run(session, in: City(), state: &state, from: date("2026-06-10 18:00"), seconds: leaves + 400,
                                signal: { $0 < ride - 100 ? 10 : $0 < ride ? 200 : $0 < ride + 10 ? 60 : $0 < leaves ? 9 : max(6, 45 - Double($0 - leaves) / 3) },
                                speed: { $0 < ride ? 10 : $0 < leaves ? 0 : 1.3 }, gpsRests: false) { second in
            // Walks 180 m to the north and comes back.
            self.point(north: second < ride ? Double(second - ride) * 10 : 180 - abs(max(0, Double(second - leaves)) * 1.3 - 180),
                       east: (ride..<ride + 10).contains(second) ? 35 : 0)
        }
        XCTAssertEqual(evening.alerts, [])
    }

    /// Many restaurants are in a basement, where positions can be hundreds of meters off. And someone may switch Walk
    /// mode off and on there.
    func testATaxiToABasementIsNotNewsOnTheWayOut() async {
        for (bad, isRestarted) in [(100, false), (400, false), (400, true)] {
            var state = WalkState()
            state.saved = [favorite("restaurant", at: point(north: 20, east: 0)), favorite("bar", at: point(north: 500, east: 0))]
            let session = WalkSession(places: WalkPlaces(source: City())), begin = date("2026-06-10 18:00"), ride = 600, leaves = 12_000
            session.places.saved = state.saved
            let there = await run(session, in: City(), state: &state, from: begin, seconds: leaves - 100,
                                  signal: { $0 > ride + bad ? 200 : 15 }, speed: { $0 < ride ? 10 : 0 }) { second in
                self.point(north: second > ride + bad ? -600 : min(0, Double(second - ride) * 10), east: second < ride ? 0 : 15)
            }
            XCTAssertEqual(there.alerts, [])
            if isRestarted { session.reset(); session.places.saved = state.saved }
            let out = await run(session, in: City(), state: &state, from: begin.addingTimeInterval(Double(leaves - 100)), seconds: 700,
                                signal: { _ in 15 }, speed: { $0 < 100 ? 0 : 1.3 }) { self.point(north: max(0, Double($0 - 100)) * 1.3, east: 15) }
            XCTAssertEqual(out.alerts.map(\.name), ["bar"], "bad positions after \(bad) s\(isRestarted ? ", off and on again" : "")")
        }
    }

    /// Or they save the restaurant at its table down there, and dinner takes an hour and a half. The app was last on
    /// screen somewhere else, but Walk mode knows the way to the door.
    func testARestaurantSavedInItsBasementIsNotNewsOnTheWayOut() async {
        var state = WalkState()
        state.saved = [favorite("bar", at: point(north: 500, east: 0))]
        let session = WalkSession(places: WalkPlaces(source: City())), begin = date("2026-06-10 18:00"), leaves = 5_460
        session.places.saved = state.saved
        _ = await run(session, in: City(), state: &state, from: begin, seconds: 60, speed: { _ in 1.3 }) { self.point(north: Double($0 - 60) * 1.3, east: 0) }
        save([favorite("restaurant", at: point(north: 20, east: 0))], in: session, &state, at: begin.addingTimeInterval(600),
             near: exact(point(north: -2_000, east: 0), at: begin.addingTimeInterval(-900)))
        let there = await run(session, in: City(), state: &state, from: begin.addingTimeInterval(60), seconds: leaves - 60, signal: { _ in 900 }) { _ in
            self.point(north: -600, east: 0)
        }
        XCTAssertEqual(there.alerts, [])
        let out = await run(session, in: City(), state: &state, from: begin.addingTimeInterval(Double(leaves)), seconds: 600, speed: { _ in 1.3 }) {
            self.point(north: Double($0) * 1.3, east: 0)
        }
        XCTAssertEqual(out.alerts.map(\.name), ["bar"])
    }

    /// The café next door to their hotel isn't what they came for. It's news when they come by later.
    func testASavedPlaceWhereARideEndedIsNewsTheNextTime() async {
        var state = WalkState()
        state.saved = [("cafe", 40), ("bar", 70), ("bakery", 100)].map { favorite($0, at: point(north: $1, east: 0)) }
        let session = WalkSession(places: WalkPlaces(source: City())), begin = date("2026-06-10 11:00"), ride = 600, leaves = 4_200
        session.places.saved = state.saved
        let day = await run(session, in: City(), state: &state, from: begin, seconds: leaves + 700,
                            speed: { $0 < ride ? 10 : $0 < leaves ? 0 : 1.3 }) { second in
            // Walks 400 m to the south and comes back.
            self.point(north: second < ride ? Double(second - ride) * 10 : abs(max(0, Double(second - leaves)) * 1.3 - 400) - 400, east: 0)
        }
        XCTAssertEqual(day.alerts.map(\.name), ["bakery", "cafe", "bar"], "100 m away is far enough to be news in the hotel")
        XCTAssertGreaterThan(day.alerts.dropFirst().first?.date ?? begin, begin.addingTimeInterval(Double(leaves) + 308), "on the way back")
    }

    /// Someone who switches saved places on later never heard about the one next to them.
    func testASavedPlaceNextToThemIsNewsOnceSwitchedOn() async {
        var state = WalkState()
        state.settings.favorites = false
        state.saved = [favorite("cafe", at: point(north: 40, east: 0))]
        let session = WalkSession(places: WalkPlaces(source: City())), begin = date("2026-06-10 11:00")
        session.places.saved = state.saved
        // They get off a bus 200 m away, walk to the center and sit down there.
        _ = await run(session, in: City(), state: &state, from: begin, seconds: 1_200, speed: { $0 < 60 ? 10 : $0 < 220 ? 1.3 : 0 }) { second in
            self.point(north: second < 60 ? Double(second - 60) * 10 - 200 : min(0, Double(second - 60) * 1.3 - 200), east: 0)
        }
        state.settings.favorites = true
        let there = await run(session, in: City(), state: &state, from: begin.addingTimeInterval(1_200), seconds: 60) { _ in center }
        XCTAssertEqual(there.alerts.map(\.name), ["cafe"])
    }

    func testUndergroundTheGPSRestsAndThenComesBack() async {
        let city = City()
        var state = WalkState()
        state.saved = [favorite("cafe", at: point(north: 700, east: 0))]
        let session = WalkSession(places: WalkPlaces(source: city))
        session.places.saved = state.saved
        let begin = date("2026-06-10 11:00")
        let ride = await run(session, in: city, state: &state, from: begin, seconds: 3_600, signal: { _ in 900 }) { _ in center }
        XCTAssertEqual(ride.statuses, [.starting, .weakSignal])
        XCTAssertLessThan(ride.gpsShare, 0.4)
        let walk = await run(session, in: city, state: &state, from: begin.addingTimeInterval(3_600), seconds: 900) {
            self.point(north: Double($0) * 1.3, east: 0)
        }
        XCTAssertEqual(walk.alerts.map(\.name), ["cafe"])
        XCTAssertNotEqual(walk.statuses.last, .weakSignal)
    }

    /// A bad signal that ended long ago, unseen because no positions came or Walk mode was paused,
    /// mustn't look like one that is still going on.
    func testABadSignalFromBeforeIsForgotten() async {
        for isPaused in [true, false] {
            let city = City()
            var state = WalkState()
            state.saved = [favorite("cafe", at: point(north: 150, east: 0))]
            let session = WalkSession(places: WalkPlaces(source: city))
            session.places.saved = state.saved
            let begin = date("2026-06-10 11:00"), out = begin.addingTimeInterval(1_260)
            _ = await run(session, in: city, state: &state, from: begin, seconds: 50, signal: { _ in 120 }) { _ in center }
            if isPaused {
                state.pausedUntil = out
                _ = session.lookAgain(at: begin.addingTimeInterval(51), state: &state, calendar: calendar)
            }
            let walk = await run(session, in: city, state: &state, from: out, seconds: 300, speed: { _ in 1.3 }) { self.point(north: Double($0) * 1.3, east: 0) }
            XCTAssertEqual(walk.alerts.map(\.name), ["cafe"])
            XCTAssertLessThan(walk.alerts.first?.date.timeIntervalSince(out) ?? .infinity, 15)
        }
    }

    /// Changes have to show right away, also when the last position is from minutes ago.
    func testAChangeCountsWithoutWaitingForAPosition() async {
        let city = City()
        var state = WalkState()
        let session = WalkSession(places: WalkPlaces(source: city))
        let evening = date("2026-06-10 21:00")
        XCTAssertEqual(session.lookAgain(at: evening, state: &state, calendar: calendar), .init(status: .starting))
        _ = await run(session, in: city, state: &state, from: evening, seconds: 60) { _ in center }

        let later = evening.addingTimeInterval(600)
        state.pausedUntil = later.addingTimeInterval(3_600)
        XCTAssertEqual(session.lookAgain(at: later, state: &state, calendar: calendar),
                       .init(status: .paused(until: later.addingTimeInterval(3_600)), rest: 3_600))
        state.pausedUntil = nil
        XCTAssertEqual(session.lookAgain(at: later, state: &state, calendar: calendar), .init(status: .looking), "back on, with the GPS")
        state.settings.quietStart = 21 * 60
        XCTAssertEqual(session.lookAgain(at: later, state: &state, calendar: calendar).status, .quiet(until: date("2026-06-11 08:00")))
    }

    /// Silence without a reason looks broken.
    func testItSaysWhenNothingMoreCanCome() async {
        let city = City()
        city.places = [museum("museum", at: point(north: 60, east: 0)), museum("palace", at: point(north: 0, east: 90))]
        let noon = date("2026-06-10 12:00")
        var state = WalkState()
        state.saved = [favorite("cafe", at: point(north: 5_000, east: 0))]
        for i in 1..<state.settings.frequency.perDay {
            state.memory.remember(WalkRecord(museum("m\(i)", at: center), note: "", at: noon.addingTimeInterval(Double(i - 13) * 900)), key: "m\(i)")
        }
        let twin = City()
        twin.places = city.places
        var before = state
        var session = WalkSession(places: WalkPlaces(source: city))
        var walk = await run(session, in: city, state: &state, from: noon, seconds: 60, gpsRests: false) { _ in center }
        XCTAssertEqual(walk.alerts.count, 1, "the last one of the day")
        XCTAssertEqual(walk.statuses.last, .doneForToday(savedOnly: true), "not when the next alert would be, with the other place right here")
        XCTAssertEqual(city.popularCalls.count, 1)
        walk = await run(WalkSession(places: WalkPlaces(source: twin)), in: twin, state: &before, from: noon, seconds: 60) { _ in center }
        XCTAssertEqual(walk.alerts.count, 1)
        XCTAssertEqual(walk.statuses.last, .doneForToday(savedOnly: true), "it says so along with that alert, because the GPS rests from then on")
        session = WalkSession(places: WalkPlaces(source: city))
        walk = await run(session, in: city, state: &state, from: noon.addingTimeInterval(3_600), seconds: 60) { _ in center }
        XCTAssertEqual(walk.statuses.last, .doneForToday(savedOnly: true))
        XCTAssertTrue(walk.alerts.isEmpty)
        XCTAssertEqual(city.popularCalls.count, 1, "nothing it finds could come up today")

        func status() -> WalkStatus { session.lookAgain(at: noon.addingTimeInterval(3_660), state: &state, calendar: calendar).status }
        state.memory.mute(WalkMutedPlace(id: "cafe", name: "cafe"))
        XCTAssertEqual(status(), .doneForToday(savedOnly: false))
        state.memory.muted = []
        XCTAssertEqual(status(), .doneForToday(savedOnly: true))
        state.memory.lastAlert["cafe"] = noon
        XCTAssertEqual(status(), .doneForToday(savedOnly: false), "they just heard about their only saved place")
        state.memory.lastAlert["cafe"] = nil
        state.settings.favorites = false
        XCTAssertEqual(status(), .doneForToday(savedOnly: false))
        state.settings.popular = false
        state.settings.hot = false
        state.settings.events = false
        XCTAssertEqual(status(), .nothingChosen)
        state.settings.favorites = true
        XCTAssertEqual(status(), .looking, "the limit isn't for saved places")
        state.memory.mute(WalkMutedPlace(id: "cafe", name: "cafe"))
        XCTAssertEqual(status(), .nothingChosen, "their only saved place is muted")
        state.memory.muted = []
        state.saved = []
        XCTAssertEqual(status(), .nothingChosen, "only saved places are on, and there are none")

        // While the day's last lookup is on its way, and on the next walk.
        state = WalkState()
        for _ in 1..<WalkSearchPolicy.perDay { state.countSearch(at: noon, calendar: calendar) }
        session = WalkSession(places: WalkPlaces(source: city))
        for second in [3_600.0, 3_606] {
            let fix = WalkEngine.Fix(point: center, accuracy: 10, date: noon.addingTimeInterval(second))
            XCTAssertEqual(session.receive(fix, state: &state, calendar: calendar)?.status, .looking)
        }
        await session.places.finishLooking()
        XCTAssertEqual(city.popularCalls.count, 2)
        session = WalkSession(places: WalkPlaces(source: city))
        walk = await run(session, in: city, state: &state, from: noon.addingTimeInterval(3_610), seconds: 50) { _ in center }
        XCTAssertEqual(walk.statuses.last, .cannotLookUp(.usedUp))
        XCTAssertEqual(city.popularCalls.count, 2)
        state.settings.popular = false
        XCTAssertEqual(status(), .looking)
    }

    /// The gap between two alerts isn't for saved places, so the line can't say that nothing comes before.
    func testItSaysWhoHasToWait() async throws {
        let city = City()
        city.places = [museum("museum", at: point(north: 60, east: 0)), museum("palace", at: point(north: 0, east: 90))]
        var state = WalkState()
        state.saved = [favorite("cafe", at: point(north: 5_000, east: 0))]
        let session = WalkSession(places: WalkPlaces(source: city)), noon = date("2026-06-10 12:00")
        session.places.saved = state.saved
        let walk = await run(session, in: city, state: &state, from: noon, seconds: 60, gpsRests: false) { _ in center }
        XCTAssertEqual(walk.alerts.map(\.name), ["museum"])
        let next = try XCTUnwrap(walk.alerts.first).date.addingTimeInterval(state.settings.frequency.gap)
        XCTAssertEqual(walk.statuses.last, .waiting(until: next, savedOnly: true))

        func status() -> WalkStatus { session.lookAgain(at: noon.addingTimeInterval(65), state: &state, calendar: calendar).status }
        state.memory.lastAlert["cafe"] = noon
        XCTAssertEqual(status(), .waiting(until: next, savedOnly: false), "their only saved place was news a moment ago")
        state.memory.lastAlert["cafe"] = nil
        state.settings.favorites = false
        XCTAssertEqual(status(), .waiting(until: next, savedOnly: false))
        state.settings.favorites = true
        state.saved = [favorite("bakery", at: point(north: 0, east: 20))]
        session.places.saved = state.saved
        XCTAssertEqual(status(), .waiting(until: walk.alerts[0].date.addingTimeInterval(WalkSettings.favoriteGap), savedOnly: false),
                       "right here, but another alert came a moment ago")
    }

    func testQuietHoursAreQuietUnlessYouStartAWalkInThem() async {
        let city = City()
        let cafe = favorite("cafe", at: point(north: 500, east: 0))
        let walkUp: (Int) -> GeoPoint = { self.point(north: Double($0) * 1.3, east: 0) }

        // On since the evening: at 10 PM it goes quiet, without lookups or GPS.
        var state = WalkState()
        state.saved = [cafe]
        state.start(at: date("2026-06-10 20:00"), calendar: calendar)
        var session = WalkSession(places: WalkPlaces(source: city))
        session.places.saved = state.saved
        let night = await run(session, in: city, state: &state, from: date("2026-06-10 23:00"), seconds: 1_200, position: walkUp)
        XCTAssertTrue(night.alerts.isEmpty)
        XCTAssertTrue(city.popularCalls.isEmpty)
        XCTAssertEqual(night.statuses, [.quiet(until: date("2026-06-11 08:00"))])
        XCTAssertLessThan(night.gpsSeconds, 10)

        // Turned on at 11 PM: that's asking for alerts now. The next evening is quiet again.
        state = WalkState()
        state.saved = [cafe]
        state.start(at: date("2026-06-10 23:00"), calendar: calendar)
        session = WalkSession(places: WalkPlaces(source: city))
        session.places.saved = state.saved
        let stroll = await run(session, in: city, state: &state, from: date("2026-06-10 23:00"), seconds: 1_200, position: walkUp)
        XCTAssertEqual(stroll.alerts.map(\.name), ["cafe"])
        XCTAssertNil(state.quietUntil(date("2026-06-11 07:59"), calendar: calendar))
        XCTAssertNotNil(state.quietUntil(date("2026-06-11 22:00"), calendar: calendar))
    }

    func testPauseStopsEverythingAndThenItCarriesOn() async {
        let city = City()
        var state = WalkState()
        state.saved = [favorite("early", at: point(north: 700, east: 0)), favorite("late", at: point(north: 4_000, east: 0))]
        let begin = date("2026-06-10 11:00")
        state.start(at: begin, calendar: calendar)
        state.pausedUntil = begin.addingTimeInterval(1_800)
        let session = WalkSession(places: WalkPlaces(source: city))
        session.places.saved = state.saved
        let walk = await run(session, in: city, state: &state, from: begin, seconds: 3_600) { self.point(north: Double($0) * 1.3, east: 0) }
        XCTAssertEqual(walk.alerts.map(\.name), ["late"])
        XCTAssertEqual(walk.statuses.first, .paused(until: begin.addingTimeInterval(1_800)))
        XCTAssertNil(state.pausedUntil)
    }

    /// Pause and "Resume now" within seconds, with a bad signal. The line may not go on about the pause.
    func testTheLineIsRightAfterAPauseWithABadSignal() async {
        let session = WalkSession(places: WalkPlaces(source: City())), begin = date("2026-06-10 11:00"), end = begin.addingTimeInterval(3_600)
        var state = WalkState()
        _ = await run(session, in: City(), state: &state, from: begin, seconds: 5, signal: { _ in 120 }) { _ in center }
        state.pause(until: end, at: begin.addingTimeInterval(5))
        XCTAssertEqual(session.lookAgain(at: begin.addingTimeInterval(5), state: &state, calendar: calendar).status, .paused(until: end))
        state.pause(until: nil, at: begin.addingTimeInterval(10))
        XCTAssertEqual(session.lookAgain(at: begin.addingTimeInterval(10), state: &state, calendar: calendar).status, .looking)
        let indoors = await run(session, in: City(), state: &state, from: begin.addingTimeInterval(10), seconds: 60, signal: { _ in 120 }) { _ in center }
        XCTAssertEqual(indoors.statuses, [.looking, .weakSignal])
    }

    /// Someone corrects the clock during a walk. Nothing may wait until it has caught up.
    func testSettingTheClockBackStopsNothing() async {
        let city = City(), noon = date("2026-06-10 12:00")
        city.places = [museum("museum", at: point(north: 500, east: 0))]
        var state = WalkState()
        state.saved = [favorite("cafe", at: point(north: 1_000, east: 0))]
        let session = WalkSession(places: WalkPlaces(source: city))
        session.places.saved = state.saved
        // Just off the bus.
        _ = await run(session, in: city, state: &state, from: noon, seconds: 220, speed: { $0 < 120 ? 10 : 1.3 }) {
            self.point(north: $0 < 120 ? Double($0 - 120) * 10 : 0, east: max(0, Double($0) - 120) * 1.3 - 130)
        }
        XCTAssertEqual(city.popularCalls.count, 1)
        let walk = await run(session, in: city, state: &state, from: noon.addingTimeInterval(-86_400), seconds: 900, speed: { _ in 1.3 }) {
            self.point(north: Double($0) * 1.3, east: 0)
        }
        XCTAssertEqual(walk.alerts.map(\.name), ["museum", "cafe"])
    }

    /// The GPS has to be back on in time for them too.
    func testARunnerHearsAboutAFavorite() async {
        var state = WalkState()
        state.settings.distance = .near
        state.saved = [favorite("cafe", at: point(north: 2_000, east: 0))]
        let session = WalkSession(places: WalkPlaces(source: City())), begin = date("2026-06-10 11:00")
        session.places.saved = state.saved
        let run = await run(session, in: City(), state: &state, from: begin, seconds: 700, speed: { _ in 3.5 }) { self.point(north: Double($0) * 3.5, east: 0) }
        XCTAssertEqual(run.alerts.map(\.name), ["cafe"])
        XCTAssertEqual(run.alerts.first?.date.timeIntervalSince(begin) ?? 0, 543, accuracy: 15, "100 m before it")
    }

    func testARideMakesNoLookupsAndHardlyUsesTheGPS() async {
        var dice = Dice(state: 3)
        let city = bigCity(&dice)
        var state = WalkState()
        let session = WalkSession(places: WalkPlaces(source: city))
        let ride = await run(session, in: city, state: &state, from: date("2026-06-10 11:00"), seconds: 1_200, speed: { _ in 9 }) {
            self.point(north: -5_000 + Double($0) * 9, east: 0)
        }
        XCTAssertTrue(ride.alerts.isEmpty)
        XCTAssertTrue(city.popularCalls.isEmpty, "a lookup would be out of date before anyone could stop")
        XCTAssertLessThan(ride.gpsShare, 0.3)
    }

    /// Someone comes out of the subway after minutes without a position. The first one there only says that they came
    /// fast. It may still be a train that goes on, so the GPS stays on to find out soon. At first it often isn't
    /// exact, and where the ride ended mustn't come along with them while it gets better.
    func testComingOutOfTheSubway() async {
        let exact: (Int) -> Double = { _ in 10 }, better: (Int) -> Double = { 8 + 57 * exp(-Double($0) / 20) + sin(Double($0) / 5) }
        for (tunnel, signal) in [(100, exact), (420, exact), (420, better)] {
            var state = WalkState()
            state.saved = [favorite("cafe", at: point(north: 3_100, east: 0))]
            let session = WalkSession(places: WalkPlaces(source: City())), begin = date("2026-06-10 11:00")
            session.places.saved = state.saved
            _ = await run(session, in: City(), state: &state, from: begin, seconds: 60, speed: { _ in 1.3 }) { _ in center }
            let out = begin.addingTimeInterval(Double(60 + tunnel))
            let exit = await run(session, in: City(), state: &state, from: out, seconds: 200, signal: signal, speed: { $0 < 6 ? nil : 1.3 }) {
                self.point(north: 3_000 + Double($0) * 1.3, east: 0)
            }
            XCTAssertEqual(exit.alerts.map(\.name), ["cafe"])
            XCTAssertEqual(exit.alerts.first?.date.timeIntervalSince(out) ?? 0, 70, accuracy: 10, "after \(tunnel) s, right where the café is")
        }
    }

    /// A ride that goes on after a tunnel. Many trains have windows that no GPS comes through, so there's no speed.
    func testTheGPSRestsOnARideThatGoesOn() async {
        for speed in [9, nil] as [Double?] {
            var state = WalkState()
            let session = WalkSession(places: WalkPlaces(source: City())), begin = date("2026-06-10 11:00")
            _ = await run(session, in: City(), state: &state, from: begin, seconds: 60) { _ in center }
            let ride = await run(session, in: City(), state: &state, from: begin.addingTimeInterval(180), seconds: 1_200, speed: { $0 < 6 ? nil : speed }) {
                self.point(north: 2_000 + Double($0) * 9, east: 0)
            }
            XCTAssertLessThan(ride.gpsShare, 0.3, speed == nil ? "without a speed" : "")
        }
    }

    /// 45 seconds at every red light, past sights all the way, and then on foot.
    func testATaxiInTrafficIsNotAWalk() async {
        var dice = Dice(state: 9)
        let city = bigCity(&dice)
        var state = WalkState()
        let session = WalkSession(places: WalkPlaces(source: city))
        var path: [(north: Double, speed: Double)] = []
        while path.count < 1_200 {
            for i in 0..<81 { path.append(((path.last?.north ?? -5_000) + (i < 36 ? 11 : 0), i < 36 ? 11 : 0)) }
        }
        let ride = path.count, begin = date("2026-06-10 11:00")
        for _ in 0..<1_200 { path.append((path.last!.north + 1.3, 1.3)) }
        let trip = await run(session, in: city, state: &state, from: begin, seconds: path.count, speed: { path[$0].speed }) {
            self.point(north: path[$0].north, east: 0)
        }
        let gotOff = begin.addingTimeInterval(Double(ride))
        XCTAssertEqual(trip.alerts.filter { $0.date < gotOff }.map(\.name), [])
        XCTAssertEqual(city.popularCalls.filter { $0 < gotOff }, [], "a lookup costs money")
        XCTAssertFalse(trip.alerts.isEmpty, "on foot it goes on")
    }

    /// With alerts while riding too, an hour on the road past nothing mustn't use up the day's lookups.
    func testADriveLeavesLookupsForTheWalkAfterIt() async {
        let city = City()
        var state = WalkState()
        state.settings.onlyWalking = false
        let session = WalkSession(places: WalkPlaces(source: city))
        let drive = await run(session, in: city, state: &state, from: date("2026-06-10 11:00"), seconds: 3_600, speed: { _ in 20 }) {
            self.point(north: Double($0) * 20, east: 0)
        }
        XCTAssertLessThanOrEqual(city.popularCalls.count, 13)
        XCTAssertLessThan(drive.gpsShare, 0.1)
    }

    func testOneWrongPositionIsNotAnArrival() async {
        let city = City()
        var state = WalkState()
        state.saved = [favorite("cafe", at: point(north: 800, east: 0)), favorite("bar", at: point(north: 1_650, east: 0))]
        let session = WalkSession(places: WalkPlaces(source: city))
        session.places.saved = state.saved
        let begin = date("2026-06-10 11:00")
        let walk = await run(session, in: city, state: &state, from: begin, seconds: 700, speed: { _ in 1.3 }, gpsRests: false) { second in
            // Once at the café, and once at the bar, just when the café has come within reach.
            self.point(north: Double(second) * 1.3 + (second == 200 ? 500 : second == 470 ? 1_000 : 0), east: 0)
        }
        XCTAssertEqual(walk.alerts.map(\.name), ["cafe"])
        XCTAssertEqual(walk.alerts.first?.date.timeIntervalSince(begin) ?? 0, 470, accuracy: 6, "when it's really 200 m away")
    }

    /// The first positions after a rest come without a speed. They may be from a bus that just left.
    func testAnAlertWaitsAMomentToKnowHowFastTheyAre() async {
        for (speed, after) in [(9.0, nil), (1.3, 10), (nil, 20)] as [(Double?, Double?)] {
            let city = City()
            var state = WalkState()
            state.saved = [favorite("cafe", at: point(north: 100, east: 0))]
            let session = WalkSession(places: WalkPlaces(source: city)), begin = date("2026-06-10 11:00")
            session.places.saved = state.saved
            let start = await run(session, in: city, state: &state, from: begin, seconds: 60, speed: { $0 < 10 ? nil : speed }, gpsRests: false) {
                self.point(north: Double($0) * (speed ?? 1.3), east: 0)
            }
            XCTAssertEqual(start.alerts.count, after == nil ? 0 : 1, "at \(speed ?? 0) m/s")
            if let after { XCTAssertEqual(start.alerts.first?.date.timeIntervalSince(begin) ?? 0, after, accuracy: 4) }
        }
    }

    func testSavingAPlaceRightHereIsNotNewsUntilTheNextTime() async {
        let city = City()
        var state = WalkState()
        let session = WalkSession(places: WalkPlaces(source: city))
        let begin = date("2026-06-10 11:00")
        _ = await run(session, in: city, state: &state, from: begin, seconds: 60) { _ in center }
        save([favorite("here", at: point(north: 150, east: 0)), favorite("ahead", at: point(north: 0, east: 500))], in: session, &state,
             at: begin, near: exact(center, at: begin))
        // Stays a minute, walks 500 m to the east and comes back.
        let walk = await run(session, in: city, state: &state, from: begin.addingTimeInterval(60), seconds: 900) { second in
            self.point(north: 0, east: max(0, 500 - abs(Double(second) - 445) * 1.3))
        }
        XCTAssertEqual(walk.alerts.map(\.name), ["ahead", "here"])
        XCTAssertGreaterThan(walk.alerts.last?.date ?? begin, begin.addingTimeInterval(505), "on the way back")

        // One 190 m away stays quiet too, although positions that jump are now and then farther from it, or closer.
        let edge = favorite("edge", at: point(north: -190, east: 0))
        for (i, (jump, accuracy)) in [(45.0, 10.0), (65, 35), (-23, 10), (-65, 35)].enumerated() {
            save([edge], in: session, &state, at: begin, near: exact(center, at: begin))
            let stay = await run(session, in: city, state: &state, from: begin.addingTimeInterval(1_000 + Double(i) * 400), seconds: 300,
                                 signal: { _ in accuracy }, speed: { _ in 0 }, gpsRests: false) { second in
                self.point(north: second % 7 == 0 ? jump : 0, east: 0)
            }
            XCTAssertEqual(stay.alerts, [], "\(jump) m")
        }
        // Nor is it news to someone who takes a side street and comes only a few meters closer.
        save([edge], in: session, &state, at: begin.addingTimeInterval(3_000), near: exact(center, at: begin.addingTimeInterval(3_000)))
        let past = await run(session, in: city, state: &state, from: begin.addingTimeInterval(3_000), seconds: 200, gpsRests: false) { second in
            self.point(north: -0.2 * Double(min(second, 100)), east: 0.7 * Double(min(second, 100)))
        }
        XCTAssertEqual(past.alerts, [])
    }

    /// But when they walk there, they hear about it, also if they saved it before the walk began.
    func testAPlaceJustSavedIsNewsOnTheWayThere() async {
        for isSavedBefore in [false, true] {
            let session = WalkSession(places: WalkPlaces(source: City())), begin = date("2026-06-10 11:00")
            var state = WalkState()
            (state.settings.popular, state.settings.hot, state.settings.events) = (false, false, false)   // so only these two keep the GPS from resting
            save([favorite("bar", at: point(north: 170, east: 0)), favorite("door", at: point(north: 10, east: 0))], in: session, &state,
                 at: begin, near: exact(center, at: begin))
            if isSavedBefore { session.reset() }
            // Stays ten minutes, walks 400 m to the north and comes back.
            let walk = await run(session, in: City(), state: &state, from: begin, seconds: 1_250) { second in
                self.point(north: 400 - min(400, abs(Double(second) - 908) * 1.3), east: 0)
            }
            let times = walk.alerts.map { $0.date.timeIntervalSince(begin) }
            XCTAssertEqual(walk.alerts.map(\.name), ["bar", "door"])
            XCTAssertEqual(times.first ?? 0, 650, accuracy: 50, "not while they're still where they saved it, but on the way")
            XCTAssertGreaterThan(times.last ?? 0, 1_050, "the one next door when they come back")
        }
    }

    /// The first position after a place was saved is often a rough one. The exact ones after it mustn't look like
    /// steps toward the place, but real steps have to.
    func testTheFirstPositionAfterSavingAPlaceIsRough() async {
        for isSavedBefore in [false, true] {
            let session = WalkSession(places: WalkPlaces(source: City())), begin = date("2026-06-10 11:00")
            var state = WalkState()
            save([favorite("bar", at: point(north: 100, east: 0))], in: session, &state, at: begin, near: exact(center, at: begin))
            if isSavedBefore { session.reset() }
            let stay = await run(session, in: City(), state: &state, from: begin, seconds: 600,
                                 signal: { $0 < 8 ? 40 : 8 }, gpsRests: false) { second in
                self.point(north: second < 8 ? -30 : 0, east: 0)
            }
            XCTAssertEqual(stay.alerts, [], "they never left the room")
            let steps = await run(session, in: City(), state: &state, from: begin.addingTimeInterval(600), seconds: 90,
                                  signal: { _ in 8 }, gpsRests: false) { second in
                self.point(north: min(45, Double(second)), east: 0)
            }
            XCTAssertEqual(steps.alerts.map(\.name), ["bar"])
        }
    }

    /// While someone sits, positions often come from Wi-Fi. By those they still seem to be where they saved a place
    /// when they're already past it, so the GPS has to find out.
    func testWalkingToAPlaceJustSavedWithRoughPositions() async {
        for (wifi, north, slow) in [(35.0, 150.0, 4), (50, 150, 4), (65, 150, 4), (65, 250, 4), (65, 150, 12)] {
            let session = WalkSession(places: WalkPlaces(source: City())), begin = date("2026-06-10 11:00")
            var state = WalkState()
            save([favorite("bar", at: point(north: north, east: 0))], in: session, &state, at: begin, near: exact(center, at: begin))
            let stay = await run(session, in: City(), state: &state, from: begin, seconds: 1_200, wifi: wifi, slow: slow, speed: { _ in 0 }) { _ in center }
            XCTAssertEqual(stay.alerts, [])
            XCTAssertLessThan(stay.gpsShare, slow == 4 ? 0.25 : 0.35)
            let walk = await run(session, in: City(), state: &state, from: begin.addingTimeInterval(1_200), seconds: 300, wifi: wifi, slow: slow, speed: { _ in 1.3 }) {
                self.point(north: Double($0) * 1.3, east: 0)
            }
            XCTAssertEqual(walk.alerts.map(\.name), ["bar"])
            let walked = (walk.alerts.first?.date.timeIntervalSince(begin) ?? 0) - 1_200
            XCTAssertLessThan(walked * 1.3, slow == 4 ? 90 : 110, "in time, ±\(wifi) m, after \(slow) rough ones")
            // Once they've heard about it there's nothing left to find out, at a table 60 m from the bar or in it.
            for (i, away) in [60.0, 0].enumerated() {
                let table = await run(session, in: City(), state: &state, from: begin.addingTimeInterval(1_500 + 1_200 * Double(i)), seconds: 1_200,
                                      wifi: wifi, slow: slow, speed: { _ in 0 }) { _ in self.point(north: north + away, east: 0) }
                XCTAssertEqual(table.alerts, [])
                XCTAssertLessThan(table.gpsShare, 0.05)
            }
        }
        // Where there's never a better one, it stops trying after 15 seconds each time.
        let session = WalkSession(places: WalkPlaces(source: City())), begin = date("2026-06-10 11:00")
        var state = WalkState()
        save([favorite("bar", at: point(north: 150, east: 0))], in: session, &state, at: begin, near: exact(center, at: begin))
        let cellar = await run(session, in: City(), state: &state, from: begin, seconds: 1_800, signal: { _ in 60 }, wifi: 60) { _ in center }
        XCTAssertEqual(cellar.alerts, [])
        XCTAssertLessThan(cellar.gpsShare, 0.4)
    }

    /// Often there's nothing to find out: about the place they sit in, others farther away, or with Wi-Fi that is exact
    /// to 20 m. Nor at lunch on the other side of the hotel, when the place only comes up right next to it.
    func testTheGPSRestsWhereThereIsNothingToFindOut() async {
        /// How exact Wi-Fi is, meters from the hotel to the place they save there, and meters from the hotel to where they sit.
        for (wifi, north, sits) in [(35.0, 10.0, 0.0), (65, 10, 0), (20, 150, 0), (65, 40, -190)] {
            let session = WalkSession(places: WalkPlaces(source: City())), begin = date("2026-06-10 11:00")
            var state = WalkState()
            state.saved = [favorite("tower", at: point(north: sits, east: 300))]
            save([favorite("cafe", at: point(north: north, east: 0))], in: session, &state, at: begin, near: exact(center, at: begin))
            let way = Int(-sits / 1.3)
            _ = await run(session, in: City(), state: &state, from: begin, seconds: 60 + way, wifi: wifi, speed: { $0 < 60 ? 0 : 1.3 }) {
                self.point(north: -1.3 * Double(max(0, $0 - 60)), east: 0)
            }
            let stay = await run(session, in: City(), state: &state, from: begin.addingTimeInterval(Double(60 + way)), seconds: 3_600, wifi: wifi, speed: { _ in 0 }) { _ in
                self.point(north: sits, east: 0)
            }
            XCTAssertEqual(stay.alerts, [])
            XCTAssertNotNil(state.memory.justSaved["cafe"], "it's still known from there")
            XCTAssertLessThan(stay.gpsShare, 0.02, "±\(wifi) m, \(north) m away")
        }
    }

    /// The same in a museum they came to by taxi. They saved it last week, and its pin is in the middle of it. Now they also
    /// save its shop, which is right beside them.
    func testTheGPSRestsInAMuseumTheyCameToByCar() async {
        let session = WalkSession(places: WalkPlaces(source: City())), ride = 600
        var state = WalkState()
        state.saved = [favorite("museum", at: point(north: 0, east: 60))]
        session.places.saved = state.saved
        let begin = date("2026-06-10 11:00")
        _ = await run(session, in: City(), state: &state, from: begin, seconds: ride + 600, wifi: 40, speed: { $0 < ride ? 10 : 0 }) {
            self.point(north: min(0, Double($0 - ride) * 10), east: 0)
        }
        let saved = begin.addingTimeInterval(1_200)
        save([favorite("shop", at: point(north: 10, east: 0))], in: session, &state, at: saved, near: exact(center, at: saved))
        let visit = await run(session, in: City(), state: &state, from: saved, seconds: 3_600, wifi: 40, speed: { _ in 0 }) { _ in center }
        XCTAssertEqual(visit.alerts, [])
        XCTAssertLessThan(visit.gpsShare, 0.02)
    }

    /// The spot where they saved a place gets more exact with the positions there, but it doesn't come along when they
    /// walk away meanwhile.
    func testTheSpotTheyKnowAPlaceFrom() async {
        let begin = date("2026-06-10 11:00"), rough = WalkEngine.Fix(point: center, accuracy: 60, speed: nil, date: begin)
        func metersWalked(from seen: WalkEngine.Fix?, stands: Int, _ signal: @escaping (Int) -> Double) async -> Double {
            let session = WalkSession(places: WalkPlaces(source: City()))
            var state = WalkState()
            save([favorite("bar", at: point(north: 200, east: 0))], in: session, &state, at: begin, near: seen)
            func walked(_ second: Double) -> Double { max(0, second - Double(stands)) * 1.3 }
            let walk = await run(session, in: City(), state: &state, from: begin, seconds: stands + 180, signal: signal,
                                 speed: { $0 < stands ? 0 : 1.3 }, gpsRests: false) { self.point(north: walked(Double($0)), east: 0) }
            return walk.alerts.first.map { walked($0.date.timeIntervalSince(begin)) } ?? .infinity
        }
        let stood = await metersWalked(from: rough, stands: 30) { _ in 8 }, left = await metersWalked(from: nil, stands: 0) { max(8, 30 - Double($0) / 4) }
        XCTAssertLessThan(stood, 60, "a quarter of the way")
        XCTAssertLessThan(left, 95)
    }

    /// If iOS closes the app before the walk begins, only places they may have been close to when they saved them matter.
    func testWhatMayHaveBeenSavedNearby() {
        let session = WalkSession(places: WalkPlaces(source: City())), now = date("2026-06-10 11:00")
        func isNearby(_ north: Double, alertsWithin meters: Double = 200, seen: Double?) -> Bool {
            session.justSaved(["bar"], at: now, near: seen.map { exact(center, at: now.addingTimeInterval(-$0)) })
            return session.mayHaveSavedNearby(favorite("bar", at: point(north: north, east: 0)), within: meters)
        }
        XCTAssertTrue(isNearby(290, seen: 5))
        XCTAssertFalse(isNearby(310, seen: 5))
        XCTAssertTrue(isNearby(440, alertsWithin: 400, seen: 5))
        XCTAssertFalse(isNearby(460, alertsWithin: 400, seen: 5))
        XCTAssertTrue(isNearby(700, seen: 600), "ten minutes on foot")
        XCTAssertFalse(isNearby(750, seen: 600))
        XCTAssertTrue(isNearby(20_000, seen: 41 * 60), "by now they can be anywhere")
        XCTAssertTrue(isNearby(20_000, seen: nil))
    }

    /// What is kept in case iOS closes the app goes once they've been away from the place. Then it's news on the way back.
    func testAPlaceTheyHaveBeenAwayFromIsNotKept() async {
        let session = WalkSession(places: WalkPlaces(source: City())), begin = date("2026-06-10 11:00")
        var state = WalkState()
        save([favorite("cafe", at: point(north: 100, east: 0))], in: session, &state, at: begin, near: exact(center, at: begin))
        for minutes in [0.0, 2] {
            _ = await run(session, in: City(), state: &state, from: begin.addingTimeInterval(60 * minutes), seconds: 60) { _ in center }
            XCTAssertEqual(state.memory.justSaved, ["cafe": begin])
            session.reset()   // the next walk begins at the same spot
        }
        _ = await run(session, in: City(), state: &state, from: begin.addingTimeInterval(1_200), seconds: 60) { _ in center }
        _ = await run(session, in: City(), state: &state, from: begin.addingTimeInterval(1_260), seconds: 60) { _ in self.point(north: -600, east: 0) }
        XCTAssertEqual(state.memory.justSaved, [:])
    }

    /// They save places over breakfast and go up to their room, which is closer to one of them. Half an hour later they
    /// walk there.
    func testGoingUpToTheirRoomIsNotTheWayThere() async {
        let session = WalkSession(places: WalkPlaces(source: City())), begin = date("2026-06-10 08:30")
        var state = WalkState()
        save([favorite("bar", at: point(north: 190, east: 0))], in: session, &state, at: begin, near: exact(center, at: begin))
        let morning = await run(session, in: City(), state: &state, from: begin, seconds: 1_800, speed: { (300..<356).contains($0) ? 0.8 : 0 }, gpsRests: false) {
            self.point(north: min(45, max(0, Double($0 - 300)) * 0.8), east: 0)
        }
        XCTAssertEqual(morning.alerts, [])
        let walk = await run(session, in: City(), state: &state, from: begin.addingTimeInterval(1_800), seconds: 120, speed: { _ in 1.3 }) {
            self.point(north: 45 + Double($0) * 1.3, east: 0)
        }
        XCTAssertEqual(walk.alerts.map(\.name), ["bar"])
        XCTAssertLessThan(walk.alerts.first?.date.timeIntervalSince(begin) ?? .infinity, 1_860, "in time")
    }

    /// An evening at home, near a place they just saved. Now and then a position is off, first away from it and then
    /// toward it.
    func testPositionsThatWanderAtHomeAreNotAWalk() async {
        for speed in [nil, 0] as [Double?] {
            for (north, away, toward) in [(230.0, -40.0, 50.0), (140, -115, 30)] {
                let session = WalkSession(places: WalkPlaces(source: City())), begin = date("2026-06-10 20:00")
                var state = WalkState()
                save([favorite("bar", at: point(north: north, east: 0))], in: session, &state, at: begin, near: exact(center, at: begin))
                let evening = await run(session, in: City(), state: &state, from: begin, seconds: 1_800, speed: { _ in speed }, gpsRests: false) {
                    self.point(north: $0 % 300 < 240 ? 0 : $0 % 300 < 250 ? away : $0 % 300 < 270 ? toward : 0, east: 0)
                }
                XCTAssertEqual(evening.alerts, [], "\(north) m away")
            }
        }
    }

    /// Someone hears nothing on the way to the place they just saved, because the positions are too rough. After dinner
    /// there it isn't news anymore, but the one down the street that they saved with it is.
    func testAPlaceTheyWalkedToIsNotNewsWhenTheyLeave() async {
        let session = WalkSession(places: WalkPlaces(source: City())), begin = date("2026-06-10 19:00"), leaves = 3_600
        var state = WalkState()
        save([favorite("restaurant", at: point(north: 100, east: 0)), favorite("bar", at: point(north: 40, east: 170))], in: session, &state,
             at: begin, near: exact(center, at: begin))
        let evening = await run(session, in: City(), state: &state, from: begin, seconds: leaves + 300, signal: { $0 < 400 ? 65 : 9 }, wifi: 65,
                                speed: { $0 < 300 ? nil : $0 < leaves ? 0 : 1.3 }) { second in
            self.point(north: min(105, max(0, Double(second - 200)) * 1.3), east: max(0, Double(second - leaves)) * 1.3)
        }
        XCTAssertEqual(evening.alerts.map(\.name), ["bar"])
        XCTAssertGreaterThan(evening.alerts.first?.date ?? begin, begin.addingTimeInterval(Double(leaves)))
    }

    /// They save the restaurant at its table, and then all positions are 35 m off until they leave. Where they know it
    /// from is still where they saved it, so it isn't news outside.
    func testATableThatSeemsFartherAwayChangesNothing() async {
        let session = WalkSession(places: WalkPlaces(source: City())), begin = date("2026-06-10 19:00"), leaves = 1_200
        var state = WalkState()
        save([favorite("restaurant", at: point(north: 10, east: 0))], in: session, &state, at: begin, near: exact(center, at: begin))
        let evening = await run(session, in: City(), state: &state, from: begin, seconds: leaves + 200, signal: { _ in 9 }, speed: { $0 < leaves ? 0 : 1.3 }, gpsRests: false) {
            self.point(north: (60..<leaves).contains($0) ? -35 : Double(max(0, $0 - leaves)) * 1.3, east: 0)
        }
        XCTAssertEqual(evening.alerts, [])
    }

    /// They get out of a taxi, save a place 120 m from there, and walk to it a few minutes later. Trains and buses can stand
    /// that long, so the GPS mostly rests then, but not next to a place that may come up any moment.
    func testWalkingToAPlaceJustSavedSoonAfterARide() async {
        let session = WalkSession(places: WalkPlaces(source: City())), begin = date("2026-06-10 11:00"), ride = 300, leaves = 660
        var state = WalkState()
        _ = await run(session, in: City(), state: &state, from: begin, seconds: ride + 30, wifi: 65, speed: { $0 < ride ? 10 : 0 }) {
            self.point(north: 0, east: min(0, Double($0 - ride) * 10))
        }
        let saved = begin.addingTimeInterval(Double(ride + 30))
        save([favorite("bar", at: point(north: 120, east: 0))], in: session, &state, at: saved, near: exact(center, at: saved))
        let walk = await run(session, in: City(), state: &state, from: saved, seconds: leaves + 200, wifi: 65, speed: { $0 < leaves - ride - 30 ? 0 : 1.3 }) {
            self.point(north: max(0, Double($0 - (leaves - ride - 30))) * 1.3, east: 0)
        }
        XCTAssertEqual(walk.alerts.map(\.name), ["bar"])
        XCTAssertLessThan(walk.alerts.first?.date.timeIntervalSince(begin) ?? .infinity, Double(leaves) + 85, "before they're there")
    }

    /// They came to their hotel by taxi and save a place at its door. Their room is closer to it, but that isn't where they
    /// know it from.
    func testAPlaceSavedAtTheDoorOfTheirHotel() async {
        let session = WalkSession(places: WalkPlaces(source: City())), begin = date("2026-06-10 15:00"), leaves = 1_000
        var state = WalkState()
        _ = await run(session, in: City(), state: &state, from: begin, seconds: 310, speed: { $0 < 300 ? 10 : 0 }) {
            self.point(north: 0, east: Double(min(0, $0 - 300)) * 10)
        }
        let saved = begin.addingTimeInterval(310)
        save([favorite("bar", at: point(north: 110, east: 0))], in: session, &state, at: saved, near: exact(center, at: saved))
        let walk = await run(session, in: City(), state: &state, from: saved, seconds: leaves + 60, speed: { (45..<leaves).contains($0) ? 0 : 1 }, gpsRests: false) {
            self.point(north: Double(min($0, 45) + max(0, $0 - leaves)), east: 0)
        }
        XCTAssertEqual(walk.alerts.map(\.name), ["bar"])
        XCTAssertEqual(walk.alerts.first?.date.timeIntervalSince(saved) ?? 0, Double(leaves), accuracy: 12, "at once when they leave")
    }

    /// They save a place at the hotel and pause. When that ends they're sitting in it, just leaving, or still on their way.
    func testAPauseThatEndsAtThePlaceOrOnTheWayThere() async {
        /// Meters they have to go, seconds they still sit there, what the phone then says about their speed, and how many
        /// rough positions come first.
        typealias Case = (before: Double, sits: Int, speed: Double?, slow: Int)
        for (before, sits, speed, slow) in [(0, 240, 0, 4), (0, 240, 0, 20), (0, 240, nil, 4), (0, 0, nil, 4),
                                            (40, 0, nil, 4), (40, 0, nil, 8), (100, 0, nil, 4)] as [Case] {
            let session = WalkSession(places: WalkPlaces(source: City())), begin = date("2026-06-10 11:00"), over = begin.addingTimeInterval(3_600)
            var state = WalkState()
            save([favorite("cafe", at: point(north: 130, east: 0))], in: session, &state, at: begin, near: exact(center, at: begin))
            _ = await run(session, in: City(), state: &state, from: begin, seconds: 60, speed: { _ in 0 }) { _ in center }
            state.pause(until: over, at: begin.addingTimeInterval(60))
            _ = await run(session, in: City(), state: &state, from: begin.addingTimeInterval(60), seconds: 60) { _ in center }
            let next = await run(session, in: City(), state: &state, from: over, seconds: sits + 260, wifi: 35, slow: slow,
                                 speed: { $0 < sits ? speed : 1.3 }) {
                self.point(north: 130 - before + Double(max(0, $0 - sits)) * 1.3, east: 0)
            }
            XCTAssertEqual(next.alerts.map(\.name), before == 0 ? [] : ["cafe"], "\(before) m before it, \(sits) s in it, \(slow) rough ones")
            XCTAssertLessThan(next.alerts.first?.date.timeIntervalSince(over) ?? 0, 30, "in time")
        }
    }

    /// They save a place at the hotel, and turn Walk mode on later: still there, on the way, or when they've been to the
    /// place already. The app only sees where they are when they turn it on.
    func testTurnedOnAfterSavingAPlaceAtTheHotel() async {
        /// Meters from the hotel to the place, meters before it where they turn Walk mode on, minutes after they saved it,
        /// and how many seconds old the last exact position was then. With an old one, they may have saved it anywhere close by.
        typealias Case = (far: Double, before: Double, minutes: Double, ages: [Double], isNews: Bool)
        let near: [Case] = [(150, 150, 5, [3, 60], false), (250, 100, 3, [3], true), (250, 40, 8.5, [3], true), (250, 100, 60, [3], true),
                            (250, 0, 45, [3, 60], false), (250, -60, 45, [3, 60], false), (90, 0, 30, [3, 60], false), (75, 0, 1, [60], false)]
        // The same with alerts for places 400 m away. Saved farther than 300 m from there, it's news even an hour later.
        // Saved at the table, it isn't on the way back to the hotel.
        let far: [Case] = [(350, 350, 5, [3, 60], false), (350, 50, 5, [3], true), (450, 50, 60, [3], true),
                           (0, -340, 5, [3, 60], false), (0, -340, 60, [3, 60], false)]
        for (distance, cases) in [(WalkSettings.Distance.medium, near), (.far, far)] {
            for c in cases {
                for accuracy in [12.0, 30] {
                    for age in c.ages {
                        let session = WalkSession(places: WalkPlaces(source: City())), begin = date("2026-06-10 11:00")
                        var state = WalkState()
                        state.settings.distance = distance
                        save([favorite("bar", at: point(north: c.far, east: 10))], in: session, &state, at: begin,
                             near: exact(center, at: begin.addingTimeInterval(-age)))
                        // The GPS gets more exact bit by bit. They walk on, unless they're still at the hotel.
                        let speed = c.before == c.far ? 0 : 1.3
                        let walk = await run(session, in: City(), state: &state, from: begin.addingTimeInterval(60 * c.minutes), seconds: 150,
                                             signal: { max(8, accuracy - Double($0) / 2) }, speed: { _ in speed }, gpsRests: false) {
                            self.point(north: c.far - c.before + Double($0) * speed, east: 0)
                        }
                        XCTAssertEqual(walk.alerts.map(\.name), c.isNews ? ["bar"] : [],
                                       "\(c.far) m away, on \(c.before) m before it, \(c.minutes) min later, ±\(accuracy) m, \(age) s")
                    }
                }
            }
        }
    }

    /// The pause ends while they're still at the hotel, and they set out later. The phone doesn't always know how fast
    /// they are.
    func testAPauseThatEndsBeforeTheyLeave() async {
        for speed in [1.3, nil] {
            let session = WalkSession(places: WalkPlaces(source: City())), begin = date("2026-06-10 11:00"), over = begin.addingTimeInterval(3_600)
            var state = WalkState()
            save([favorite("cafe", at: point(north: 130, east: 0))], in: session, &state, at: begin, near: exact(center, at: begin))
            state.pause(until: over, at: begin)
            let walk = await run(session, in: City(), state: &state, from: begin, seconds: 3_800, speed: { $0 < 3_660 ? 0 : speed }) {
                self.point(north: Double(max(0, $0 - 3_660)) * 1.3, east: 0)
            }
            XCTAssertEqual(walk.alerts.map(\.name), ["cafe"])
            XCTAssertEqual(walk.alerts.first?.date.timeIntervalSince(over) ?? 0, 100, accuracy: 15, "on the way, in time")
        }
    }

    /// The pause ends on a bus that stands at a red light, right beside a museum they saved last week. Rough positions
    /// along the way, still near the place they just saved, say that it's a ride.
    func testAPauseThatEndsOnABus() async {
        let session = WalkSession(places: WalkPlaces(source: City())), begin = date("2026-06-10 11:00"), leaves = 1_700, stands = 1_790
        var state = WalkState()
        state.settings.distance = .far
        state.saved = [favorite("museum", at: point(north: 850, east: 0))]
        save([favorite("bar", at: point(north: 380, east: 0))], in: session, &state, at: begin, near: exact(center, at: begin))
        func north(_ second: Int) -> Double { Double(min(stands, max(leaves, second)) - leaves) * 9 }
        _ = await run(session, in: City(), state: &state, from: begin, seconds: 60, speed: { _ in 0 }) { _ in center }
        state.pause(until: begin.addingTimeInterval(1_800), at: begin.addingTimeInterval(60))
        let bus = await run(session, in: City(), state: &state, from: begin.addingTimeInterval(60), seconds: 1_800, wifi: 65,
                            speed: { $0 + 60 < stands ? 9 : 0 }) { self.point(north: north($0 + 60), east: 0) }
        XCTAssertEqual(bus.alerts, [])
    }

    /// They have lunch in a place that they saved at its table, or came to by taxi, and pause. When that ends they're
    /// standing in front of a shop nearby. A museum around the corner is news, but the restaurant isn't when they walk back
    /// past it.
    func testAPauseThatEndsAfterLunch() async {
        for byTaxi in [false, true] {
            let session = WalkSession(places: WalkPlaces(source: City())), begin = date("2026-06-10 12:00"), over = begin.addingTimeInterval(3_600)
            let restaurant = favorite("restaurant", at: point(north: 10, east: 0)), museum = favorite("museum", at: point(north: 230, east: 0))
            var state = WalkState()
            state.saved = [museum, restaurant]
            session.places.saved = state.saved
            if !byTaxi {
                save([restaurant], in: session, &state, at: begin, near: exact(center, at: begin))
            }
            let lunch = await run(session, in: City(), state: &state, from: begin, seconds: 720, speed: { byTaxi && $0 < 300 ? 10 : 0 }) {
                self.point(north: 0, east: byTaxi ? Double(min(0, $0 - 300)) * 10 : 0)
            }
            state.pause(until: over, at: begin.addingTimeInterval(720))
            _ = await run(session, in: City(), state: &state, from: begin.addingTimeInterval(720), seconds: 60) { _ in center }
            let shops = await run(session, in: City(), state: &state, from: over, seconds: 400, speed: { $0 < 60 ? 0 : 1.3 }) {
                self.point(north: 130 - Double(max(0, $0 - 60)) * 1.3, east: 0)
            }
            XCTAssertEqual((lunch.alerts + shops.alerts).map(\.name), ["museum"], byTaxi ? "by taxi" : "saved at the table")
        }
    }

    /// They save a museum in the taxi right before they get there. Its pin is 65 m from where they then are, and it's
    /// no news there or when they leave.
    func testAPlaceSavedShortlyBeforeTheRideEnds() async {
        let session = WalkSession(places: WalkPlaces(source: City())), begin = date("2026-06-10 11:00"), leaves = 1_500
        var state = WalkState()
        _ = await run(session, in: City(), state: &state, from: begin, seconds: 285, speed: { _ in 10 }) { self.point(north: 0, east: Double($0 - 300) * 10) }
        let saved = begin.addingTimeInterval(285), here = point(north: 0, east: -150)
        save([favorite("museum", at: point(north: 65, east: 0))], in: session, &state, at: saved, near: exact(here, at: saved))
        let visit = await run(session, in: City(), state: &state, from: saved, seconds: leaves + 200, speed: { $0 < 15 ? 10 : $0 < leaves ? nil : 1.3 }) {
            self.point(north: Double(min(0, leaves - $0)) * 1.3, east: Double(min(0, $0 - 15)) * 10)
        }
        XCTAssertEqual(visit.alerts, [])
    }

    /// They take a place off their list again, ride away, save it there, and come back. The first time doesn't count anymore.
    func testAPlaceSavedAgainSomewhereElseIsNews() async {
        // The app sees where they save it, or only knows where they were five minutes before.
        for age in [5.0, 300] {
            let session = WalkSession(places: WalkPlaces(source: City())), begin = date("2026-06-10 11:00"), again = begin.addingTimeInterval(1_200)
            var state = WalkState()
            let cafe = favorite("cafe", at: point(north: 100, east: 0))
            save([cafe], in: session, &state, at: begin, near: exact(center, at: begin))
            let first = await run(session, in: City(), state: &state, from: begin, seconds: 60) { _ in center }
            XCTAssertEqual(first.alerts, [])
            save([cafe], in: session, &state, at: again, near: exact(point(north: 3_000, east: 0), at: again.addingTimeInterval(-age)))
            let back = await run(session, in: City(), state: &state, from: begin.addingTimeInterval(2_400), seconds: 60) { _ in center }
            XCTAssertEqual(back.alerts.map(\.name), ["cafe"], "\(age) s")
        }
    }

    /// The app can stay open for days. A place saved yesterday, or known from yesterday's walk, is news today.
    func testAPlaceSavedYesterdayIsNews() async {
        for hadAWalk in [false, true] {
            let session = WalkSession(places: WalkPlaces(source: City())), evening = date("2026-06-10 20:00")
            var state = WalkState()
            save([favorite("cafe", at: point(north: 150, east: 0))], in: session, &state, at: evening, near: exact(center, at: evening))
            if hadAWalk {
                let walk = await run(session, in: City(), state: &state, from: evening, seconds: 60) { _ in center }
                XCTAssertEqual(walk.alerts, [])
                session.reset()
                session.places.saved = state.saved
            }
            let morning = await run(session, in: City(), state: &state, from: date("2026-06-11 09:00"), seconds: 60) { _ in center }
            XCTAssertEqual(morning.alerts.map(\.name), ["cafe"])
        }
    }

    /// Someone saves places over breakfast or on the subway, and turns Walk mode on where they get out. Down there
    /// the last exact position is from where they got on. One from an hour ago says nothing, and neither does none. In a
    /// quarter of an hour they may also have walked a kilometer, to a café in a basement.
    func testAPlaceSavedSomewhereElseIsNews() async {
        for (north, minutesAgo, isNews) in [(3_000, 0, true), (3_000, 30, true), (8_000, 60, false), (1_300, 15, true), (1_000, 15, false),
                                           (120, 0, false), (nil, 0, false)] as [(Double?, Double, Bool)] {
            let session = WalkSession(places: WalkPlaces(source: City())), begin = date("2026-06-10 10:00")
            var state = WalkState()
            save([favorite("cafe", at: point(north: 150, east: 0))], in: session, &state, at: begin,
                 near: north.map { exact(point(north: $0, east: 0), at: begin.addingTimeInterval(-60 * minutesAgo)) })
            let walk = await run(session, in: City(), state: &state, from: begin.addingTimeInterval(900), seconds: 60) { _ in center }
            XCTAssertEqual(walk.alerts.map(\.name), isNews ? ["cafe"] : [], "saved \(north ?? 0) m away, \(minutesAgo) min after the last position")
        }
    }

    /// The same with Walk mode on. It knows where they went down, also when it's switched off and on again on the way.
    /// The positions on the subway are from cell towers.
    func testAPlaceSavedOnTheSubwayIsNewsAtTheExit() async {
        for isRestarted in [false, true] {
            var state = WalkState()
            let session = WalkSession(places: WalkPlaces(source: City())), begin = date("2026-06-10 10:00")
            _ = await run(session, in: City(), state: &state, from: begin, seconds: 60, speed: { _ in 1.3 }) { self.point(north: -6_000 + Double($0) * 1.3, east: 0) }
            if isRestarted { session.reset() }
            let ride = await run(session, in: City(), state: &state, from: begin.addingTimeInterval(60), seconds: 1_200, signal: { _ in 1_000 }) {
                self.point(north: -6_000 + Double($0) * 5, east: 0)
            }
            XCTAssertEqual(ride.alerts, [])
            // It's around the corner, so they don't walk toward it.
            save([favorite("cafe", at: point(north: 40, east: 40))], in: session, &state, at: begin.addingTimeInterval(900), near: nil)
            let exit = await run(session, in: City(), state: &state, from: begin.addingTimeInterval(1_260), seconds: 120, speed: { _ in 1.3 }) {
                self.point(north: Double($0) * 1.3, east: 0)
            }
            XCTAssertEqual(exit.alerts.map(\.name), ["cafe"])
        }
    }

    /// In the Simulator every position claims to be exact to 0 m, and none says how fast the phone moves.
    func testAWalkInTheSimulatorBringsAnAlert() async {
        let city = City(), session = WalkSession(places: WalkPlaces(source: city))
        city.places = [museum("museum", at: point(north: 400, east: 0))]
        var state = WalkState()
        let walk = await run(session, in: city, state: &state, from: date("2026-06-10 11:00"), seconds: 400, signal: { _ in 0 }, gpsRests: false) {
            self.point(north: Double($0), east: 0)
        }
        XCTAssertEqual(walk.alerts.map(\.name), ["museum"])
    }

    /// They walk on from the café they just saved, and start over 340 m from it. That's still no reason to tell them,
    /// even if they want to hear about places 400 m away.
    func testStartingOverOnTheWayDoesNotMakeItNews() async {
        var state = WalkState()
        state.settings.distance = .far
        let session = WalkSession(places: WalkPlaces(source: City())), begin = date("2026-06-10 11:00")
        save([favorite("cafe", at: point(north: 10, east: 0))], in: session, &state, at: begin, near: exact(center, at: begin))
        let walk = await run(session, in: City(), state: &state, from: begin, seconds: 340, speed: { _ in 1 }) { self.point(north: -Double($0), east: 0) }
        session.reset()
        session.places.saved = state.saved
        let next = await run(session, in: City(), state: &state, from: begin.addingTimeInterval(340), seconds: 60, speed: { _ in 0 }) { _ in
            self.point(north: -340, east: 0)
        }
        XCTAssertEqual(walk.alerts + next.alerts, [])
    }

    /// Someone saves the café they're sitting in, and later walks around the block. Neither can bring an alert, so
    /// the GPS rests.
    func testTheGPSRestsNearAPlaceJustSaved() async {
        let session = WalkSession(places: WalkPlaces(source: City())), begin = date("2026-06-10 11:00")
        var state = WalkState()
        save([favorite("cafe", at: point(north: 10, east: 0))], in: session, &state, at: begin, near: exact(center, at: begin))
        let stay = await run(session, in: City(), state: &state, from: begin, seconds: 600) { _ in center }
        XCTAssertEqual(stay.alerts, [])
        XCTAssertLessThan(stay.gpsShare, 0.05)

        state.saved = []
        save([favorite("bar", at: point(north: 40, east: 0))], in: session, &state, at: begin.addingTimeInterval(600), near: exact(center, at: begin.addingTimeInterval(600)))
        _ = await run(session, in: City(), state: &state, from: begin.addingTimeInterval(600), seconds: 60) { _ in center }
        let stroll = await run(session, in: City(), state: &state, from: begin.addingTimeInterval(660), seconds: 1_800, speed: { _ in 1.3 }) { second in
            let angle = Double(second) * 1.3 / 150
            return self.point(north: 40 - cos(angle) * 150, east: sin(angle) * 150)
        }
        XCTAssertEqual(stroll.alerts, [])
        XCTAssertLessThan(stroll.gpsShare, 0.25)
    }

    func testABadConnectionIsNotHammered() async {
        let city = City()
        city.isDown = true
        var state = WalkState()
        state.saved = [favorite("cafe", at: point(north: 900, east: 0))]
        let session = WalkSession(places: WalkPlaces(source: city))
        session.places.saved = state.saved
        let walk = await run(session, in: city, state: &state, from: date("2026-06-10 11:00"), seconds: 3_600) {
            self.point(north: Double($0) * 1.3, east: 0)
        }
        XCTAssertEqual(walk.alerts.map(\.name), ["cafe"], "favorites work without a connection")
        XCTAssertLessThanOrEqual(city.popularCalls.count, 14)
        for pair in zip(city.popularCalls, city.popularCalls.dropFirst()) {
            XCTAssertGreaterThanOrEqual(pair.1.timeIntervalSince(pair.0), 90)
        }
        XCTAssertLessThanOrEqual(city.trendingCalls.count, 2, "a call the backend doesn't have is tried once an hour")
        XCTAssertTrue(walk.statuses.contains(.cannotLookUp(.offline)))

        city.isDown = false
        city.places = [museum("museum", at: point(north: 4_900, east: 0))]
        let later = await run(session, in: city, state: &state, from: date("2026-06-10 12:00"), seconds: 600) {
            self.point(north: 4_680 + Double($0) * 0.3, east: 0)
        }
        XCTAssertEqual(later.alerts.map(\.name), ["museum"])
        XCTAssertEqual(state.searchesToday, 1, "the others never left the phone")
        XCTAssertFalse(later.statuses.last == .cannotLookUp(.offline))
    }

    /// After an alert no lookup could lead to another one for half an hour. It's tried all the same, or the line
    /// about the connection would be out of date.
    func testTheLineAboutTheConnectionIsTrue() async {
        for isOffline in [true, false] {
            let city = City()
            (city.isDown, city.isTrendingDown) = (isOffline, true)
            city.trendingError = URLError(isOffline ? .notConnectedToInternet : .timedOut)
            let line = WalkStatus.cannotLookUp(isOffline ? .offline : .server)
            var state = WalkState()
            state.settings.frequency = .few
            state.saved = [favorite("cafe", at: point(north: 100, east: 0))]
            let session = WalkSession(places: WalkPlaces(source: city)), noon = date("2026-06-10 12:00")
            session.places.saved = state.saved
            var walk = await run(session, in: city, state: &state, from: noon, seconds: 60) { _ in center }
            XCTAssertEqual(walk.alerts.map(\.name), ["cafe"])
            XCTAssertEqual(walk.statuses.last, line)
            walk = await run(session, in: city, state: &state, from: noon.addingTimeInterval(60), seconds: 1_200) { self.point(north: Double($0) * 1.3, east: 0) }
            XCTAssertEqual(walk.statuses, [line], "it still says so")
            (city.isDown, city.isTrendingDown) = (false, false)
            walk = await run(session, in: city, state: &state, from: noon.addingTimeInterval(1_260), seconds: 420) { self.point(north: 1_560 + Double($0) * 1.3, east: 0) }
            XCTAssertEqual(walk.statuses.last, .looking)
            XCTAssertEqual(state.searchesToday, 1, isOffline ? "the others never left the phone" : "nothing it finds could come up yet")
        }
    }

    /// One answer is enough to know that the connection is back, even if the next try for the others is minutes away.
    func testOneAnswerMeansTheConnectionIsBack() async {
        let city = City(), noon = date("2026-06-10 12:00")
        city.isDown = true
        var state = WalkState()
        (state.settings.hot, state.settings.events) = (false, false)
        let session = WalkSession(places: WalkPlaces(source: city))
        var walk = await run(session, in: city, state: &state, from: noon, seconds: 100) { _ in center }
        XCTAssertEqual(city.popularCalls.count, 2)
        XCTAssertEqual(walk.statuses.last, .cannotLookUp(.offline))
        city.isDown = false
        state.settings.events = true
        walk = await run(session, in: city, state: &state, from: noon.addingTimeInterval(100), seconds: 60) { _ in center }
        XCTAssertEqual(city.trendingCalls.count, 1)
        XCTAssertEqual(walk.statuses.last, .looking)
    }

    /// The signal often stays weak for a moment after it's back, or for a long time.
    func testLookupsGoOnSoonAfterABadConnection() async {
        let outages: [(patches: [(URLError.Code, Int)], soon: Int)] = [
            ([(.notConnectedToInternet, 1_400), (.timedOut, 150)], 100),
            ([(.timedOut, 3_000)], 600),
            ([(.timedOut, 200), (.notConnectedToInternet, 110)], 120),
            ([(.notConnectedToInternet, 1_400), (.timedOut, 150), (.notConnectedToInternet, 60)], 100),
        ]
        for (patches, soon) in outages {
            let city = City()
            var state = WalkState(), now = date("2026-06-10 12:00")
            (state.settings.hot, state.settings.events) = (false, false)
            let session = WalkSession(places: WalkPlaces(source: city))
            city.isDown = true
            for (code, seconds) in patches {
                city.error = URLError(code)
                let bad = await run(session, in: city, state: &state, from: now, seconds: seconds) { _ in center }
                XCTAssertEqual(bad.statuses.last, .cannotLookUp(code == .timedOut ? .server : .offline))
                now += Double(seconds)
            }
            city.isDown = false
            let good = await run(session, in: city, state: &state, from: now, seconds: soon) { _ in center }
            XCTAssertEqual(good.statuses.last, .looking, "after \(patches)")
        }
    }

    /// On a hike there's now no connection, now one that's too weak for an answer. The day's 25 lookups have to last
    /// for the town after it.
    func testPatchyCoverageDoesNotUseUpTheDay() async {
        let city = City(), begin = date("2026-06-10 09:00")
        city.isDown = true
        var state = WalkState()
        let session = WalkSession(places: WalkPlaces(source: city))
        for minutes in stride(from: 0, to: 180, by: 5) {
            city.error = URLError(minutes % 10 == 0 ? .notConnectedToInternet : .timedOut)
            _ = await run(session, in: city, state: &state, from: begin.addingTimeInterval(Double(minutes) * 60), seconds: 300) { _ in center }
        }
        XCTAssertGreaterThan(state.searchesToday, 4, "it goes on trying")
        XCTAssertLessThan(state.searchesToday, 21)
    }

    /// Every try costs money if the backend asks Google first.
    func testAFailingBackendIsAskedLessAndLess() async {
        struct Failure: Error {}
        let city = City()
        (city.isDown, city.error) = (true, Failure())
        var state = WalkState()
        let walk = await run(WalkSession(places: WalkPlaces(source: city)), in: city, state: &state, from: date("2026-06-10 12:00"), seconds: 7_200) { _ in center }
        XCTAssertEqual(walk.statuses.last, .cannotLookUp(.server))
        XCTAssertEqual(city.popularCalls.count, 8)
        XCTAssertEqual(state.searchesToday, 8)
    }

    /// "No internet" is only for when there's none. A slow answer or a dropped call can be the server's doing.
    func testItOnlyBlamesTheConnectionWhenThereIsNone() async {
        for (code, trouble) in [(URLError.Code.notConnectedToInternet, WalkTrouble.offline), (.timedOut, .server), (.networkConnectionLost, .server)] {
            let city = City()
            city.isDown = true
            city.trendingError = URLError(code)
            var state = WalkState()
            state.settings.popular = false
            let session = WalkSession(places: WalkPlaces(source: city))
            let walk = await run(session, in: city, state: &state, from: date("2026-06-10 12:00"), seconds: 20) { _ in center }
            XCTAssertEqual(walk.statuses.last, .cannotLookUp(trouble))
        }
    }

    func testAnEventAndATeaserReachTheAlert() async {
        let city = City()
        let bar = point(north: 250, east: 0)
        city.events = [WalkCandidate(placeID: "bar", name: "Le Bar", point: bar, kind: .event,
                                     event: .init(name: "Karaoke", startsAt: date("2026-06-10 20:00")))]
        var state = WalkState()
        state.saved = [favorite("museum", at: point(north: 1_200, east: 0))]
        let session = WalkSession(places: WalkPlaces(source: city))
        session.places.saved = state.saved
        let walk = await run(session, in: city, state: &state, from: date("2026-06-10 19:00"), seconds: 1_200) {
            self.point(north: Double($0) * 1.3, east: 0)
        }
        XCTAssertEqual(walk.alerts.map(\.kind), [.event, .favorite])
        XCTAssertEqual(walk.alerts.last?.note, "On your list “Paris”. Teaser for museum.")
        XCTAssertEqual(city.teaserCalls, 2, "each place is asked about once")
        XCTAssertEqual(state.tally.sent, ["event": 1, "favorite": 1])
    }

    func testWhatIsOnAtAFavoriteComesInOneAlert() async {
        let bar = point(north: 500, east: 0)
        for frequency in WalkSettings.Frequency.allCases {
            let city = City()
            city.events = [WalkCandidate(placeID: "bar", name: "Le Bar", point: bar, kind: .event,
                                         event: .init(name: "Karaoke", startsAt: date("2026-06-10 20:00")))]
            var state = WalkState()
            state.settings.frequency = frequency
            state.saved = [WalkSavedPlace(placeID: "bar", name: "Le Bar", point: bar, types: ["bar"], listName: nil, isDone: false)]
            let session = WalkSession(places: WalkPlaces(source: city))
            session.places.saved = state.saved
            let walk = await run(session, in: city, state: &state, from: date("2026-06-10 19:00"), seconds: 900) {
                self.point(north: Double($0) * 0.8, east: 0)
            }
            XCTAssertEqual(walk.alerts.map(\.kind), [.favorite])
            XCTAssertEqual(walk.alerts.first?.note.contains("One of your favorites. Karaoke at"), true)
        }
    }

    /// They know the bar they just saved, but not what's on there tonight.
    func testWhatIsOnAtAPlaceJustSavedIsNews() async {
        let city = City(), begin = date("2026-06-10 19:00"), bar = point(north: 100, east: 0)
        city.events = [WalkCandidate(placeID: "bar", name: "Le Bar", point: bar, kind: .event,
                                     event: .init(name: "Karaoke", startsAt: date("2026-06-10 20:00")))]
        var state = WalkState()
        let session = WalkSession(places: WalkPlaces(source: city))
        save([favorite("bar", at: bar)], in: session, &state, at: begin, near: exact(center, at: begin))
        let walk = await run(session, in: city, state: &state, from: begin, seconds: 60) { _ in center }
        XCTAssertEqual(walk.alerts.map(\.kind), [.event])
        XCTAssertNil(state.memory.lastAlert["bar"], "the bar itself can still come up, because they saved it")
    }

    /// Who heard about the karaoke knows the bar now. Without the karaoke, it comes up as a popular place.
    func testABarDoesNotComeUpAgainAfterWhatIsOnThere() async {
        let bar = point(north: 300, east: 0)
        for (hasEvent, kinds) in [(true, [WalkKind.event]), (false, [.popular])] {
            let city = City()
            city.places = [museum("bar", at: bar)]
            if hasEvent {
                city.events = [WalkCandidate(placeID: "bar", name: "Le Bar", point: bar, kind: .event,
                                             event: .init(name: "Karaoke", startsAt: date("2026-06-10 20:00")))]
            }
            var state = WalkState()
            state.settings.frequency = .many
            let session = WalkSession(places: WalkPlaces(source: city))
            let walk = await run(session, in: city, state: &state, from: date("2026-06-10 19:00"), seconds: 600) {
                self.point(north: Double($0) * 0.8, east: 0)
            }
            XCTAssertEqual(walk.alerts.map(\.kind), kinds)
        }
    }

    /// Around a place they just saved the GPS rests, but not when there's something on that they don't know about.
    func testTheGPSIsOnForWhatIsOnAtAPlaceJustSaved() async {
        let city = City(), begin = date("2026-06-10 17:55"), bar = point(north: 10, east: 0)
        city.events = [WalkCandidate(placeID: "bar", name: "Le Bar", point: bar, kind: .event,
                                     event: .init(name: "Karaoke", startsAt: date("2026-06-10 20:00")))]
        var state = WalkState()
        state.settings.popular = false
        let session = WalkSession(places: WalkPlaces(source: city))
        save([favorite("bar", at: bar)], in: session, &state, at: begin, near: exact(center, at: begin))
        let away = await run(session, in: city, state: &state, from: begin, seconds: 300, speed: { _ in 1.3 }) {
            self.point(north: min(240, max(0, Double($0 - 60)) * 1.3), east: 0)
        }
        XCTAssertEqual(away.alerts, [], "it's news from two hours before it begins")
        let six = begin.addingTimeInterval(300)
        let back = await run(session, in: city, state: &state, from: six, seconds: 400, speed: { _ in 1.3 }) { self.point(north: 240 - Double($0) * 1.3, east: 0) }
        XCTAssertEqual(back.alerts.map(\.kind), [.event])
        XCTAssertLessThan(back.alerts.first?.date.timeIntervalSince(six) ?? 400, 60, "not once they're past it")
    }

    /// Someone sits in a bar for hours and leaves in the middle of its karaoke, or before it begins. Next door it's
    /// news all the same.
    func testWhatIsOnWhereTheySitIsNoNewsOutside() async {
        for (starts, north, isNews) in [("2026-06-10 18:30", 25.0, false), ("2026-06-10 20:00", 25, true), ("2026-06-10 18:30", 60, true)] {
            let city = City()
            city.events = [WalkCandidate(placeID: "bar", name: "Le Bar", point: point(north: north, east: 0), kind: .event,
                                         event: .init(name: "Karaoke", startsAt: date(starts)))]
            var state = WalkState()
            let session = WalkSession(places: WalkPlaces(source: city)), sits = 3 * 3_600
            let evening = await run(session, in: city, state: &state, from: date("2026-06-10 16:00"), seconds: sits + 300) { second in
                self.point(north: 0, east: max(0, Double(second - sits)) * 1.3)
            }
            XCTAssertEqual(evening.alerts.map(\.name), isNews ? ["Le Bar"] : [], "\(north) m away, from \(starts)")
        }
    }

    /// The bar they sit in has karaoke tonight, and they leave before it begins. That's worth knowing while they're still
    /// close by, so with rough positions the GPS has to find out that they're leaving.
    func testLeavingABarBeforeItsKaraoke() async {
        let city = City(), begin = date("2026-06-10 18:00"), bar = point(north: 10, east: 0)
        city.looksUntil = begin.addingTimeInterval(170)
        city.events = [WalkCandidate(placeID: "bar", name: "Le Bar", point: bar, kind: .event,
                                     event: .init(name: "Karaoke", startsAt: date("2026-06-10 20:00")))]
        var state = WalkState()
        let session = WalkSession(places: WalkPlaces(source: city)), leaves = 2_400
        save([favorite("bar", at: bar)], in: session, &state, at: begin, near: exact(center, at: begin))
        let evening = await run(session, in: city, state: &state, from: begin, seconds: leaves + 300, wifi: 65, speed: { $0 < leaves ? 0 : 1.3 }) {
            self.point(north: -1.3 * Double(max(0, $0 - leaves)), east: 0)
        }
        XCTAssertEqual(evening.alerts.map(\.kind), [.event])
        let walked = ((evening.alerts.first?.date.timeIntervalSince(begin) ?? .infinity) - Double(leaves)) * 1.3
        XCTAssertGreaterThan(walked, 0, "nothing at the table")
        XCTAssertLessThan(walked, 100)
    }

    func testAPopularPlaceStillCountsWhenItIsAlsoTrendingAndTrendingIsOff() async {
        for hot in [true, false] {
            let city = City()
            city.places = [museum("museum", at: point(north: 500, east: 0))]
            city.hot = city.places
            city.hot[0].kind = .hot
            var state = WalkState()
            state.settings.hot = hot
            let session = WalkSession(places: WalkPlaces(source: city))
            let walk = await run(session, in: city, state: &state, from: date("2026-06-10 11:00"), seconds: 600) {
                self.point(north: Double($0) * 1.3, east: 0)
            }
            XCTAssertEqual(walk.alerts.map(\.kind), [hot ? .hot : .popular])
        }
    }

    /// The first visitor in a while starts a search on the backend, and gets the results a bit later.
    func testAsksAgainSoonWhenTheBackendIsStillLooking() async {
        let city = City()
        let begin = date("2026-06-10 19:00")
        city.looksUntil = begin.addingTimeInterval(100)
        city.events = [WalkCandidate(placeID: "bar", name: "Le Bar", point: point(north: 600, east: 0), kind: .event,
                                     event: .init(name: "Karaoke", startsAt: date("2026-06-10 20:00")))]
        var state = WalkState()
        let session = WalkSession(places: WalkPlaces(source: city))
        let walk = await run(session, in: city, state: &state, from: begin, seconds: 900) { self.point(north: Double($0) * 0.8, east: 0) }
        XCTAssertEqual(walk.alerts.map(\.name), ["Le Bar"])
        XCTAssertEqual(city.trendingCalls.count, 2)
    }

    func testChangingInterestsAsksAgainButOnlyOnce() async {
        var dice = Dice(state: 5)
        let city = bigCity(&dice)
        city.places.removeAll { $0.point.distance(to: center) < 300 }   // an alert would put off the next lookup
        var state = WalkState()
        let session = WalkSession(places: WalkPlaces(source: city))
        var now = date("2026-06-10 11:00")
        func stay(_ seconds: Int) async {
            _ = await run(session, in: city, state: &state, from: now, seconds: seconds) { _ in center }
            now += TimeInterval(seconds)
        }
        await stay(120)
        XCTAssertEqual(city.popularCalls.count, 1)
        XCTAssertFalse(session.places.candidates.isEmpty)
        for _ in 0..<6 {
            session.places.interestsChanged(at: now)
            XCTAssertTrue(session.places.candidates.isEmpty)
            await stay(6)
        }
        XCTAssertEqual(city.popularCalls.count, 1, "still tapping")
        await stay(20)
        XCTAssertEqual(city.popularCalls.count, 2)
    }

    // MARK: - What is kept on the phone

    func testStateSurvivesARestartAndDamage() throws {
        let url = FileManager.default.temporaryDirectory.appending(path: "walk-\(UUID()).json")
        defer { try? FileManager.default.removeItem(at: url) }
        let file = WalkStateFile(url: url)
        XCTAssertEqual(file.load(), WalkState(), "no file yet")
        var state = WalkState()
        state.settings.distance = .far
        state.saved = [favorite("cafe", at: center)]
        state.start(at: date("2026-06-10 11:00"), calendar: calendar)
        state.countTime(until: date("2026-06-10 11:30"))
        state.memory.mute(WalkMutedPlace(id: "x", name: "X"))
        state.memory.justSaved["cafe"] = date("2026-06-10 11:20")
        try file.save(state)
        XCTAssertEqual(file.load(), state)
        XCTAssertEqual(state.endsAt, date("2026-06-10 15:00"))
        XCTAssertEqual(state.tally.secondsOn, 1_800)

        var json = try XCTUnwrap(JSONSerialization.jsonObject(with: Data(contentsOf: url)) as? [String: Any])
        json["saved"] = "damaged"
        try JSONSerialization.data(withJSONObject: json).write(to: url)
        let repaired = file.load()
        XCTAssertEqual(repaired.saved, [])
        XCTAssertEqual(repaired.settings.distance, .far)
        XCTAssertEqual(repaired.memory.muted.map(\.name), ["X"])
    }

    func testForgettingThePersonKeepsOnlyTheirChoices() {
        var state = WalkState()
        state.settings.distance = .far
        state.saved = [favorite("cafe", at: center)]
        state.start(at: date("2026-06-10 11:00"), calendar: calendar)
        state.memory.mute(WalkMutedPlace(id: "x", name: "X"))
        state.memory.justSaved["cafe"] = date("2026-06-10 11:20")
        state.forgetPerson()
        var expected = WalkState()
        expected.settings.distance = .far
        XCTAssertEqual(state, expected)
    }

    func testATapFindsItsPlaceAgain() {
        let record = WalkRecord(id: UUID(), date: date("2026-06-10 11:00"), kind: .popular, placeID: "p",
                                name: "Musée", point: center, types: ["museum"], note: "Museum.")
        let tap = WalkTap(record: record, isExample: false)
        XCTAssertEqual(WalkTap(userInfo: tap.userInfo), tap)
        XCTAssertNil(WalkTap(userInfo: ["aps": 1]), "someone else's notification")
    }

    // MARK: - The backend's answers

    func testReadingNearbyPlaces() throws {
        let json = #"""
        {"places":[{"place_id":"ChIJ1","name":"Louvre","lat":48.86,"lng":2.33,"types":["museum"],"type_label":"Art museum",
        "rating":4.7,"rating_count":300000,"blurb":"It was a fortress first.","notify_worthy":true,"richness":95},
        {"place_id":"ChIJ2","name":"Square","lat":48.85,"lng":2.34},
        {"place_id":"ChIJ3","name":"New café","lat":48.85,"lng":2.34,"open_now":true}]}
        """#
        let places = try JSONDecoder().decode(WalkNearbyReply.self, from: Data(json.utf8)).candidates
        XCTAssertEqual(places.map(\.name), ["Louvre", "Square", "New café"])
        XCTAssertEqual(WalkCopy(places[0], meters: 100, at: .now).body, "It was a fortress first. Rated 4.7 on Google Maps.")
        XCTAssertEqual(WalkCopy(places[1], meters: 100, at: .now).body, "One of the best-known places around here.")
        XCTAssertEqual(WalkCopy(places[2], meters: 100, at: .now).body, "Found on Google Maps.", "only Google knows when a place is open")
        XCTAssertLessThan(places[1].worth, WalkSettings.Frequency.many.bar)
    }

    func testReadingTrendingPlacesAndEvents() throws {
        let json = #"""
        {"hot":[{"id":"h1","place_id":"ChIJ1","name":"Pop-up","lat":48.86,"lng":2.33,"category":"nightlife","level":"on_fire","score":88,
        "reason":"Up a lot this week","week_pct":140,"month_pct":null,"source_name":"Wikipedia","source_url":null},
        {"id":"h2","place_id":"ChIJ2","name":"Bar","lat":48.86,"lng":2.33,"category":"drinks","level":"warming_up","score":45,
        "reason":"New","week_pct":null,"month_pct":null,"source_name":"Wikipedia","source_url":null}],
        "events":[{"id":"e1","title":"Karaoke night","category":"karaoke","place_id":"ChIJ2","place_name":"Bar","lat":48.86,"lng":2.33,
        "date":"2026-06-10","starts_at":"2026-06-10T20:00:00+02:00","ends_at":null,"weekly":true,"reason":"Karaoke starts at 8 PM",
        "source_name":"Bar","source_url":null,"verified_at":"2026-06-01T10:00:00.000Z"},
        {"id":"e2","title":"Summer Market","category":"market","place_id":"ChIJ2","place_name":"Bar","lat":48.86,"lng":2.33,
        "date":"2026-06-10","last_date":"2026-07-01","starts_at":"2026-06-10T10:00:00+02:00","ends_at":"2026-06-10T22:00:00+02:00",
        "weekly":false,"reason":"Market on until 10 PM","source_name":"Bar","source_url":null,"verified_at":"2026-06-01T10:00:00.000Z"},
        {"id":"e3","title":"Ada and the Owls","category":"live_music","place_id":"ChIJ3","place_name":"Club","lat":48.86,"lng":2.33,
        "date":"2026-06-10","last_date":null,"starts_at":"2026-06-10T20:00:00+02:00","ends_at":null,
        "weekly":false,"reason":"Live music starts at 8 PM","source_name":"Club","source_url":null,"verified_at":"2026-06-01T10:00:00.000Z"}],
        "as_of":"2026-06-10T17:00:00.000Z","looking":true}
        """#
        let trends = try JSONDecoder().decode(WalkTrendingReply.self, from: Data(json.utf8))
            .trends { ["nightlife": ("night_club", "Nightlife")][$0] }
        XCTAssertEqual(trends.hot.map(\.name), ["Pop-up"], "warming up isn't worth an alert")
        XCTAssertEqual(trends.hot[0].typeLabel, "Nightlife")
        XCTAssertEqual(trends.events.map(\.event?.name), ["Karaoke", "Summer Market", "Live music"])
        XCTAssertEqual(trends.events.map(\.event?.title), [nil, nil, "Ada and the Owls"])
        XCTAssertEqual(trends.events.map(\.event?.isLongRunning), [false, true, false])
        XCTAssertEqual(trends.events[0].event?.startsAt, date("2026-06-10 20:00"))
        XCTAssertTrue(trends.isLooking)
    }

    /// "Karaoke. Starts at 8 PM: Karaoke Night." says the same thing twice.
    func testOnlyATitleThatSaysMoreGoesAlong() throws {
        for (category, title, saysMore) in [
            ("karaoke", "Nightly Karaoke", false), ("trivia", "Pub Trivia", false), ("open_mic", "Open Mic Night", false), ("happy_hour", "Happy hour", false),
            ("trivia", "Geeks Who Drink Trivia", true), ("open_mic", "Comedy Open Mic", true), ("live_music", "Live jazz", true), ("live_music", "!!!", true),
        ] {
            let json = #"{"hot":[],"events":[{"title":"\#(title)","category":"\#(category)","place_id":"ChIJ2","place_name":"Bar","lat":48.86,"lng":2.33,"#
                + #""starts_at":"2026-06-10T20:00:00+02:00","ends_at":null,"last_date":null}],"looking":false}"#
            let event = try JSONDecoder().decode(WalkTrendingReply.self, from: Data(json.utf8)).trends { _ in nil }.events.first?.event
            XCTAssertEqual(event?.title, saysMore ? title : nil, title)
        }
    }
}

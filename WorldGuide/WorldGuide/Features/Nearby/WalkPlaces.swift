import Foundation

/// Where Walk mode looks places up. `WalkFinder` is the real one; the tests use a made-up city.
protocol WalkSource {
    /// Well-known sights and well-reviewed places of the chosen interests within `WalkSearchPolicy.radius`, with the
    /// teaser of any guide that has already been written.
    func popular(around point: GeoPoint, interests: [String]) async throws -> [WalkCandidate]
    func trending(around point: GeoPoint) async throws -> WalkTrends
    /// Teasers for other places, such as favorites. Places without a guide are simply missing.
    func teasers(for placeIDs: [String]) async throws -> [WalkTeaser]
}

nonisolated struct WalkTrends: Equatable, Sendable {
    var hot: [WalkCandidate] = []
    /// On now, or starting within two hours.
    var events: [WalkCandidate] = []
    /// The backend is looking around here for the first time in a while, so there may be more soon.
    var isLooking = false
}

/// The backend doesn't have this call (yet), as opposed to it failing this once.
nonisolated struct WalkSourceMissing: Error {}

/// Why nothing new can be looked up right now.
nonisolated enum WalkTrouble: Equatable, Sendable {
    case offline, server
    /// Today's lookups of popular places are used up.
    case usedUp
}

/// The places around the person during one walk: their own favorites, plus what the lookups found.
/// What the lookups found is kept in memory for the walk and never saved.
///
/// Popular places take battery to look up, and some kinds take tokens. So `refresh` only asks when the answer could
/// lead to an alert: not right after another one, and at most 25 times a day. `WalkSession` doesn't even call it in quiet
/// hours or in a car.
final class WalkPlaces {
    /// Every place Walk mode may alert about, one entry per place (see `WalkCandidate.merge`).
    private(set) var candidates: [WalkCandidate] = []
    /// Called when a lookup has finished, so the new places can be compared with the position.
    var onChange: () -> Void = {}

    var saved: [WalkSavedPlace] = [] { didSet { if saved != oldValue { rebuild() } } }
    /// Off when the person doesn't want to hear about trending places. The lookup for events brings
    /// them along anyway, and as a trending place a famous museum wouldn't count as a popular one.
    var showsTrending = true { didSet { if showsTrending != oldValue { rebuild() } } }

    private let source: any WalkSource
    private var popular: [WalkCandidate] = []
    private var trends = WalkTrends()
    private var teasers: [String: WalkTeaser] = [:]
    private var askedTeasers: Set<String> = []

    /// Where and when the last answer about popular places was asked for.
    private var lastSearch: WalkSearchPolicy.Mark?
    /// The same for the last question, answered or not.
    private var lastAsked: Date?
    /// The person is still choosing kinds of places until then.
    private var choosingUntil: Date?
    /// When a lookup was counted that then never left the phone.
    private var unsentSearch: Date?
    private var lastTrending: (from: GeoPoint, spot: GeoPoint, date: Date)?
    private var running: [Lookup: Task<Void, Never>] = [:]
    private var backoff: [Lookup: Backoff] = [:]

    private enum Lookup { case popular, trending, teasers }

    init(source: any WalkSource) { self.source = source }

    /// Forgets what this walk found. Favorites stay, because they aren't tied to it.
    func reset() {
        running.values.forEach { $0.cancel() }
        running = [:]; backoff = [:]
        popular = []; trends = WalkTrends(); teasers = [:]; askedTeasers = []
        lastSearch = nil; lastAsked = nil; choosingUntil = nil; lastTrending = nil
        rebuild()
    }

    /// The person picked other kinds of places, so the last answer doesn't fit anymore. The next lookup
    /// waits ten seconds, because one change is usually followed by more.
    func interestsChanged(at now: Date) {
        running[.popular]?.cancel()
        running[.popular] = nil
        popular = []
        lastSearch = nil
        choosingUntil = now.addingTimeInterval(10)
        rebuild()
    }

    // MARK: - Looking around

    /// Starts whichever lookups are due at this position. Each kind runs at most once at a time. After one
    /// failed, it's tried again even if no alert could be sent for a while. Otherwise the screen would go
    /// on saying that there's no internet long after it's back.
    func refresh(around fix: WalkEngine.Fix, state: inout WalkState, calendar: Calendar = .current) {
        let now = fix.date, settings = state.settings
        let ready = WalkEngine.waitUntil(.popular, at: now, settings: settings, memory: state.memory, calendar: calendar)

        if let date = unsentSearch {
            unsentSearch = nil
            state.uncountSearch(at: date, calendar: calendar)
        }

        if running[.popular] == nil, settings.includes(.popular),
           WalkSearchPolicy.shouldSearch(at: fix, last: lastSearch, earliest: earliestSearch(at: fix),
                                         searchesToday: state.searches(on: now, calendar: calendar),
                                         ready: backoff[.popular]?.trouble == nil ? ready : nil) {
            state.countSearch(at: now, calendar: calendar)
            lastAsked = now
            let spot = fix.point.rounded(decimals: 3)
            start(.popular, at: now) { [source] in
                let found = try await source.popular(around: spot, interests: settings.interests)
                return { [self] in
                    popular = found
                    lastSearch = .init(point: spot, date: now)
                    askedTeasers.formUnion(found.map(\.placeID))
                }
            }
        }

        if canStart(.trending, at: now), settings.hot || settings.events, isTrendingOld(at: fix),
           backoff[.trending]?.trouble != nil || (ready.map({ $0.timeIntervalSince(now) <= 60 }) ?? true) {
            let spot = fix.point.rounded(decimals: 2)
            start(.trending, at: now) { [source] in
                let found = try await source.trending(around: spot)
                return { [self] in
                    trends = found
                    lastTrending = (from: fix.point, spot: spot, date: now)
                }
            }
        }

        if canStart(.teasers, at: now) {
            let spot = fix.point.rounded(decimals: 3)   // or the choice of places would give away more than the other lookups
            let wanted = candidates
                .filter { place in
                    place.blurb == nil && !askedTeasers.contains(place.placeID)
                        && place.point.distance(to: spot) <= WalkSearchPolicy.radius
                        && WalkEngine.isEligible(place, at: now, settings: settings, memory: state.memory, calendar: calendar)
                }
                .sorted { $0.point.distance(to: spot) < $1.point.distance(to: spot) }
                .prefix(40).map(\.placeID)
            if !wanted.isEmpty {
                start(.teasers, at: now) { [source] in
                    let found = try await source.teasers(for: Array(Set(wanted)))
                    return { [self] in
                        for teaser in found { teasers[teaser.placeID] = teaser }
                        askedTeasers.formUnion(wanted)
                    }
                }
            }
        }
    }

    /// How far the person can still walk, and how long it takes at least, until popular places are looked
    /// up again. Nil when that isn't coming: they're switched off, or today's lookups are used up.
    func nextSearch(from fix: WalkEngine.Fix, state: WalkState, calendar: Calendar = .current) -> (meters: Double, seconds: TimeInterval)? {
        guard state.settings.includes(.popular), state.searches(on: fix.date, calendar: calendar) < WalkSearchPolicy.perDay else { return nil }
        let walked = lastSearch.map { $0.point.distance(to: fix.point) } ?? .infinity
        return (max(0, WalkSearchPolicy.moveBeforeRefresh - walked), max(0, earliestSearch(at: fix)?.timeIntervalSince(fix.date) ?? 0))
    }

    private func earliestSearch(at fix: WalkEngine.Fix) -> Date? {
        [lastAsked?.addingTimeInterval(WalkSearchPolicy.interval(at: fix, last: lastSearch)), choosingUntil, backoff[.popular]?.until]
            .compactMap { $0 }.max()
    }

    /// Trending places are asked for by a spot rounded to about 1 km, so a new answer needs a new
    /// spot. The 300 m keep someone strolling along the line between two spots from asking each time.
    /// The answer for the same spot changes with time, but not for someone who stays where they are.
    private func isTrendingOld(at fix: WalkEngine.Fix) -> Bool {
        guard let last = lastTrending else { return true }
        let age = fix.date.timeIntervalSince(last.date), walked = last.from.distance(to: fix.point)
        return (trends.isLooking && age > 3 * 60) || (age > 20 * 60 && walked >= 100)
            || (last.spot != fix.point.rounded(decimals: 2) && walked >= 300)
    }

    /// Why we don't know what's around here, if a lookup the person wants just failed or can't be made.
    func trouble(at fix: WalkEngine.Fix, state: WalkState, calendar: Calendar = .current) -> WalkTrouble? {
        let settings = state.settings
        var popular: WalkTrouble?, trending: WalkTrouble?
        if settings.includes(.popular), !WalkSearchPolicy.isCovered(fix, by: lastSearch) {
            let isUsedUp = state.searches(on: fix.date, calendar: calendar) >= WalkSearchPolicy.perDay && running[.popular] == nil
            popular = isUsedUp ? .usedUp : backoff[.popular]?.trouble
        }
        if settings.hot || settings.events, isTrendingOld(at: fix) { trending = backoff[.trending]?.trouble }
        return popular == .offline || trending == .offline ? .offline : popular ?? trending
    }

    // MARK: - Running lookups

    var isLooking: Bool { !running.isEmpty }

    private func canStart(_ lookup: Lookup, at now: Date) -> Bool {
        running[lookup] == nil && (backoff[lookup]?.isOver(now) ?? true)
    }

    /// Runs `fetch`, then what it returns, unless the walk ended in the meantime.
    private func start(_ lookup: Lookup, at now: Date, _ fetch: @escaping () async throws -> () -> Void) {
        running[lookup] = Task { [weak self] in
            let result: Result<() -> Void, any Error>
            do { result = .success(try await fetch()) } catch { result = .failure(error) }
            guard let self, !Task.isCancelled else { return }
            running[lookup] = nil
            switch result {
            case .success(let apply):
                backoff[lookup] = nil
                backoff = backoff.filter { $0.value.trouble != .offline }   // the connection is back for the others too
                apply()
                rebuild()
            case .failure(let error):
                backoff[lookup, default: Backoff()].fail(at: now, error)
                if lookup == .popular, Self.neverLeft(error) { unsentSearch = now }
            }
            onChange()
        }
    }

    /// Waits for the lookups in progress. For the tests.
    func finishLooking() async {
        while let task = running.values.first { await task.value }
    }

    private func rebuild() {
        candidates = WalkCandidate.merge(saved: saved, popular: popular, hot: showsTrending ? trends.hot : [], events: trends.events).map { place in
            guard let known = teasers[place.placeID] else { return place }
            var copy = place
            copy.blurb = copy.blurb ?? known.blurb
            copy.notifyWorthy = copy.notifyWorthy ?? known.notifyWorthy
            copy.richness = copy.richness ?? known.richness
            return copy
        }
    }

    /// Whether a call failed before the backend could have heard of it, so it cost nothing.
    private static func neverLeft(_ error: any Error) -> Bool {
        let codes: [URLError.Code] = [.notConnectedToInternet, .dataNotAllowed, .internationalRoamingOff, .cannotFindHost,
                                      .dnsLookupFailed, .cannotConnectToHost]
        return (error as? URLError).map { codes.contains($0.code) } ?? false
    }

    /// Waits longer after each failure: 1.5 minutes, 3, 6, up to 30. With a bad connection it's 10 at most, or
    /// nothing would come up for long after it's back, and without one 5, because trying costs nothing. Those tries
    /// count on their own: they say nothing about the server, and with patchy coverage the others have to last for
    /// the day. A call the backend doesn't have is tried once an hour.
    private struct Backoff {
        private var failures = 0, offline = 0
        private(set) var until: Date?
        private(set) var trouble: WalkTrouble?

        func isOver(_ now: Date) -> Bool { until.map { now >= $0 } ?? true }

        mutating func fail(at now: Date, _ error: any Error) {
            let isMissing = error is WalkSourceMissing, isOffline = WalkPlaces.neverLeft(error)
            trouble = isMissing ? nil : isOffline ? .offline : .server
            if isOffline { offline += 1 } else { (failures, offline) = (failures + 1, 0) }
            let longest = isOffline ? 300.0 : error is URLError ? 600 : 1_800
            let wait = min(90 * pow(2, Double((isOffline ? offline : failures) - 1)), longest)
            until = now.addingTimeInterval(isMissing ? 3_600 : wait)
        }
    }
}

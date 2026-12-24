import Foundation

/// Where Walk mode looks places up. `WalkFinder` is the real one; the tests use a made-up city.
protocol WalkSource {
    /// Well-reviewed places of the chosen interests within `WalkSearchPolicy.radius`, with the
    /// teaser of any guide that has already been written.
    func popular(around point: GeoPoint, interests: [String]) async throws -> [WalkCandidate]
    /// Trending places, and events on now or starting within two hours.
    func trending(around point: GeoPoint) async throws -> (hot: [WalkCandidate], events: [WalkCandidate])
    /// Teasers for other places, such as favorites. Places without a guide are simply missing.
    func teasers(for placeIDs: [String]) async throws -> [WalkTeaser]
}

/// The backend doesn't have this call (yet), as opposed to it failing this once.
nonisolated struct WalkSourceMissing: Error {}

/// The places around the person during one walk: their own favorites, plus what the lookups found.
/// What the lookups found is kept in memory for the walk and never saved.
///
/// Popular places cost money to look up, so `refresh` only asks when the answer could lead to an
/// alert: not in quiet hours, not in a car, not right after another alert, and at most 25 times a day.
final class WalkPlaces {
    /// Every place Walk mode may alert about, one entry per place (see `WalkCandidate.merge`).
    private(set) var candidates: [WalkCandidate] = []
    /// True once the backend has answered with trending places and events.
    private(set) var hasTrending = false
    /// Called when a lookup has finished, so the new places can be compared with the position.
    var onChange: () -> Void = {}

    var saved: [WalkSavedPlace] = [] { didSet { if saved != oldValue { rebuild() } } }

    private let source: any WalkSource
    private var popular: [WalkCandidate] = []
    private var hot: [WalkCandidate] = []
    private var events: [WalkCandidate] = []
    private var teasers: [String: WalkTeaser] = [:]
    private var askedTeasers: Set<String> = []

    private var lastSearch: WalkSearchPolicy.Mark?
    private var lastTrending: (from: GeoPoint, spot: GeoPoint, date: Date)?
    private var running: [Lookup: Task<Void, Never>] = [:]
    private var backoff: [Lookup: Backoff] = [:]

    private enum Lookup { case popular, trending, teasers }

    init(source: any WalkSource) { self.source = source }

    /// Forgets what this walk found. Favorites stay, because they aren't tied to it.
    func reset() {
        running.values.forEach { $0.cancel() }
        running = [:]; backoff = [:]
        popular = []; hot = []; events = []; teasers = [:]; askedTeasers = []
        lastSearch = nil; lastTrending = nil
        rebuild()
    }

    /// The person picked other kinds of places, so the last answer doesn't fit anymore.
    func interestsChanged() {
        running[.popular]?.cancel()
        running[.popular] = nil
        popular = []
        lastSearch = nil
        rebuild()
    }

    // MARK: - Looking around

    /// Starts whichever lookups are due at this position. Each kind runs at most once at a time.
    func refresh(around fix: WalkEngine.Fix, isRiding: Bool, state: inout WalkState, calendar: Calendar = .current) {
        let now = fix.date
        let settings = state.activeSettings(at: now)
        guard fix.accuracy >= 0, fix.accuracy <= 200, settings.quietUntil(now, calendar: calendar) == nil,
              !(settings.onlyWalking && isRiding) else { return }
        let ready = WalkEngine.waitUntil(.popular, at: now, settings: settings, memory: state.memory, calendar: calendar)

        if canStart(.popular, at: now), settings.includes(.popular),
           WalkSearchPolicy.shouldSearch(at: fix.point, now: now, last: lastSearch,
                                         searchesToday: state.searches(on: now, calendar: calendar), ready: ready) {
            state.countSearch(at: now, calendar: calendar)
            let spot = fix.point.rounded(decimals: 3)
            start(.popular, at: now) { [source] in
                let found = try await source.popular(around: spot, interests: settings.interests)
                return { [self] in
                    popular = found
                    lastSearch = .init(point: spot, date: now)
                    askedTeasers.formUnion(found.compactMap(\.placeID))
                }
            }
        }

        if canStart(.trending, at: now), settings.hot || settings.events, isTrendingOld(at: fix),
           ready.map({ $0.timeIntervalSince(now) <= 60 }) ?? true {
            let spot = fix.point.rounded(decimals: 2)
            start(.trending, at: now) { [source] in
                let found = try await source.trending(around: spot)
                return { [self] in
                    (hot, events) = found
                    lastTrending = (from: fix.point, spot: spot, date: now)
                    hasTrending = true
                }
            }
        }

        if canStart(.teasers, at: now) {
            let wanted = candidates
                .filter { place in
                    place.blurb == nil && place.placeID.map { !askedTeasers.contains($0) } == true
                        && place.point.distance(to: fix.point) <= WalkSearchPolicy.radius
                        && WalkEngine.isEligible(place, at: now, settings: settings, memory: state.memory)
                }
                .sorted { $0.point.distance(to: fix.point) < $1.point.distance(to: fix.point) }
                .prefix(40).compactMap(\.placeID)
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

    /// Meters the person can still walk before popular places have to be looked up again. Nil when no
    /// lookup is coming up: they're switched off, today's are used up, or the last one just failed.
    func metersToNextSearch(from fix: WalkEngine.Fix, state: WalkState, calendar: Calendar = .current) -> Double? {
        guard state.settings.includes(.popular), backoff[.popular]?.isOver(fix.date) ?? true,
              state.searches(on: fix.date, calendar: calendar) < WalkSearchPolicy.perDay else { return nil }
        guard let lastSearch else { return 0 }
        return max(0, WalkSearchPolicy.moveBeforeRefresh - lastSearch.point.distance(to: fix.point))
    }

    /// Trending places are asked for by a spot rounded to about 1 km, so a new answer needs a new
    /// spot. The 300 m keep someone strolling along the line between two spots from asking each time.
    private func isTrendingOld(at fix: WalkEngine.Fix) -> Bool {
        guard let last = lastTrending else { return true }
        return fix.date.timeIntervalSince(last.date) > 20 * 60
            || (last.spot != fix.point.rounded(decimals: 2) && last.from.distance(to: fix.point) >= 300)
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
                apply()
                rebuild()
            case .failure(let error):
                backoff[lookup, default: Backoff()].fail(at: now, isMissing: error is WalkSourceMissing)
            }
            onChange()
        }
    }

    /// Waits for the lookups in progress. For the tests.
    func finishLooking() async {
        while let task = running.values.first { await task.value }
    }

    private func rebuild() {
        candidates = WalkCandidate.merge(saved: saved, popular: popular, hot: hot, events: events).map { place in
            guard let known = place.placeID.flatMap({ teasers[$0] }) else { return place }
            var copy = place
            copy.blurb = copy.blurb ?? known.blurb
            copy.notifyWorthy = copy.notifyWorthy ?? known.notifyWorthy
            copy.richness = copy.richness ?? known.richness
            return copy
        }
    }

    /// Waits longer after each failure: 1.5 minutes, 3, 6, up to 30. A call the backend doesn't have
    /// is tried once an hour.
    private struct Backoff {
        private var failures = 0
        private var until: Date?

        func isOver(_ now: Date) -> Bool { until.map { now >= $0 } ?? true }

        mutating func fail(at now: Date, isMissing: Bool) {
            failures += 1
            until = now.addingTimeInterval(isMissing ? 3_600 : min(90 * pow(2, Double(failures - 1)), 1_800))
        }
    }
}

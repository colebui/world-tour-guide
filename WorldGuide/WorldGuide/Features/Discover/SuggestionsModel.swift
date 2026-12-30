import CoreLocation
import Foundation
import Observation
import OSLog

/// Discover's city and its rows of places, one per interest. The city is wherever the person is, or one they picked to
/// plan a trip. Rows are kept for the session, so coming back is instant.
///
/// A row has the well-known places, which cost nothing. Behind them comes what Google finds, but only after a tap.
@Observable
final class SuggestionsModel {
    enum RowState: Equatable {
        case loading
        case loaded([Place])
        case failed(PlacesProblem)
    }

    /// How far Google is with a row.
    enum SearchState: Equatable {
        case running, done
        case failed(PlacesProblem)
    }

    /// No row yet means nobody has asked for it.
    private(set) var rows: [Interest: RowState] = [:]
    /// Nothing yet means Google could be asked for more.
    private(set) var searches: [Interest: SearchState] = [:]
    private(set) var center: CLLocationCoordinate2D?
    /// "Lisbon, Portugal". Nil until Apple names the spot.
    private(set) var city: String?
    /// True when looking at a picked city instead of where the person is.
    private(set) var isElsewhere = false
    /// Changes with every new city, which leaves only the rows already known there. Views load theirs when it does.
    private(set) var visit = 0
    /// The last of those that began with a tap on a city. The others begin by themselves, when the person moves.
    private(set) var pickedVisit = 0
    /// Changes when everything is about another place, so pages start over. After a short move they don't.
    private(set) var arrival = 0
    /// Changes when there are tokens again for what someone has asked for. The page of that kind then asks once more.
    private(set) var refills = 0

    var cityName: String? { city?.split(separator: ",").first.map(String.init) }

    /// Called with each new center, so whatever else depends on the city can follow. `isClose` after a short ride.
    @ObservationIgnored var onCenterChange: ((_ center: CLLocationCoordinate2D, _ isClose: Bool) -> Void)?

    @ObservationIgnored private let source: any PlacesSource
    /// How much longer each pause gets, for tests.
    @ObservationIgnored private let step: Duration
    @ObservationIgnored private var cache: [String: Found] = [:]
    /// The same for the rows on screen.
    @ObservationIgnored private var found: [Interest: Found] = [:]
    @ObservationIgnored private var loads: [Interest: Task<Void, Never>] = [:]
    /// Until a row that lacks something is asked for again, by its key in the cache.
    @ObservationIgnored private var pauses: [String: RetryPause] = [:]
    /// What a plan has waited for, by the same key.
    @ObservationIgnored private var planned: Set<String> = []
    /// What couldn't be asked for the last time, because there was no connection. If no plan has waited for it yet, the next
    /// one does.
    @ObservationIgnored private var unasked: Set<String> = []
    /// Google's answers that are on their way, by the same key. They take tokens, so they go on when someone looks at
    /// another city, and still count when they come back.
    @ObservationIgnored private var searchTasks: [String: Task<Void, Never>] = [:]
    /// Rows from before a short move, or with only some of their places. They're asked for again when they come into view (see
    /// `load`), and stay until the new places are here, so nothing jumps under someone's eyes.
    @ObservationIgnored private var outdated: Set<Interest> = []
    /// Where the person was when their own city was last shown.
    @ObservationIgnored private var home: CLLocationCoordinate2D?
    /// Moving less than this keeps the current city.
    private static let sameCity: CLLocationDistance = 2_500
    /// How far around the center a row looks, and how many well-known places it takes. Google's half is as big
    /// (`popularPlaces` in functions/src/places.ts).
    private static let reach: CLLocationDistance = 4_000, most = 12
    /// With fewer places than this, a row isn't enough for someone who has asked for that kind.
    private static let few = 4

    /// What there is for one interest around one spot.
    private struct Found {
        var known: [Place] = []
        /// There can be more known ones.
        var isPart = true
        /// From here, or from a short ride away when someone asked for them there.
        var google: [Place] = []
        /// Google has answered about this very spot.
        var isSearched = false

        /// What Google knows about a place is newer, and it has a rating.
        var places: [Place] {
            let news = Dictionary(google.map { ($0.id, $0) }) { first, _ in first }, ids = Set(known.map(\.id))
            return known.map { news[$0.id] ?? $0 } + google.filter { !ids.contains($0.id) }
        }
    }

    init(source: any PlacesSource, step: Duration = RetryPause.step) {
        self.source = source
        self.step = step
    }

    // MARK: - Which city

    /// Follows the person around, unless they picked another city.
    func personMoved(to coordinate: CLLocationCoordinate2D) {
        guard !isElsewhere else { return }
        if let center, center.distance(to: coordinate) < Self.sameCity { return }
        go(to: coordinate, city: nil, isElsewhere: false, isPicked: false)
    }

    /// Looks at another city.
    func explore(_ coordinate: CLLocationCoordinate2D, named city: String?) {
        go(to: coordinate, city: city, isElsewhere: true, isPicked: true)
    }

    /// Back to where the person is, with the rows they had there.
    func returnHome(to coordinate: CLLocationCoordinate2D, city: String?) {
        let sameHome = home.flatMap { $0.distance(to: coordinate) < Self.sameCity ? $0 : nil }
        go(to: sameHome ?? coordinate, city: city, isElsewhere: false, isPicked: true)
    }

    /// True once the person has moved on since a tap on that `visit`. Then Google waits for the next one: on a ride every new
    /// spot would take tokens, for as long as a page is open. Picking a city is a tap too.
    func hasMovedOn(since visit: Int) -> Bool { self.visit != max(visit, pickedVisit) }

    private func go(to coordinate: CLLocationCoordinate2D, city: String?, isElsewhere: Bool, isPicked: Bool) {
        // A few streets on, what's on screen still fits.
        let isClose = !isElsewhere && !self.isElsewhere && (center?.distance(to: coordinate) ?? .infinity) < NearbyRequest.reach
        self.isElsewhere = isElsewhere
        if !isElsewhere { home = coordinate }
        if let center, center.distance(to: coordinate) < 10 { return }   // already there
        center = coordinate
        if city != nil || !isClose { self.city = city }
        visit += 1
        if isPicked { pickedVisit = visit }
        if !isClose { arrival += 1 }
        let known = Interest.allCases.reduce(into: [Interest: Found]()) { known, interest in
            known[interest] = cache[Self.cacheKey(interest, coordinate)]
        }
        // Many short moves add up, so only rows with places near here. An empty one may stay with them.
        var kept = rows.filter { row in
            guard isClose, case .loaded(let places) = row.value else { return false }
            return places.isEmpty || places.contains { $0.coordinate.distance(to: coordinate) < NearbyRequest.reach }
        }
        if kept.values.allSatisfy({ $0 == .loaded([]) }) { kept = [:] }
        rows = kept.merging(known.mapValues { .loaded($0.places) }) { $1 }
        outdated = Set(kept.keys).subtracting(known.keys).union(known.filter(\.value.isPart).keys)
        found = found.filter { outdated.contains($0.key) }.merging(known) { $1 }
        searches = found.filter(\.value.isSearched).mapValues { _ in .done }
        for interest in Interest.allCases where searchTasks[Self.cacheKey(interest, coordinate)] != nil { searches[interest] = .running }
        loads = [:]
        onCenterChange?(coordinate, isClose)
        guard city == nil else { return }
        let visit = visit
        Task {
            let name = await UserLocation.cityName(at: coordinate)
            if visit == self.visit { self.city = name }   // no name is better than the last city's
        }
    }

    // MARK: - Rows

    /// Loads a row unless it's here or on its way. One that failed is asked for again. One that lacks something is too, after
    /// a pause, or `atOnce` for someone who needs it. The request belongs to this model, so leaving the screen doesn't stop it.
    func load(_ interest: Interest, atOnce: Bool = false) {
        guard let center else { return }
        let isOutdated = outdated.remove(interest) != nil
        switch rows[interest] {
        case .loading: return
        case .loaded where !isOutdated: return
        default: break
        }
        let key = Self.cacheKey(interest, center), isTooSoon = !atOnce && pauses[key]?.isOver(step) == false
        if let found = cache[key], !found.isPart || isTooSoon { return show(found, for: interest) }
        if !isOutdated {
            rows[interest] = .loading
        } else if isTooSoon {   // its places are from before a short move, and stay on screen
            outdated.insert(interest)
            return
        }
        pauses[key, default: RetryPause()].begin()
        let visit = visit
        loads[interest] = Task {
            defer { pauses[key]?.end() }
            do {
                let answer = try await source.known(for: interest, around: center, radius: Self.reach, most: Self.most)
                unasked.remove(key)
                var found = cache[key] ?? Found()
                found.known = answer.places
                found.isPart = answer.isPart
                if visit == self.visit, !found.isSearched {   // nobody should have to ask twice for what's still close by
                    found.google = self.found[interest]?.google.filter { $0.coordinate.distance(to: center) < Self.reach } ?? []
                }
                cache[key] = found
                guard key == keyHere(interest) else { return }   // they may have looked at another city meanwhile
                // Google may only have been asked because so few had come. With enough before, someone has tapped for more.
                if case .failed? = searches[interest], allPlaces(for: [interest]).count < Self.few, found.places.count >= Self.few {
                    searches[interest] = nil
                }
                show(found, for: interest)
            } catch {
                Logger.network.error("discover row: \(error.localizedDescription, privacy: .public)")
                // After a time-out, they have waited long enough.
                let isOffline = PlacesProblem(error) == .unavailable && (error as? URLError)?.code != .timedOut
                if isOffline { unasked.insert(key) } else { unasked.remove(key) }
                guard visit == self.visit else { return }
                // Google's places can have come meanwhile.
                if case .loaded? = rows[interest] { outdated.insert(interest) } else { rows[interest] = .failed(PlacesProblem(error)) }
            }
        }
    }

    private func show(_ found: Found, for interest: Interest) {
        self.found[interest] = found
        rows[interest] = .loaded(found.places)
        if found.isPart { outdated.insert(interest) }
        if found.isSearched { searches[interest] = .done } else if searches[interest] == .done { searches[interest] = nil }
    }

    /// Someone wants more places in a row. That takes tokens, so only a tap may lead here.
    func search(_ interest: Interest) {
        guard let row = rows[interest], row != .loading else { return }
        load(interest, atOnce: true)   // after a short ride the well-known places here may still be missing, or they didn't come
        askGoogle(for: interest)
    }

    private func askGoogle(for interest: Interest) {
        guard let center, searches[interest] != .running, searches[interest] != .done else { return }
        searches[interest] = .running
        let key = Self.cacheKey(interest, center), known = loads[interest]
        searchTasks[key] = Task {
            do {
                let places = try await source.popular(for: interest, around: center)
                if cache[key] == nil { await known?.value }   // those come first in the row
                var found = cache[key] ?? Found()
                found.google = places
                found.isSearched = true
                cache[key] = found
                if key == keyHere(interest) { show(found, for: interest) }
            } catch {
                Logger.network.error("discover search: \(error.localizedDescription, privacy: .public)")
                if key == keyHere(interest) { searches[interest] = .failed(PlacesProblem(error)) }
            }
            searchTasks[key] = nil
        }
    }

    /// There are tokens again, so nothing should say that there aren't any.
    func allowSearches() {
        let allowed = searches.filter { $0.value != .failed(.limited(.monthly)) }
        guard allowed.count < searches.count else { return }
        searches = allowed
        refills += 1
    }

    /// Asks again for rows that didn't come. After a short move such a row still shows the places from before. The city's
    /// name may be missing for the same reason.
    func retry(_ interests: [Interest]) {
        if city == nil, let center {
            let visit = visit
            Task { if let name = await UserLocation.cityName(at: center), visit == self.visit { city = name } }
        }
        for interest in interests where loads[interest] != nil || here(interest) != nil {
            // Google was only asked because the known places didn't come.
            if case .failed? = rows[interest], case .failed? = searches[interest] { searches[interest] = nil }
            load(interest, atOnce: true)
        }
    }

    /// Loads these rows and waits until they're here.
    func loadAll(_ interests: [Interest]) async {
        for interest in interests { load(interest) }
        for interest in interests { await loads[interest]?.value }
    }

    /// For someone who has tapped for these kinds of places, or for a plan with them. Where few are known, or none came,
    /// Google is asked too, unless they have moved on since that tap (`hasMovedOn`).
    ///
    /// A page shows what comes later. A plan can't, so it also waits for the rest where there are enough: the best-known places
    /// can be among those. Most of it comes with the second answer. The next messages to the planner take what's there by then,
    /// or each of them would have to wait. Without a connection there was nothing to wait for, so the next one does.
    func loadEnough(_ interests: [Interest], asksGoogle: Bool = true, isForPlan: Bool = false) async {
        func needsGoogle(_ interest: Interest) -> Bool { asksGoogle && hasFew(interest, isForPlan: isForPlan) }
        let start = visit, first = isForPlan ? interests.filter { !planned.contains(keyHere($0) ?? "") } : []
        for interest in interests { load(interest, atOnce: first.contains(interest) || needsGoogle(interest)) }
        for interest in interests where needsGoogle(interest) || here(interest) == nil { await loads[interest]?.value }
        if start == visit {   // also after a tap on Stop: the next message can use it
            for interest in first where here(interest)?.isPart == true { load(interest, atOnce: true) }
            for interest in first { await loads[interest]?.value }
            for interest in interests where rows[interest] == .loading { await loads[interest]?.value }   // came into view meanwhile
        }
        if start == visit, !Task.isCancelled {
            planned.formUnion(first.filter { here($0) != nil }.compactMap(keyHere).filter { !unasked.contains($0) })
            for interest in interests where needsGoogle(interest) { askGoogle(for: interest) }
            for interest in interests { await keyHere(interest).flatMap { searchTasks[$0] }?.value }
            for interest in interests where rows[interest] == .loading { await loads[interest]?.value }   // came into view again
        }
        // They're in another city meanwhile. A page starts over by itself then.
        if start != visit, isForPlan, !Task.isCancelled { await loadEnough(interests, isForPlan: true) }
    }

    /// For a page that stays open: asks for what's missing after each pause, also when it still shows the places from before a
    /// short ride. Not once Google's places from here are there, because they would move down.
    func loadRest(_ interest: Interest) async {
        while case .loaded? = rows[interest], here(interest)?.isPart != false, here(interest)?.isSearched != true {
            try? await Task.sleep(for: step)
            guard !Task.isCancelled else { return }
            load(interest)
        }
    }

    /// There are only a few places, and Google could have more.
    private func hasFew(_ interest: Interest, isForPlan: Bool) -> Bool {
        switch rows[interest] {
        case .failed(.unavailable): false   // without a connection, Google can't be asked either
        case .failed(.limited(.tooFast)): isForPlan   // in a minute they come, and take no tokens, but a plan doesn't wait
        default: searches[interest] != .done && allPlaces(for: [interest]).count < Self.few
        }
    }

    /// Google found some of the places in this row. After a short ride, that can have been at the last spot.
    func hasGoogle(_ interest: Interest) -> Bool { found[interest]?.google.isEmpty == false }

    /// Everything loaded for this city, best first, without repeats. The trip planner builds on it.
    func allPlaces(for interests: [Interest]) -> [Place] {
        var seen = Set<String>()
        return interests.flatMap { interest -> [Place] in
            if case .loaded(let places)? = rows[interest] { places } else { [] }
        }
        .filter { seen.insert($0.id).inserted }
    }

    /// What has come so far for a row around here.
    private func here(_ interest: Interest) -> Found? { keyHere(interest).flatMap { cache[$0] } }

    private func keyHere(_ interest: Interest) -> String? { center.map { Self.cacheKey(interest, $0) } }

    /// About a 1 km grid, so small moves reuse a row.
    private static func cacheKey(_ interest: Interest, _ c: CLLocationCoordinate2D) -> String {
        "\(interest.rawValue)|\(Int((c.latitude * 100).rounded()))|\(Int((c.longitude * 100).rounded()))"
    }
}

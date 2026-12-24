import CoreLocation
import Foundation
import Observation
import OSLog

/// Discover's city and its rows of popular places, one per interest. The city is wherever the person
/// is, or one they picked to plan a trip. Rows are kept for the session, so coming back is instant.
@Observable
final class SuggestionsModel {
    enum RowState: Equatable {
        case loading
        case loaded([Place])
        case failed
    }

    /// No row yet means nobody has asked for it.
    private(set) var rows: [Interest: RowState] = [:]
    private(set) var center: CLLocationCoordinate2D?
    /// "Lisbon, Portugal". Nil until Apple names the spot.
    private(set) var city: String?
    /// True when looking at a picked city instead of where the person is.
    private(set) var isElsewhere = false
    /// Changes with every new city, which empties the rows. Views load theirs again when it does.
    private(set) var visit = 0

    var cityName: String? { city?.split(separator: ",").first.map(String.init) }

    /// Called with each new center, so whatever else depends on the city can follow.
    @ObservationIgnored var onCenterChange: ((CLLocationCoordinate2D) -> Void)?

    @ObservationIgnored private let source: any PlacesSource
    @ObservationIgnored private var cache: [String: [Place]] = [:]
    @ObservationIgnored private var loads: [Interest: Task<Void, Never>] = [:]
    /// Where the person was when their own city was last shown.
    @ObservationIgnored private var home: CLLocationCoordinate2D?
    /// Moving less than this keeps the current city.
    private static let sameCity: CLLocationDistance = 2_500

    init(source: any PlacesSource) { self.source = source }

    // MARK: - Which city

    /// Follows the person around, unless they picked another city.
    func personMoved(to coordinate: CLLocationCoordinate2D) {
        guard !isElsewhere else { return }
        if let center, center.distance(to: coordinate) < Self.sameCity { return }
        go(to: coordinate, city: nil, isElsewhere: false)
    }

    /// Looks at another city.
    func explore(_ coordinate: CLLocationCoordinate2D, named city: String?) {
        go(to: coordinate, city: city, isElsewhere: true)
    }

    /// Back to where the person is, with the rows they had there.
    func returnHome(to coordinate: CLLocationCoordinate2D, city: String?) {
        let sameHome = home.flatMap { $0.distance(to: coordinate) < Self.sameCity ? $0 : nil }
        go(to: sameHome ?? coordinate, city: city, isElsewhere: false)
    }

    private func go(to coordinate: CLLocationCoordinate2D, city: String?, isElsewhere: Bool) {
        self.isElsewhere = isElsewhere
        if !isElsewhere { home = coordinate }
        if let center, center.distance(to: coordinate) < 10 { return }   // already there
        center = coordinate
        self.city = city
        visit += 1
        rows = [:]
        loads = [:]
        onCenterChange?(coordinate)
        guard city == nil else { return }
        let visit = visit
        Task {
            let name = await UserLocation.cityName(at: coordinate)
            if visit == self.visit { self.city = name }
        }
    }

    // MARK: - Rows

    /// Loads a row unless it's here or on its way. One that failed is asked for again. The request
    /// belongs to this model, so leaving the screen doesn't stop it.
    func load(_ interest: Interest) {
        guard let center else { return }
        switch rows[interest] {
        case .loading, .loaded: return
        case .failed, nil: break
        }
        let key = Self.cacheKey(interest, center)
        if let places = cache[key] {
            rows[interest] = .loaded(places)
            return
        }
        rows[interest] = .loading
        let visit = visit
        loads[interest] = Task {
            do {
                let places = try await source.popular(for: interest, around: center)
                cache[key] = places
                if visit == self.visit { rows[interest] = .loaded(places) }
            } catch {
                Logger.network.error("discover row: \(error.localizedDescription, privacy: .public)")
                if visit == self.visit { rows[interest] = .failed }
            }
        }
    }

    /// Loads these rows and waits until they're here.
    func loadAll(_ interests: [Interest]) async {
        for interest in interests { load(interest) }
        for interest in interests { await loads[interest]?.value }
    }

    /// Everything loaded for this city, best first, without repeats. The trip planner builds on it.
    func allPlaces(for interests: [Interest]) -> [Place] {
        var seen = Set<String>()
        return interests.flatMap { interest -> [Place] in
            if case .loaded(let places)? = rows[interest] { places } else { [] }
        }
        .filter { seen.insert($0.id).inserted }
    }

    /// About a 1 km grid, so small moves reuse a row.
    private static func cacheKey(_ interest: Interest, _ c: CLLocationCoordinate2D) -> String {
        "\(interest.rawValue)|\(Int((c.latitude * 100).rounded()))|\(Int((c.longitude * 100).rounded()))"
    }
}

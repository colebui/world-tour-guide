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

    private(set) var rows: [Interest: RowState] = [:]
    private(set) var center: CLLocationCoordinate2D?
    /// "Lisbon, Portugal". Nil until Apple names the spot.
    private(set) var city: String?
    /// True when looking at a picked city instead of where the person is.
    private(set) var isElsewhere = false

    var cityName: String? { city?.split(separator: ",").first.map(String.init) }

    /// Called with each new center, so whatever else depends on the city can follow.
    @ObservationIgnored var onCenterChange: ((CLLocationCoordinate2D) -> Void)?

    @ObservationIgnored private let source: any PlacesSource
    @ObservationIgnored private var cache: [String: [Place]] = [:]
    /// Moving less than this keeps the current city.
    private static let sameCity: CLLocationDistance = 2_500

    init(source: any PlacesSource) { self.source = source }

    /// Follows the person around, unless they picked another city.
    func personMoved(to coordinate: CLLocationCoordinate2D) {
        guard !isElsewhere else { return }
        if let center, center.distance(to: coordinate) < Self.sameCity { return }
        setCenter(coordinate, city: nil, isElsewhere: false)
    }

    /// Looks at another city.
    func explore(_ coordinate: CLLocationCoordinate2D, named city: String?) {
        setCenter(coordinate, city: city, isElsewhere: true)
    }

    func returnHome(to coordinate: CLLocationCoordinate2D, city: String?) {
        setCenter(coordinate, city: city, isElsewhere: false)
    }

    private func setCenter(_ coordinate: CLLocationCoordinate2D, city: String?, isElsewhere: Bool) {
        center = coordinate
        self.isElsewhere = isElsewhere
        self.city = city
        rows = [:]
        onCenterChange?(coordinate)
        guard city == nil else { return }
        Task {
            let name = await UserLocation.cityName(at: coordinate)
            if center?.latitude == coordinate.latitude, center?.longitude == coordinate.longitude { self.city = name }
        }
    }

    /// Loads the rows that aren't there yet, all at the same time.
    func load(_ interests: [Interest]) async {
        guard let center else { return }
        await withTaskGroup(of: Void.self) { group in
            for interest in interests where rows[interest] == nil {
                group.addTask { await self.loadRow(interest, center: center) }
            }
        }
    }

    func retry(_ interest: Interest) async {
        rows[interest] = nil
        await load([interest])
    }

    private func loadRow(_ interest: Interest, center: CLLocationCoordinate2D) async {
        let key = Self.cacheKey(interest, center)
        if let places = cache[key] {
            rows[interest] = .loaded(places)
            return
        }
        rows[interest] = .loading
        do {
            let places = try await source.popular(for: interest, around: center)
            cache[key] = places
            guard isCurrent(center) else { return }
            rows[interest] = .loaded(places)
        } catch {
            guard isCurrent(center) else { return }
            Logger.network.error("discover row: \(error.localizedDescription, privacy: .public)")
            // A row that was cancelled by leaving the screen should load again next time.
            rows[interest] = Task.isCancelled || (error as? URLError)?.code == .cancelled ? nil : .failed
        }
    }

    private func isCurrent(_ coordinate: CLLocationCoordinate2D) -> Bool {
        center?.latitude == coordinate.latitude && center?.longitude == coordinate.longitude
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

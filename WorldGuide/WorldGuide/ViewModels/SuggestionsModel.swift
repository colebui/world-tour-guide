import Foundation
import Combine
import CoreLocation
import MapKit

/// State for the Explore tab's suggestions: which interests the traveler picked (saved on device),
/// the city being explored, and one row of popular places per interest.
///
/// The city is wherever the traveler is, or the city they last searched for on the map, so they can
/// plan a trip before they arrive. Rows are cached per city for the session, so switching tabs or
/// toggling an interest back on costs no extra Google calls.
@MainActor
final class SuggestionsModel: ObservableObject {
    enum RowState: Equatable {
        case loading
        case loaded([Suggestion])
        case failed
    }

    @Published var selected: [Interest] {
        didSet { UserDefaults.standard.set(selected.map(\.rawValue), forKey: Self.interestsKey) }
    }
    @Published private(set) var rows: [Interest: RowState] = [:]
    @Published private(set) var center: CLLocationCoordinate2D?
    /// e.g. "Lisbon, Portugal". Nil until reverse geocoding finishes.
    @Published private(set) var cityWithContext: String?
    /// True when exploring a searched city rather than where the traveler is.
    @Published private(set) var isRemote = false

    /// Short city name for titles, e.g. "Lisbon".
    var cityName: String? {
        cityWithContext?.split(separator: ",").first.map { String($0).trimmingCharacters(in: .whitespaces) }
    }

    /// Every suggestion loaded for the current city, best first, de-duplicated. Grounds the chat.
    var allSuggestions: [Suggestion] {
        var seen = Set<String>()
        return selected.flatMap { interest -> [Suggestion] in
            if case .loaded(let list) = rows[interest] { return list }
            return []
        }
        .filter { seen.insert($0.id).inserted }
    }

    private static let interestsKey = "exploreInterests"
    /// Moving the center less than this keeps the current rows.
    private static let sameCityMeters: CLLocationDistance = 2_500

    private let places = PlacesService()
    private var cache: [String: [Suggestion]] = [:]
    private var inFlight: Set<Interest> = []

    init() {
        let saved = (UserDefaults.standard.array(forKey: Self.interestsKey) as? [String])?
            .compactMap(Interest.init(rawValue:))
        selected = saved ?? Interest.defaults
    }

    func isSelected(_ interest: Interest) -> Bool { selected.contains(interest) }

    /// Turns an interest on or off. A newly picked one loads its row; order follows `Interest.allCases`.
    func toggle(_ interest: Interest) {
        if let i = selected.firstIndex(of: interest) {
            selected.remove(at: i)
        } else {
            selected = Interest.allCases.filter { $0 == interest || selected.contains($0) }
            Task { await load([interest]) }
        }
    }

    /// Sets the area to explore. Ignored when it's within the same city as the current one.
    /// `remote` marks a searched city (vs. the traveler's own location).
    func setCenter(_ coordinate: CLLocationCoordinate2D, remote: Bool, force: Bool = false) {
        if !force, let center,
           CLLocation(latitude: center.latitude, longitude: center.longitude)
               .distance(from: CLLocation(latitude: coordinate.latitude, longitude: coordinate.longitude)) < Self.sameCityMeters {
            return
        }
        center = coordinate
        isRemote = remote
        cityWithContext = nil
        rows = [:]
        inFlight = []
        Task {
            await geocode(coordinate)
            await load(selected)
        }
    }

    /// Loads the rows that aren't loaded yet (all of them concurrently).
    func load(_ interests: [Interest]) async {
        guard let center else { return }
        let todo = interests.filter { interest in
            if inFlight.contains(interest) { return false }
            if case .loaded = rows[interest] { return false }
            return true
        }
        guard !todo.isEmpty else { return }
        await withTaskGroup(of: Void.self) { group in
            for interest in todo {
                group.addTask { await self.loadRow(interest, center: center) }
            }
        }
    }

    func retry(_ interest: Interest) {
        rows[interest] = nil
        Task { await load([interest]) }
    }

    private func loadRow(_ interest: Interest, center: CLLocationCoordinate2D) async {
        let key = Self.cacheKey(interest, center)
        if let cached = cache[key] {
            rows[interest] = .loaded(cached)
            return
        }
        inFlight.insert(interest)
        rows[interest] = .loading
        defer { inFlight.remove(interest) }
        do {
            let list = try await places.suggestions(for: interest, latitude: center.latitude, longitude: center.longitude)
            guard self.center.map({ Self.cacheKey(interest, $0) }) == key else { return }  // city changed
            cache[key] = list
            rows[interest] = .loaded(list)
        } catch {
            print("suggestions error (\(interest.rawValue)): \(error)")
            guard self.center.map({ Self.cacheKey(interest, $0) }) == key else { return }
            rows[interest] = .failed
        }
    }

    private func geocode(_ coordinate: CLLocationCoordinate2D) async {
        let location = CLLocation(latitude: coordinate.latitude, longitude: coordinate.longitude)
        guard let request = MKReverseGeocodingRequest(location: location),
              let items = try? await request.mapItems,
              let city = items.first?.addressRepresentations?.cityWithContext
        else { return }
        if center?.latitude == coordinate.latitude, center?.longitude == coordinate.longitude {
            cityWithContext = city
        }
    }

    /// ~1 km grid, so tiny location jitter reuses the cache.
    private static func cacheKey(_ interest: Interest, _ c: CLLocationCoordinate2D) -> String {
        "\(interest.rawValue)|\((c.latitude * 100).rounded())|\((c.longitude * 100).rounded())"
    }
}

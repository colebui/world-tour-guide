import Combine
import CoreLocation
import MapKit
import Observation

/// Where the person is, for the screens: coordinate, permission and city name. It listens to
/// `LocationManager`, which does the actual tracking.
@Observable
final class UserLocation {
    private(set) var coordinate: CLLocationCoordinate2D?
    private(set) var authorization: CLAuthorizationStatus = .notDetermined
    /// "Lisbon, Portugal"
    private(set) var city: String?

    /// The last position that was exact to about a block. It can be from a while ago, because on the subway and in
    /// basements there's none. `coordinate` can come from a cell tower then, more than a kilometer off.
    @ObservationIgnored private(set) var lastExact: CLLocation?
    @ObservationIgnored private let manager: LocationManager?
    @ObservationIgnored private var subscriptions: Set<AnyCancellable> = []
    @ObservationIgnored private var cityCenter: CLLocation?
    /// Called on the first fix and whenever the person has moved a few meters.
    @ObservationIgnored var onMove: ((CLLocationCoordinate2D) -> Void)?

    init(manager: LocationManager) {
        self.manager = manager
        authorization = manager.authorization
        manager.$authorization
            .sink { [weak self] status in self?.authorization = status }
            .store(in: &subscriptions)
        manager.$location
            .compactMap { $0 }
            .sink { [weak self] location in self?.moved(to: location) }
            .store(in: &subscriptions)
    }

    /// A fixed place to stand, for demo mode and tests.
    init(fixed coordinate: CLLocationCoordinate2D, city: String) {
        manager = nil
        self.coordinate = coordinate
        self.city = city
        authorization = .authorizedWhenInUse
    }

    var isAllowed: Bool { authorization == .authorizedWhenInUse || authorization == .authorizedAlways }
    var isDenied: Bool { authorization == .denied || authorization == .restricted }
    var cityName: String? { city?.split(separator: ",").first.map(String.init) }

    func requestPermission() { manager?.requestPermission() }

    func distance(to place: Place) -> CLLocationDistance? {
        guard let coordinate, place.isLocated else { return nil }
        return coordinate.distance(to: place.coordinate)
    }

    /// "350 ft" or "2.4 mi". Nothing when the place is in another city, where it means little.
    func distanceText(to place: Place) -> String? {
        distance(to: place).flatMap { $0 < 50_000 ? DistanceText.short($0) : nil }
    }

    private func moved(to location: CLLocation) {
        if (0...150).contains(location.horizontalAccuracy) { lastExact = location }
        // Ignore jitter: every change here redraws distances on screen.
        if let coordinate, coordinate.distance(to: location.coordinate) < 8 { return }
        coordinate = location.coordinate
        onMove?(location.coordinate)
        if cityCenter.map({ $0.distance(from: location) > 5_000 }) ?? true {
            cityCenter = location
            Task { if let name = await Self.cityName(at: location.coordinate) { city = name } }
        }
    }

    /// "Lisbon, Portugal" for a coordinate, from Apple. For that it's enough to know where it is to about 100 m.
    static func cityName(at coordinate: CLLocationCoordinate2D) async -> String? {
        let spot = GeoPoint(coordinate).rounded(decimals: 3)
        let location = CLLocation(latitude: spot.lat, longitude: spot.lng)
        guard let request = MKReverseGeocodingRequest(location: location), let item = try? await request.mapItems.first,
              let address = item.addressRepresentations, let name = address.cityWithContext else { return nil }
        return CityName.asSpoken(name, country: address.regionName, region: address.region, zone: item.timeZone)
    }
}

nonisolated extension CLLocationCoordinate2D {
    func distance(to other: CLLocationCoordinate2D) -> CLLocationDistance {
        CLLocation(latitude: latitude, longitude: longitude)
            .distance(from: CLLocation(latitude: other.latitude, longitude: other.longitude))
    }
}

import Combine
import CoreLocation
import OSLog

/// Follows the phone's location while the app is open, to center the map and find places nearby.
/// Walk mode has a tracker of its own.
@MainActor
final class LocationManager: NSObject, ObservableObject, CLLocationManagerDelegate {
    private let manager = CLLocationManager()

    @Published var location: CLLocation?
    @Published var authorization: CLAuthorizationStatus = .notDetermined

    override init() {
        super.init()
        manager.delegate = self
        manager.desiredAccuracy = kCLLocationAccuracyHundredMeters
        authorization = manager.authorizationStatus
        // Where the phone was a moment ago, until it knows better.
        if let last = manager.location, Self.isRecent(last) { location = last }
    }

    func requestPermission() {
        manager.requestWhenInUseAuthorization()
    }

    /// Longer ago, the phone might have been in another city.
    private nonisolated static func isRecent(_ location: CLLocation) -> Bool { location.timestamp.timeIntervalSinceNow > -300 }

    func start() {
        manager.startUpdatingLocation()
    }

    // MARK: - CLLocationManagerDelegate

    nonisolated func locationManagerDidChangeAuthorization(_ manager: CLLocationManager) {
        let status = manager.authorizationStatus
        Task { @MainActor in
            self.authorization = status
            if status == .authorizedWhenInUse || status == .authorizedAlways {
                manager.startUpdatingLocation()
            }
        }
    }

    nonisolated func locationManager(_ manager: CLLocationManager, didUpdateLocations locations: [CLLocation]) {
        guard let latest = locations.last, Self.isRecent(latest) else { return }   // the first can be an old one
        Task { @MainActor in self.location = latest }
    }

    nonisolated func locationManager(_ manager: CLLocationManager, didFailWithError error: Error) {
        Logger.app.error("location: \(error.localizedDescription, privacy: .public)")
    }
}

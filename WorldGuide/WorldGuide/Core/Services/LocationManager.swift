import Combine
import CoreLocation
import OSLog
import UIKit

/// Follows the phone's location while the app is on screen, to center the map and find places nearby.
/// Walk mode has a tracker of its own, which keeps the app running in the background. This one would
/// then only use up the battery.
@MainActor
final class LocationManager: NSObject, ObservableObject, CLLocationManagerDelegate {
    private let manager = CLLocationManager()

    @Published var location: CLLocation?
    @Published var authorization: CLAuthorizationStatus = .notDetermined
    /// iOS can also start the app in the background, when someone uses a button on an alert.
    private var isOnScreen = false

    override init() {
        super.init()
        manager.delegate = self
        manager.desiredAccuracy = kCLLocationAccuracyHundredMeters
        authorization = manager.authorizationStatus
        // Where the phone was a moment ago, until it knows better.
        if let last = manager.location, Self.isRecent(last) { location = last }
        let center = NotificationCenter.default
        _ = center.addObserver(forName: UIApplication.didEnterBackgroundNotification, object: nil, queue: nil) { [weak self] _ in
            MainActor.assumeIsolated { self?.goAway() }
        }
        // Coming back from the background, the first one is sooner. At launch only the second one is certain.
        for name in [UIApplication.willEnterForegroundNotification, UIApplication.didBecomeActiveNotification] {
            _ = center.addObserver(forName: name, object: nil, queue: nil) { [weak self] _ in
                MainActor.assumeIsolated { self?.comeBack() }
            }
        }
    }

    private func goAway() {
        isOnScreen = false
        manager.stopUpdatingLocation()
    }

    /// Begins with the position Walk mode got a moment ago. Otherwise directions from an alert would
    /// start where the person last had the app open.
    private func comeBack() {
        guard !isOnScreen else { return }
        isOnScreen = true
        guard [.authorizedWhenInUse, .authorizedAlways].contains(manager.authorizationStatus) else { return }
        if let latest = manager.location, Self.isRecent(latest) { location = latest }
        start()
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
            if self.isOnScreen, status == .authorizedWhenInUse || status == .authorizedAlways {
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

import CoreLocation

/// Follows the person's position during a walk, also with the phone locked.
///
/// One `CLLocationManager` runs from start to end. iOS keeps an app running in the background for as
/// long as location updates it began on screen don't stop. So to rest the GPS, the updates go on but
/// ask for less: a position within 500 m comes from Wi-Fi and cell towers and costs very little.
/// (It has to be under 1,000 m, or iOS may suspend the app: https://developer.apple.com/forums/thread/726945)
///
/// "While Using the App" permission is enough, because iOS shows its location indicator the whole
/// time. The alternative, region monitoring, needs "Always", allows 20 places, and is too coarse to
/// notice a place 100 m away.
final class WalkTracker: NSObject, CLLocationManagerDelegate {
    private let onPosition: (WalkEngine.Fix) -> Void
    private let onPermissionChange: () -> Void
    private let manager = CLLocationManager()
    /// Tells iOS that this app is still being used while it's in the background.
    private var background: CLBackgroundActivitySession?
    private var waitingForAnswer: [CheckedContinuation<Void, Never>] = []

    init(onPosition: @escaping (WalkEngine.Fix) -> Void, onPermissionChange: @escaping () -> Void) {
        self.onPosition = onPosition
        self.onPermissionChange = onPermissionChange
        super.init()
        manager.delegate = self
        manager.activityType = .fitness
        manager.pausesLocationUpdatesAutomatically = false   // iOS wouldn't resume them by itself
        manager.showsBackgroundLocationIndicator = true
    }

    var isAllowed: Bool { [.authorizedWhenInUse, .authorizedAlways].contains(manager.authorizationStatus) }
    /// Precise Location is off for this app, so positions are a few kilometers wide.
    var isApproximate: Bool { isAllowed && manager.accuracyAuthorization == .reducedAccuracy }

    /// Asks the first time, then reports what the person chose.
    func requestPermission() async -> Bool {
        if manager.authorizationStatus == .notDetermined {
            await withCheckedContinuation {
                waitingForAnswer.append($0)
                manager.requestWhenInUseAuthorization()
            }
        }
        return isAllowed
    }

    /// iOS takes its question away when someone leaves the app without an answer. This asks it again.
    func askAgain() {
        if !waitingForAnswer.isEmpty { manager.requestWhenInUseAuthorization() }
    }

    var isRunning: Bool { background != nil }

    /// Starts, or starts afresh. iOS allows it while the app is on screen, and at launch for a walk that
    /// was going on when the app was closed.
    func start() {
        manager.stopUpdatingLocation()   // or iOS does nothing if it thinks they're still running
        manager.allowsBackgroundLocationUpdates = true
        manager.desiredAccuracy = accuracy
        background?.invalidate()
        background = CLBackgroundActivitySession()
        manager.startUpdatingLocation()
    }

    func stop() {
        manager.stopUpdatingLocation()
        manager.allowsBackgroundLocationUpdates = false
        background?.invalidate()
        background = nil
    }

    /// Whether the GPS is off and only rough positions come in.
    var isResting = false {
        didSet { if isResting != oldValue { manager.desiredAccuracy = accuracy } }
    }

    private var accuracy: CLLocationAccuracy { isResting ? 500 : kCLLocationAccuracyNearestTenMeters }

    // MARK: - CLLocationManagerDelegate, called on the main thread, where the manager was made

    func locationManager(_ manager: CLLocationManager, didUpdateLocations locations: [CLLocation]) {
        for location in locations { onPosition(WalkEngine.Fix(location)) }
    }

    func locationManagerDidChangeAuthorization(_ manager: CLLocationManager) {
        if manager.authorizationStatus != .notDetermined {
            waitingForAnswer.forEach { $0.resume() }
            waitingForAnswer = []
        }
        onPermissionChange()
    }

    /// Nothing to do: iOS keeps trying, and a lost permission arrives above.
    func locationManager(_ manager: CLLocationManager, didFailWithError error: any Error) {}
}

nonisolated extension WalkEngine.Fix {
    init(_ location: CLLocation) {
        self.init(point: GeoPoint(location.coordinate), accuracy: location.horizontalAccuracy,
                  speed: location.speed >= 0 ? location.speed : nil, date: location.timestamp)
    }
}

import UIKit

/// Lets the app finish something after it leaves the screen. iOS allows about 30 seconds.
final class BackgroundTime {
    private let name: String
    private var task = UIBackgroundTaskIdentifier.invalid

    init(_ name: String) { self.name = name }

    func begin() {
        guard task == .invalid else { return }
        task = UIApplication.shared.beginBackgroundTask(withName: name) { [weak self] in self?.end() }
    }

    func end() {
        guard task != .invalid else { return }
        UIApplication.shared.endBackgroundTask(task)
        task = .invalid
    }
}

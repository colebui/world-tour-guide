import Network
import OSLog
import UIKit

/// Measures the waits people notice, on their own phone. Our server gets how long each one took,
/// without the person or the place (functions/src/timings.ts, docs/tracing.md). They also show up in
/// Instruments, under Points of Interest.
enum Perf {
    enum Action: CaseIterable {
        case launchToPins, tapToFirstWords, tapToPhotos, tapToGuide, listenToSound

        /// What the server calls it.
        var name: StaticString {
            switch self {
            case .launchToPins: "launch_to_pins"
            case .tapToFirstWords: "tap_to_first_words"
            case .tapToPhotos: "tap_to_photos"
            case .tapToGuide: "tap_to_guide"
            case .listenToSound: "listen_to_sound"
            }
        }
    }

    struct Timing: Equatable {
        let action: Action
        let milliseconds: Int
        /// Whether what it waited for was on the phone already.
        let onPhone: Bool?
        /// "wifi" or "cellular".
        let network: String?
    }

    private struct Wait {
        let placeID: String?
        let since: ContinuousClock.Instant
        let onPhone: Bool?
        let interval: OSSignpostIntervalState
    }

    /// Measured but not sent yet.
    private(set) static var timings: [Timing] = []
    private static var waits: [Action: Wait] = [:]
    private static var isSending = false
    private static let network = NWPathMonitor()
    private static let signposter = OSSignposter(subsystem: "com.cole.WorldGuide", category: .pointsOfInterest)

    /// Call once, as early as possible. Counts from when iOS started the app, before any of our code.
    static func appLaunched() {
        network.start(queue: .global(qos: .utility))
        _ = NotificationCenter.default.addObserver(forName: UIApplication.didEnterBackgroundNotification, object: nil, queue: .main) { _ in
            MainActor.assumeIsolated { appLeft() }
        }
        // iOS may start an app ahead of time, when nobody is waiting for it.
        guard ProcessInfo.processInfo.environment["ActivePrewarm"] != "1" else { return }
        start(.launchToPins, since: ContinuousClock.now - .seconds(max(0, secondsSinceProcessStart)))
    }

    /// Someone did something and now waits. A second start forgets the first: they moved on.
    static func start(_ action: Action, for placeID: String? = nil, onPhone: Bool? = nil, since: ContinuousClock.Instant = .now) {
        if let old = waits[action] { signposter.endInterval(action.name, old.interval) }
        waits[action] = Wait(placeID: placeID, since: since, onPhone: onPhone, interval: signposter.beginInterval(action.name))
    }

    /// What they waited for is there. Does nothing unless they were waiting for it. Call it when a
    /// view appears: the time is taken once that has been drawn.
    static func finish(_ action: Action, for placeID: String? = nil) {
        guard let wait = waits[action], wait.placeID == placeID else { return }
        waits[action] = nil
        DispatchQueue.main.async {
            signposter.endInterval(action.name, wait.interval)
            let time = (ContinuousClock.now - wait.since) / .milliseconds(1)
            timings.append(Timing(action: action, milliseconds: Int(time.rounded()), onPhone: wait.onPhone, network: networkName))
            if timings.count >= 25 { Task { await send() } }
        }
    }

    /// The app went to the background. Waits that are cut off this way say nothing about speed.
    private static func appLeft() {
        waits = [:]
        guard !timings.isEmpty, !DemoMode.isOn else { return }
        let task = UIApplication.shared.beginBackgroundTask(withName: "Send timings")
        Task {
            await send()
            UIApplication.shared.endBackgroundTask(task)
        }
    }

    private static func send() async {
        guard !DemoMode.isOn, !isSending, !timings.isEmpty else { return }
        isSending = true
        defer { isSending = false }
        let batch = Array(timings.prefix(50))
        timings.removeFirst(batch.count)
        do {
            var request = try await Backend.request("timings", body: report(batch))
            request.timeoutInterval = 15   // iOS gives an app in the background about 30 seconds
            let (_, response) = try await URLSession.shared.data(for: request)
            guard (response as? HTTPURLResponse)?.statusCode == 200 else { throw URLError(.badServerResponse) }
        } catch {
            Logger.network.error("timings not sent: \(error.localizedDescription, privacy: .public)")
            timings = Array((batch + timings).suffix(50))   // with the next ones
        }
    }

    static func report(_ timings: [Timing]) -> [String: Any] {
        let version = Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String ?? "0"
        return ["app_version": version, "timings": timings.map { timing -> [String: Any] in
            var entry: [String: Any] = ["action": timing.action.name.description, "ms": timing.milliseconds]
            if let onPhone = timing.onPhone { entry["cache"] = onPhone ? "hit" : "miss" }
            if let network = timing.network { entry["network"] = network }
            return entry
        }]
    }

    private static var networkName: String? {
        let path = network.currentPath
        return path.usesInterfaceType(.wifi) ? "wifi" : path.usesInterfaceType(.cellular) ? "cellular" : nil
    }

    private static var secondsSinceProcessStart: Double {
        var process = kinfo_proc()
        var size = MemoryLayout<kinfo_proc>.stride
        var query = [CTL_KERN, KERN_PROC, KERN_PROC_PID, getpid()]
        guard sysctl(&query, UInt32(query.count), &process, &size, nil, 0) == 0 else { return 0 }
        let start = process.kp_proc.p_starttime
        return Date.now.timeIntervalSince1970 - Double(start.tv_sec) - Double(start.tv_usec) / 1_000_000
    }
}

/// App-wide loggers. Errors only, and never a place name, an address or a location.
nonisolated extension Logger {
    static let app = Logger(subsystem: "com.cole.WorldGuide", category: "app")
    static let network = Logger(subsystem: "com.cole.WorldGuide", category: "network")
}

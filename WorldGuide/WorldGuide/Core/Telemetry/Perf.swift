import Network
import OSLog
import UIKit

/// Measures the waits people notice, on their own phone. Our server gets how long each one took,
/// without the person or the place (functions/src/timings.ts, docs/tracing.md). They also show up in
/// Instruments, under Points of Interest.
enum Perf {
    enum Action: CaseIterable {
        case launchToPins, tapToFirstWords, tapToPhotos, tapToGuide, listenToSound

        /// What the server and Instruments call it.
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

    /// One wait, the way the server wants it.
    struct Timing: Encodable, Equatable {
        let action: String
        let ms: Int
        /// "hit" when what someone waited for was on the phone already, "miss" when it wasn't. For opening the app, "hit"
        /// when iOS had started it already.
        let cache: String?
        /// "wifi" or "cellular".
        let network: String?
    }

    /// What the server gets. Nothing in it says who measured these times, or where.
    struct Report: Encodable {
        var app_version = release
        let timings: [Timing]
    }

    /// "2.3"
    static let release = Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String ?? "0"

    private struct Wait {
        let placeID: String?
        let since: ContinuousClock.Instant
        let onPhone: Bool?
        let interval: OSSignpostIntervalState
    }

    /// Measured but not sent yet.
    private(set) static var timings: [Timing] = []
    private static var waits: [Action: Wait] = [:]
    /// What they waited for is there, but the app hasn't drawn it yet.
    private static var undrawn: [(Action, Wait)] = []
    /// Tells when the app has drawn this window, for as long as someone waits.
    private static var updates: (link: UIUpdateLink, window: UIWindowScene)?
    /// Until someone opens the app: when iOS started it, whether that was ahead of time, and whether the map has its
    /// places already.
    static var launch: (start: ContinuousClock.Instant, wasAhead: Bool, hasPins: Bool)?
    private static var isSending = false
    private static let timeToSend = BackgroundTime("Send timings")
    private static let network = NWPathMonitor()
    private static let signposter = OSSignposter(subsystem: "com.cole.WorldGuide", category: .pointsOfInterest)

    /// Call once, as early as possible.
    static func appLaunched() {
        network.start(queue: .global(qos: .utility))
        on(UIApplication.didEnterBackgroundNotification) { appLeft() }
        on(UIScene.willEnterForegroundNotification) { appOpened() }
        // iOS says so only while the app is starting.
        let wasAhead = ProcessInfo.processInfo.environment["ActivePrewarm"] == "1"
        launch = (.now - .seconds(max(0, secondsSinceProcessStart)), wasAhead, hasPins: false)
    }

    /// Whoever opens the app waits from when iOS starts it, before any of our code. But iOS also starts it ahead of time,
    /// or in the background for a walking alert or Siri. After that they only wait from when it comes to the screen.
    /// Nothing tells a start in the background apart, except that it's been a while.
    static func appOpened() {
        guard let launch else { return }   // they've opened it before
        let isNew = !launch.wasAhead && ContinuousClock.now - launch.start < .seconds(10)
        start(.launchToPins, onPhone: isNew ? nil : true, since: isNew ? launch.start : .now)
        if launch.hasPins { finish(.launchToPins) }
    }

    static func on(_ name: Notification.Name, _ action: @escaping @MainActor () -> Void) {
        _ = NotificationCenter.default.addObserver(forName: name, object: nil, queue: .main) { _ in
            MainActor.assumeIsolated { action() }
        }
    }

    /// Someone did something and now waits. A second start forgets the first: they moved on.
    static func start(_ action: Action, for placeID: String? = nil, onPhone: Bool? = nil, since: ContinuousClock.Instant = .now) {
        cancel(action)
        waits[action] = Wait(placeID: placeID, since: since, onPhone: onPhone, interval: signposter.beginInterval(action.name))
        if action != .launchToPins { followDrawing() }   // while the app starts there's no screen yet
    }

    /// What they waited for is there. Does nothing unless they were waiting for it, or haven't even opened
    /// the app yet (see `launch`). Call it when a view appears: the time is taken once the app has drawn
    /// that. iOS then needs a frame or two to put it on the screen.
    static func finish(_ action: Action, for placeID: String? = nil) {
        if action == .launchToPins { launch?.hasPins = true }
        guard let wait = waits[action], wait.placeID == placeID else { return }
        waits[action] = nil
        if action == .listenToSound { end(action, wait) } else { undrawn.append((action, wait)) }   // a sound isn't drawn
        followDrawing()
    }

    private static func end(_ action: Action, _ wait: Wait) {
        signposter.endInterval(action.name, wait.interval)
        let time = (ContinuousClock.now - wait.since) / .milliseconds(1)
        timings.append(Timing(action: action.name.description, ms: Int(time.rounded()),
                              cache: wait.onPhone.map { $0 ? "hit" : "miss" }, network: networkName))
    }

    /// Asks iOS to tell us each time the app has drawn, from the tap until nobody waits anymore. The main queue
    /// can't tell: it may get its turn between building a page and drawing it, and drawing can be half of the work.
    private static func followDrawing() {
        let window = waits.isEmpty && undrawn.isEmpty ? nil : windowInUse
        if updates?.window != window {
            updates?.link.isEnabled = false
            updates = nil
        }
        if updates == nil, let window {
            let link = UIUpdateLink(windowScene: window)
            link.addAction(to: .afterCATransactionCommit) { _, _ in screenWasDrawn() }
            link.isEnabled = true
            updates = (link, window)
        }
        updates?.link.requiresContinuousUpdates = !undrawn.isEmpty   // draws once more, even when nothing else changes
    }

    /// An iPad can have several. A TV that shows the phone's screen has one too, but an empty one.
    private static var windowInUse: UIWindowScene? {
        let windows = UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }
            .filter { $0.session.role == .windowApplication }
        return windows.first { $0.activationState == .foregroundActive }
            ?? windows.first { $0.activationState == .foregroundInactive } ?? windows.first
    }

    private static func screenWasDrawn() {
        guard !undrawn.isEmpty else { return }
        for (action, wait) in undrawn { end(action, wait) }
        undrawn = []
        followDrawing()
    }

    /// Nobody waits for this anymore, or it isn't coming. That says nothing about speed.
    static func cancel(_ action: Action) {
        if action == .launchToPins { launch = nil }
        guard let wait = waits.removeValue(forKey: action) else { return }
        signposter.endInterval(action.name, wait.interval)
        followDrawing()
    }

    /// The same for everything about one place.
    static func cancel(for placeID: String) {
        for action in Action.allCases where waits[action]?.placeID == placeID { cancel(action) }
    }

    /// Someone left the app, so there's nothing left to wait for, and time to send what was measured.
    private static func appLeft() {
        undrawn = []
        for action in waits.keys { cancel(action) }
        followDrawing()
        #if !targetEnvironment(simulator)   // a Mac's times say nothing about people's phones
        guard !timings.isEmpty, !isSending, !DemoMode.isOn else { return }
        isSending = true
        timeToSend.begin()
        Task {
            await send()
            isSending = false
            timeToSend.end()
        }
        #endif
    }

    private static func send() async {
        struct Reply: Decodable {}
        while !timings.isEmpty {
            let batch = Array(timings.prefix(50))   // the most our server takes at once
            timings.removeFirst(batch.count)
            do {
                let _: Reply = try await Backend.post("timings", Report(timings: batch), timeout: 15)
            } catch {
                Logger.network.error("timings not sent: \(error.localizedDescription, privacy: .public)")
                // Only without a connection is it certain that they didn't arrive. Twice is worse than never.
                if GuideFailure(error) == .offline { timings = batch + timings }
                return
            }
        }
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

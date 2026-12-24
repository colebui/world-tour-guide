import OSLog

/// Timing marks for the moments people feel. "Make World Guide 10x faster" owns this folder and
/// decides what gets recorded and where it goes; screens only call `Perf.mark`.
nonisolated enum Perf {
    enum Event: String {
        case launch, firstPins, placeOpened, guideFirstText, guideComplete, audioRequested, audioStarted
    }

    private static let log = OSSignposter(subsystem: "com.cole.WorldGuide", category: "perf")

    static func mark(_ event: Event, placeID: String? = nil) {
        log.emitEvent("moment", "\(event.rawValue, privacy: .public)")
    }
}

/// App-wide loggers. Errors only, and never a place name, an address or a location.
nonisolated extension Logger {
    static let app = Logger(subsystem: "com.cole.WorldGuide", category: "app")
    static let network = Logger(subsystem: "com.cole.WorldGuide", category: "network")
}

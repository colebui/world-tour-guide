import Foundation

/// Everything Walk mode keeps, in one file on the phone. It says where someone has been, so it is
/// never uploaded and is left out of iCloud and computer backups.
nonisolated struct WalkState: Codable, Equatable, Sendable {
    var settings = WalkSettings()
    var memory = WalkMemory()
    /// Mirror of the person's saved places, see `WalkSavedPlace`.
    var saved: [WalkSavedPlace] = []

    /// Set while Walk mode is on, so it can carry on after iOS restarts the app in the background.
    var startedAt: Date?
    var endsAt: Date?
    var pausedUntil: Date?
    /// Set when someone turns Walk mode on during quiet hours: they clearly want it now, so those
    /// quiet hours don't apply. The next ones do.
    var quietSkippedUntil: Date?

    var tally = WalkTally()
    /// `tally.secondsOn` is counted up to here while Walk mode is on.
    var countedUntil: Date?
    var lastReport: Date?

    var searchDay: Date?
    var searchesToday = 0
    /// True once the backend has answered with trending places and events, which is when their
    /// switches appear. Avoids showing a switch that does nothing.
    var trendingAvailable = false

    init() {}

    var isOn: Bool { startedAt != nil }

    mutating func start(at now: Date, calendar: Calendar = .current) {
        startedAt = now
        endsAt = settings.autoOff.end(from: now)
        pausedUntil = nil
        quietSkippedUntil = settings.quietUntil(now, calendar: calendar)
        countedUntil = now
        tally.sessions += 1
    }

    mutating func stop() {
        startedAt = nil
        endsAt = nil
        pausedUntil = nil
        quietSkippedUntil = nil
        countedUntil = nil
    }

    /// The settings as they apply right now.
    func activeSettings(at now: Date) -> WalkSettings {
        guard let quietSkippedUntil, now < quietSkippedUntil else { return settings }
        var copy = settings
        copy.quietHours = false
        return copy
    }

    /// Adds the time since the last count to the totals.
    mutating func countTime(until date: Date) {
        guard let from = countedUntil, date > from else { return }
        tally.secondsOn += date.timeIntervalSince(from)
        countedUntil = date
    }

    /// Lookups made today, counting from local midnight.
    mutating func countSearch(at now: Date, calendar: Calendar = .current) {
        let today = calendar.startOfDay(for: now)
        if searchDay != today { searchDay = today; searchesToday = 0 }
        searchesToday += 1
    }

    func searches(on now: Date, calendar: Calendar = .current) -> Int {
        searchDay == calendar.startOfDay(for: now) ? searchesToday : 0
    }

    // One unreadable value loses that value, not the whole file.
    init(from decoder: Decoder) throws {
        self.init()
        let c = try decoder.container(keyedBy: CodingKeys.self)
        func read<T: Decodable>(_ type: T.Type, _ key: CodingKeys) -> T? { (try? c.decodeIfPresent(type, forKey: key)) ?? nil }
        settings = read(WalkSettings.self, .settings) ?? settings
        memory = read(WalkMemory.self, .memory) ?? memory
        saved = read([WalkSavedPlace].self, .saved) ?? saved
        startedAt = read(Date.self, .startedAt)
        endsAt = read(Date.self, .endsAt)
        pausedUntil = read(Date.self, .pausedUntil)
        quietSkippedUntil = read(Date.self, .quietSkippedUntil)
        tally = read(WalkTally.self, .tally) ?? tally
        countedUntil = read(Date.self, .countedUntil)
        lastReport = read(Date.self, .lastReport)
        searchDay = read(Date.self, .searchDay)
        searchesToday = read(Int.self, .searchesToday) ?? 0
        trendingAvailable = read(Bool.self, .trendingAvailable) ?? false
    }
}

/// Reads and writes `WalkState`.
nonisolated struct WalkStateFile: Sendable {
    var url: URL

    func load() -> WalkState {
        guard let data = try? Data(contentsOf: url) else { return WalkState() }
        return (try? JSONDecoder().decode(WalkState.self, from: data)) ?? WalkState()
    }

    func save(_ state: WalkState) {
        do {
            try FileManager.default.createDirectory(at: url.deletingLastPathComponent(), withIntermediateDirectories: true)
            let data = try JSONEncoder().encode(state)
            #if os(iOS)
            // Readable while the phone is locked in a pocket, but encrypted until the first unlock.
            try data.write(to: url, options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication])
            #else
            try data.write(to: url, options: .atomic)
            #endif
            var file = url
            var values = URLResourceValues()
            values.isExcludedFromBackup = true
            try? file.setResourceValues(values)
        } catch {
            print("walk mode save error: \(error)")
        }
    }

    func erase() { try? FileManager.default.removeItem(at: url) }
}

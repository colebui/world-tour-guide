import Foundation

/// Everything Walk mode keeps, in one file on the phone. It says where someone has been, so it is
/// never uploaded and is left out of iCloud and computer backups.
nonisolated struct WalkState: Codable, Equatable, Sendable {
    var settings = WalkSettings()
    var memory = WalkMemory()
    /// Mirror of the person's saved places, see `WalkSavedPlace`.
    var saved: [WalkSavedPlace] = []

    /// Set while Walk mode is on, so it can carry on when the app was closed and is opened again.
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

    init() {}

    var isOn: Bool { startedAt != nil }

    /// Saved places that can come up.
    var savedCount: Int {
        let muted = Set(memory.muted.map(\.id))
        return saved.count { !$0.isDone && !muted.contains($0.placeID) }
    }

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

    /// The person changed the settings. Quiet hours they skip now stay skipped, but others they set from here on
    /// count tonight already.
    mutating func change(to new: WalkSettings, at now: Date, calendar: Calendar = .current) {
        let old = settings
        settings = new
        guard isOn else { return }
        if new.autoOff != old.autoOff { endsAt = new.autoOff.end(from: max(now, pausedUntil ?? now)) }
        if let skipped = quietSkippedUntil, now < skipped { quietSkippedUntil = new.quietUntil(now, calendar: calendar) }
    }

    /// Pauses until `end`, or carries on when it's nil. The time in between doesn't count toward the
    /// walk's hours. Otherwise a walk could end during a pause, without a sound, and the alerts would
    /// never come back.
    mutating func pause(until end: Date?, at now: Date) {
        func left(_ date: Date?) -> TimeInterval { max(0, date?.timeIntervalSince(now) ?? 0) }
        endsAt?.addTimeInterval(left(end) - left(pausedUntil))
        pausedUntil = end
    }

    /// For signing out and deleting the account: clears everything except the choices.
    mutating func forgetPerson() {
        let choices = settings
        self = WalkState()
        settings = choices
    }

    /// When the current quiet hours end, or nil if alerts may come now.
    func quietUntil(_ now: Date, calendar: Calendar = .current) -> Date? {
        if let quietSkippedUntil, now < quietSkippedUntil { return nil }
        return settings.quietUntil(now, calendar: calendar)
    }

    /// Whether the person asked for silence at that moment, with a pause or quiet hours.
    func isQuiet(at date: Date, calendar: Calendar = .current) -> Bool {
        pausedUntil.map { date < $0 } ?? false || quietUntil(date, calendar: calendar) != nil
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

    /// Takes back a lookup from earlier that day, because it never left the phone.
    mutating func uncountSearch(at date: Date, calendar: Calendar = .current) {
        guard searchDay == calendar.startOfDay(for: date) else { return }
        searchesToday = max(0, searchesToday - 1)
    }

    func searches(on now: Date, calendar: Calendar = .current) -> Int {
        searchDay == calendar.startOfDay(for: now) ? searchesToday : 0
    }

    init(from decoder: Decoder) throws {
        self.init()
        let c = try decoder.container(keyedBy: CodingKeys.self)
        settings = c.read(.settings) ?? settings
        memory = c.read(.memory) ?? memory
        saved = c.read(.saved) ?? saved
        startedAt = c.read(.startedAt)
        endsAt = c.read(.endsAt)
        pausedUntil = c.read(.pausedUntil)
        quietSkippedUntil = c.read(.quietSkippedUntil)
        tally = c.read(.tally) ?? tally
        countedUntil = c.read(.countedUntil)
        lastReport = c.read(.lastReport)
        searchDay = c.read(.searchDay)
        searchesToday = c.read(.searchesToday) ?? 0
    }
}

/// Reads and writes `WalkState`. Without a URL nothing is kept, for demo mode.
nonisolated struct WalkStateFile: Sendable {
    var url: URL?

    func load() -> WalkState {
        guard let url, let data = try? Data(contentsOf: url) else { return WalkState() }
        return (try? JSONDecoder().decode(WalkState.self, from: data)) ?? WalkState()
    }

    func save(_ state: WalkState) throws {
        guard var url else { return }
        try FileManager.default.createDirectory(at: url.deletingLastPathComponent(), withIntermediateDirectories: true)
        let data = try JSONEncoder().encode(state)
        #if os(iOS)
        // Readable while the phone is locked in a pocket, but encrypted until the first unlock.
        try data.write(to: url, options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication])
        #else
        try data.write(to: url, options: .atomic)
        #endif
        var values = URLResourceValues()
        values.isExcludedFromBackup = true
        try url.setResourceValues(values)
    }
}

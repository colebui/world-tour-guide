import Foundation

/// The choices on the Walk mode screen. Raw values are part of the backend contract (walk.ts), which
/// counts how many phones use each one.
nonisolated struct WalkSettings: Codable, Equatable, Sendable {
    var favorites = true
    var popular = true
    var hot = true
    var events = true
    /// `Interest` raw values that count as a popular place.
    var interests: [String] = Self.defaultInterests
    var distance: Distance = .medium
    var frequency: Frequency = .balanced
    var onlyWalking = true
    var quietHours = true
    /// Minutes after midnight, local time.
    var quietStart = 22 * 60
    var quietEnd = 8 * 60
    var autoOff: AutoOff = .h4

    static let defaultInterests = ["sightseeing", "museums", "outdoors"]

    init() {}

    func includes(_ kind: WalkKind) -> Bool {
        switch kind {
        case .favorite: return favorites
        case .popular: return popular && !interests.isEmpty
        case .hot: return hot
        case .event: return events
        }
    }

    /// How close a place has to be.
    enum Distance: String, Codable, CaseIterable, Identifiable, Sendable {
        case near, medium, far

        var id: String { rawValue }
        var meters: Double {
            switch self {
            case .near: return 100
            case .medium: return 200
            case .far: return 400
            }
        }
        var label: String {
            switch self {
            case .near: return "Right by me"
            case .medium: return "A short walk"
            case .far: return "Worth a detour"
            }
        }
    }

    /// How many alerts, which also sets how good a popular place has to be.
    enum Frequency: String, Codable, CaseIterable, Identifiable, Sendable {
        case few, balanced, many

        var id: String { rawValue }
        /// Shortest time between alerts. Favorites only wait `favoriteGap`.
        var gap: TimeInterval {
            switch self {
            case .few: return 30 * 60
            case .balanced: return 10 * 60
            case .many: return 3 * 60
            }
        }
        /// Most alerts in a day, not counting favorites.
        var perDay: Int {
            switch self {
            case .few: return 5
            case .balanced: return 12
            case .many: return 30
            }
        }
        /// The lowest `WalkCandidate.worth` a popular place can have.
        var bar: Double {
            switch self {
            case .few: return 0.70
            case .balanced: return 0.58
            case .many: return 0.45
            }
        }
        var label: String {
            switch self {
            case .few: return "Fewer"
            case .balanced: return "Balanced"
            case .many: return "More"
            }
        }
        var explanation: String {
            switch self {
            case .few: return "Only standout places, at most one every 30 minutes and 5 a day."
            case .balanced: return "Well-known places, at most one every 10 minutes and 12 a day."
            case .many: return "Anything good nearby, at most one every 3 minutes and 30 a day."
            }
        }
    }

    /// When a walk ends by itself.
    enum AutoOff: String, Codable, CaseIterable, Identifiable, Sendable {
        case h1, h2, h4, h8, never

        var id: String { rawValue }
        var hours: Int? {
            switch self {
            case .h1: return 1
            case .h2: return 2
            case .h4: return 4
            case .h8: return 8
            case .never: return nil
            }
        }
        /// Reads on from "Turn off after". Short, or the largest text would cut out the number.
        var label: String {
            switch self {
            case .never: return "Never"
            case .h1: return "1 hour"
            default: return "\(hours ?? 0) hours"
            }
        }
        func end(from start: Date) -> Date? { hours.map { start.addingTimeInterval(Double($0) * 3_600) } }
    }

    /// Even favorites wait this long after another alert, so two never land together.
    static let favoriteGap: TimeInterval = 60

    /// When the current quiet period ends, or nil if it isn't quiet now.
    func quietUntil(_ now: Date, calendar: Calendar) -> Date? {
        guard quietHours, quietStart != quietEnd else { return nil }
        let parts = calendar.dateComponents([.hour, .minute], from: now)
        let minute = (parts.hour ?? 0) * 60 + (parts.minute ?? 0)
        let quiet = quietStart < quietEnd
            ? (minute >= quietStart && minute < quietEnd)
            : (minute >= quietStart || minute < quietEnd)
        guard quiet else { return nil }
        return calendar.nextDate(after: now,
                                 matching: DateComponents(hour: quietEnd / 60, minute: quietEnd % 60, second: 0),
                                 matchingPolicy: .nextTime)
    }

    // Missing or unknown values fall back to the default, so an app update that adds or renames a
    // choice never throws away the others.
    init(from decoder: Decoder) throws {
        self.init()
        let c = try decoder.container(keyedBy: CodingKeys.self)
        favorites = c.read(.favorites) ?? favorites
        popular = c.read(.popular) ?? popular
        hot = c.read(.hot) ?? hot
        events = c.read(.events) ?? events
        interests = c.read(.interests) ?? interests
        distance = c.read(.distance) ?? distance
        frequency = c.read(.frequency) ?? frequency
        onlyWalking = c.read(.onlyWalking) ?? onlyWalking
        quietHours = c.read(.quietHours) ?? quietHours
        quietStart = min(max(c.read(.quietStart) ?? quietStart, 0), 1_439)
        quietEnd = min(max(c.read(.quietEnd) ?? quietEnd, 0), 1_439)
        autoOff = c.read(.autoOff) ?? autoOff
    }
}

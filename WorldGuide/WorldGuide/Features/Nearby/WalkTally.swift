import Foundation

/// Counts for the admin console: how many alerts were sent and opened, never which places or where.
/// Added up on the phone and sent once in a while (see `WalkMode.sendReport` and functions/src/walk.ts).
nonisolated struct WalkTally: Codable, Equatable, Sendable {
    var sessions = 0
    var secondsOn = 0.0
    var sent: [String: Int] = [:]
    var opened: [String: Int] = [:]
    var muted = 0
    var endedByUser = 0
    var endedByTimer = 0

    var isEmpty: Bool { self == WalkTally() }

    mutating func countSent(_ kind: WalkKind) { sent[kind.rawValue, default: 0] += 1 }
    mutating func countOpened(_ kind: WalkKind) { opened[kind.rawValue, default: 0] += 1 }

    /// Takes away what was just delivered, keeping anything counted while the request was running.
    mutating func subtract(_ other: WalkTally) {
        sessions = max(0, sessions - other.sessions)
        secondsOn = max(0, secondsOn - other.secondsOn)
        for (key, value) in other.sent { sent[key] = max(0, (sent[key] ?? 0) - value) }
        for (key, value) in other.opened { opened[key] = max(0, (opened[key] ?? 0) - value) }
        sent = sent.filter { $0.value > 0 }
        opened = opened.filter { $0.value > 0 }
        muted = max(0, muted - other.muted)
        endedByUser = max(0, endedByUser - other.endedByUser)
        endedByTimer = max(0, endedByTimer - other.endedByTimer)
    }
}

/// The body of a `walkReport` call.
nonisolated struct WalkReport: Encodable, Equatable, Sendable {
    struct Ended: Encodable, Equatable, Sendable { var user: Int; var timer: Int }
    struct Choices: Encodable, Equatable, Sendable {
        var distance: String
        var frequency: String
        var quietHours: Bool
        var autoOff: String
        var sources: [String]

        enum CodingKeys: String, CodingKey {
            case distance, frequency, sources
            case quietHours = "quiet_hours"
            case autoOff = "auto_off"
        }
    }

    var sessions: Int
    var minutesOn: Int
    var sent: [String: Int]
    var opened: [String: Int]
    var muted: Int
    var ended: Ended
    var settings: Choices

    enum CodingKeys: String, CodingKey {
        case sessions, sent, opened, muted, ended, settings
        case minutesOn = "minutes_on"
    }

    init(_ tally: WalkTally, settings s: WalkSettings) {
        sessions = tally.sessions
        minutesOn = Int((tally.secondsOn / 60).rounded())
        sent = tally.sent
        opened = tally.opened
        muted = tally.muted
        ended = Ended(user: tally.endedByUser, timer: tally.endedByTimer)
        settings = Choices(distance: s.distance.rawValue, frequency: s.frequency.rawValue,
                           quietHours: s.quietHours, autoOff: s.autoOff.rawValue,
                           sources: WalkKind.allCases.filter(s.includes).map(\.rawValue))
    }
}

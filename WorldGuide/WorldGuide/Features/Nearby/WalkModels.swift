import Foundation

// Plain types behind Walk mode. Nothing in this file knows about views, Core Location or the
// network, so the rules can be tested by replaying a walk (see WorldGuideTests/WalkModeTests.swift).

/// A latitude/longitude pair that can be saved, compared and tested without Core Location.
nonisolated struct GeoPoint: Codable, Hashable, Sendable {
    var lat: Double
    var lng: Double

    /// Great-circle distance in meters.
    func distance(to other: GeoPoint) -> Double {
        let earth = 6_371_000.0
        let dLat = (other.lat - lat) * .pi / 180
        let dLng = (other.lng - lng) * .pi / 180
        let a = sin(dLat / 2) * sin(dLat / 2)
            + cos(lat * .pi / 180) * cos(other.lat * .pi / 180) * sin(dLng / 2) * sin(dLng / 2)
        return earth * 2 * atan2(sqrt(a), sqrt(max(0, 1 - a)))
    }

    /// The same point with fewer decimals: 3 is about 100 m, 2 is about 1 km. Used before a location
    /// leaves the phone, so a server never gets the exact spot.
    func rounded(decimals: Int) -> GeoPoint {
        let f = pow(10.0, Double(decimals))
        return GeoPoint(lat: (lat * f).rounded() / f, lng: (lng * f).rounded() / f)
    }
}

/// Why a place is worth an alert. Raw values are part of the backend contract (walk.ts KINDS).
nonisolated enum WalkKind: String, Codable, CaseIterable, Sendable {
    case favorite, popular, hot, event

    /// Which reason wins when a place has several, and which place goes first when several are close.
    var priority: Double {
        switch self {
        case .favorite: return 3
        case .event: return 2
        case .hot: return 1.5
        case .popular: return 1
        }
    }

    /// How long to stay quiet about a place after alerting about it.
    var cooldown: TimeInterval {
        let day: TimeInterval = 86_400
        switch self {
        case .favorite: return 3 * day
        case .popular, .event: return 30 * day   // a weekly event is remembered per date, see WalkCandidate.memoryKey
        case .hot: return 7 * day
        }
    }
}

/// A place Walk mode may alert about.
nonisolated struct WalkCandidate: Hashable, Sendable {
    /// Google's ID for the place, or for the venue of an event.
    var placeID: String
    var name: String
    var point: GeoPoint
    var types: [String] = []
    var kind: WalkKind

    /// The saved list a favorite is on, e.g. "Paris".
    var listName: String?
    /// Google's name for the kind of place, e.g. "Art museum".
    var typeLabel: String?
    var rating: Double?
    var ratingCount: Int?
    /// The guide's own one-line teaser, when a guide has already been written.
    var blurb: String?
    /// False when the guide says this place isn't worth interrupting someone for.
    var notifyWorthy: Bool?
    /// 0–100, how much there is to tell about the place.
    var richness: Int?
    /// Why now, e.g. "Up a lot this week" or "Karaoke starts at 8 PM".
    var reason: String?
    var eventID: String?
    var startsAt: Date?
    var endsAt: Date?
    /// An event that runs for days or weeks, such as an exhibition.
    var isLongRunning = false

    /// What the cooldown is remembered under. A weekly event counts once per date. An exhibition is the
    /// same one every day.
    var memoryKey: String {
        guard let eventID else { return placeID }
        guard !isLongRunning else { return "event:\(eventID)" }
        let day = startsAt.map { Int($0.timeIntervalSince1970 / 86_400) } ?? 0
        return "event:\(eventID):\(day)"
    }

    /// 0–1, how interesting the place is. Blends a review-weighted rating with how many people have
    /// reviewed it, then with the guide's own richness score when there is one.
    var worth: Double {
        var value = 0.5
        if let rating, let ratingCount, ratingCount > 0 {
            let count = Double(ratingCount)
            // A 4.8 from 6 people shouldn't beat a 4.6 from 20,000.
            let weighted = (rating * count + 4.2 * 50) / (count + 50)
            let quality = min(max((weighted - 4.0) / 0.9, 0), 1)
            let fame = min(log10(count) / 5, 1)
            value = 0.6 * quality + 0.4 * fame
        } else if kind == .popular {
            value = 0.3
        }
        if let richness { value = (value + Double(min(max(richness, 0), 100)) / 100) / 2 }
        return value
    }
}

/// A place from the person's own lists, mirrored on the phone so alerts work before Firestore is up.
nonisolated struct WalkSavedPlace: Codable, Hashable, Sendable {
    var placeID: String
    var name: String
    var point: GeoPoint
    var types: [String]
    var listName: String?
    /// Ticked off in a list. Walk mode doesn't alert about places the person has already been to.
    var isDone: Bool
}

/// One alert that was sent. Kept only on the phone, for "Recent alerts" and the cooldown.
nonisolated struct WalkRecord: Codable, Hashable, Identifiable, Sendable {
    var id: UUID
    var date: Date
    var kind: WalkKind
    var placeID: String
    var name: String
    var point: GeoPoint
    var types: [String]
    var note: String
    var opened: Bool = false
}

nonisolated extension WalkRecord {
    init(_ place: WalkCandidate, note: String, at date: Date) {
        self.init(id: UUID(), date: date, kind: place.kind, placeID: place.placeID, name: place.name, point: place.point,
                  types: place.types, note: note)
    }
}

/// A place the person asked not to hear about again.
nonisolated struct WalkMutedPlace: Codable, Hashable, Identifiable, Sendable {
    var id: String
    var name: String
}

/// What Walk mode remembers between walks. Stays on the phone.
nonisolated struct WalkMemory: Codable, Equatable, Sendable {
    /// Newest last, at most `maxAlerts`.
    var alerts: [WalkRecord] = []
    var muted: [WalkMutedPlace] = []
    /// When each place was last alerted about, by `WalkCandidate.memoryKey`.
    var lastAlert: [String: Date] = [:]
    /// Places whose guide the person opened, so a popular place isn't "discovered" twice.
    var opened: [String: Date] = [:]

    static let maxAlerts = 100
    static let keepFor: TimeInterval = 30 * 86_400

    mutating func remember(_ record: WalkRecord, key: String) {
        alerts.append(record)
        if alerts.count > Self.maxAlerts { alerts.removeFirst(alerts.count - Self.maxAlerts) }
        lastAlert[key] = record.date
    }

    mutating func mute(id: String, name: String) {
        guard !muted.contains(where: { $0.id == id }) else { return }
        muted.append(WalkMutedPlace(id: id, name: name))
    }

    /// Drops what is too old to matter, so a record of someone's walks doesn't pile up.
    mutating func prune(now: Date) {
        let cutoff = now.addingTimeInterval(-Self.keepFor)
        alerts.removeAll { $0.date < cutoff }
        lastAlert = lastAlert.filter { $0.value >= cutoff }
        opened = opened.filter { $0.value >= cutoff }
    }
}

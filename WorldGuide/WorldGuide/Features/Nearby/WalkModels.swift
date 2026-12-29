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
    /// 0–100, how much there is to tell about the place. Without a guide, that goes by how long its article on Wikipedia is.
    var richness: Int?
    /// Why it's trending, e.g. "Up a lot this week".
    var reason: String?
    /// Nil when Google doesn't know, as for most squares and monuments, or wasn't asked, as for sights and most
    /// trending places.
    var hours: Hours?
    /// What's on there. For an event that is the news, for a favorite it's one more line.
    var event: Event?

    /// Whether a place was open when we looked, and when that changes next.
    struct Hours: Hashable, Sendable {
        var isOpen: Bool
        var opensAt: Date?
        /// Nil for a place that never closes.
        var closesAt: Date?

        func isOpen(at now: Date) -> Bool {
            if isOpen { return closesAt.map { now < $0 } ?? true }
            return opensAt.map { now >= $0 } ?? false
        }
    }

    struct Event: Hashable, Sendable {
        /// In a word or two, e.g. "Karaoke".
        var name: String
        /// Only when it says more than the name, e.g. "Monday Jazz Jam".
        var title: String?
        var startsAt: Date
        var endsAt: Date?
        /// Goes on for days or weeks, such as an exhibition.
        var isLongRunning = false

        /// Starting within two hours, or on for at least another half an hour.
        func isSoon(at now: Date) -> Bool {
            if startsAt > now { return startsAt.timeIntervalSince(now) <= 2 * 3_600 }
            return (endsAt ?? startsAt.addingTimeInterval(2 * 3_600)).timeIntervalSince(now) >= 1_800
        }
    }

    /// What the cooldown and a mute are remembered under. An event has its own, so that muting the
    /// karaoke doesn't silence the bar. It goes by name, because the backend's ID changes with the day.
    var memoryKey: String {
        guard kind == .event, let event else { return placeID }
        return Self.eventKey(placeID: placeID, name: event.name)
    }

    static func eventKey(placeID: String, name: String) -> String { "event:\(placeID):\(name.lowercased())" }

    /// How long to stay quiet about it after an alert.
    var cooldown: TimeInterval {
        let day: TimeInterval = 86_400
        switch kind {
        case .favorite: return 3 * day
        case .hot: return 7 * day
        case .popular: return 30 * day
        // Thursday's karaoke is news again next Thursday. A happy hour on every weekday isn't news every day.
        case .event: return event?.isLongRunning == true ? 30 * day : 6 * day
        }
    }

    /// Whether there's something to see now. A closed museum is a wasted detour, but a cathedral is
    /// worth a look from the street at any hour.
    func isWorthGoing(at now: Date, calendar: Calendar) -> Bool {
        if let hours {
            return hours.isOpen(at: now) || (Self.indoorTypes.isDisjoint(with: types) && !Self.outdoorSights.isDisjoint(with: types))
        }
        // Nobody looks up when a trending place or a sight is open, so it goes by what's usual for its kind.
        let usual = kind == .hot || kind == .popular ? Self.usualHours.filter { !$0.types.isDisjoint(with: types) } : []
        let hour = calendar.component(.hour, from: now)
        return usual.isEmpty || usual.contains { ($0.from..<$0.to).contains(hour) || ($0.from..<$0.to).contains(hour + 24) }
    }

    /// Hours of the day, past 24 for the night after. Sights and parks aren't in it, they can always come up.
    private static let usualHours: [(types: Set<String>, from: Int, to: Int)] = [
        (["cafe"], 8, 18),
        (["aquarium", "art_gallery", "art_museum", "history_museum", "museum", "zoo"], 10, 17),
        (["shopping_mall", "store"], 10, 19),
        (["amusement_park"], 10, 20),
        (["restaurant"], 11, 22),
        (["bar"], 16, 26),
        (["night_club"], 22, 28),
    ]

    private static let outdoorSights: Set<String> = [
        "bridge", "buddhist_temple", "castle", "church", "cultural_landmark", "fountain", "hindu_temple", "historical_landmark",
        "historical_place", "monument", "mosque", "plaza", "scenic_spot", "sculpture", "shinto_shrine", "synagogue",
    ]
    private static let indoorTypes: Set<String> = [
        "art_gallery", "art_museum", "bar", "cafe", "history_museum", "museum", "night_club", "restaurant", "store",
    ]

    /// 0–1, how interesting the place is. Blends a review-weighted rating with how many people have reviewed it, then with
    /// how much there is to tell. Sights come without a rating, so for them it's only the latter.
    var worth: Double {
        let telling = richness.map { Double(min(max($0, 0), 100)) / 100 }
        guard let rating, let ratingCount, ratingCount > 0 else { return telling ?? (kind == .popular ? 0.3 : 0.5) }
        let count = Double(ratingCount)
        // A 4.8 from 6 people shouldn't beat a 4.6 from 20,000.
        let weighted = (rating * count + 4.2 * 50) / (count + 50)
        let quality = min(max((weighted - 4.0) / 0.9, 0), 1)
        let fame = min(log10(count) / 5, 1)
        let value = 0.6 * quality + 0.4 * fame
        return telling.map { ($0 + value) / 2 } ?? value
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

/// One alert that was sent. Kept only on the phone, for "Recent alerts".
nonisolated struct WalkRecord: Codable, Hashable, Identifiable, Sendable {
    var id: UUID
    var date: Date
    var kind: WalkKind
    var placeID: String
    var name: String
    var point: GeoPoint
    var types: [String]
    var note: String
    /// What was on, e.g. "Karaoke", for an alert about an event.
    var event: String?
    var opened: Bool = false
}

nonisolated extension WalkRecord {
    init(_ place: WalkCandidate, note: String, at date: Date) {
        self.init(id: UUID(), date: date, kind: place.kind, placeID: place.placeID, name: place.name, point: place.point,
                  types: place.types, note: note, event: place.kind == .event ? place.event?.name : nil)
    }

    /// What "Don't suggest this again" silences: the place, or only what was on there.
    var muted: WalkMutedPlace {
        guard let event else { return WalkMutedPlace(id: placeID, name: name) }
        return WalkMutedPlace(id: WalkCandidate.eventKey(placeID: placeID, name: event), name: "\(event) at \(name)")
    }
}

/// A place, or an event at one, that the person asked not to hear about again.
nonisolated struct WalkMutedPlace: Codable, Hashable, Identifiable, Sendable {
    /// A place's ID, or a `WalkCandidate.eventKey`.
    var id: String
    var name: String
}

/// What Walk mode remembers between walks. Stays on the phone.
nonisolated struct WalkMemory: Codable, Equatable, Sendable {
    /// Newest last, at most `maxAlerts`.
    var alerts: [WalkRecord] = []
    /// Only when an alert came and of which kind, for the gap and the daily limit. Not the same as
    /// `alerts`: clearing that list shouldn't bring more alerts.
    var sent: [Sent] = []
    var muted: [WalkMutedPlace] = []
    /// When each place was last alerted about, by `WalkCandidate.memoryKey`.
    var lastAlert: [String: Date] = [:]
    /// Places whose guide the person opened, so a popular place isn't "discovered" twice.
    var opened: [String: Date] = [:]
    /// When the person saved places they may have been close to, see `WalkSession.justSaved`. During a walk the GPS
    /// takes more time near these. It's kept for when iOS closes the app, and only the last three hours matter.
    var justSaved: [String: Date] = [:]

    struct Sent: Codable, Equatable, Sendable {
        var date: Date
        var kind: WalkKind
    }

    static let maxAlerts = 100
    static let keepFor: TimeInterval = 30 * 86_400
    private static let keepSentFor: TimeInterval = 2 * 86_400
    /// How long "just saved" lasts.
    static let justSavedFor: TimeInterval = 3 * 3_600

    mutating func remember(_ record: WalkRecord, key: String) {
        alerts.append(record)
        if alerts.count > Self.maxAlerts { alerts.removeFirst(alerts.count - Self.maxAlerts) }
        sent.removeAll { $0.date < record.date.addingTimeInterval(-Self.keepSentFor) }
        sent.append(Sent(date: record.date, kind: record.kind))
        lastAlert[key] = record.date
    }

    /// False if it was muted already.
    @discardableResult mutating func mute(_ place: WalkMutedPlace) -> Bool {
        guard !muted.contains(where: { $0.id == place.id }) else { return false }
        muted.append(place)
        return true
    }

    /// Someone saved these. So they aren't muted anymore, and having spent a while next to one isn't the same
    /// as an alert about it.
    mutating func wantToHear(about placeIDs: Set<String>) {
        muted.removeAll { placeIDs.contains($0.id) }
        for id in placeIDs where !alerts.contains(where: { $0.placeID == id }) { lastAlert[id] = nil }
    }

    /// An event is quiet when it's muted itself, or its venue is.
    func isMuted(_ place: WalkCandidate) -> Bool {
        muted.contains { $0.id == place.placeID || $0.id == place.memoryKey }
    }

    /// Drops what is too old to matter, so a record of someone's walks doesn't pile up.
    mutating func prune(now: Date) {
        let cutoff = now.addingTimeInterval(-Self.keepFor)
        alerts.removeAll { $0.date < cutoff }
        sent.removeAll { $0.date < now.addingTimeInterval(-Self.keepSentFor) }
        lastAlert = lastAlert.filter { $0.value >= cutoff }
        opened = opened.filter { $0.value >= cutoff }
        justSaved = justSaved.filter { $0.value >= now.addingTimeInterval(-Self.justSavedFor) }
    }

    init() {}

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        alerts = c.read(.alerts) ?? []
        sent = c.read(.sent) ?? []
        muted = c.read(.muted) ?? []
        lastAlert = c.read(.lastAlert) ?? [:]
        opened = c.read(.opened) ?? [:]
        justSaved = c.read(.justSaved) ?? [:]
    }
}

nonisolated extension KeyedDecodingContainer {
    /// Nil for a value that is missing or can't be read. So a damaged value, or one from another
    /// version of the app, loses that value and not the whole file.
    func read<T: Decodable>(_ key: Key) -> T? { try? decodeIfPresent(T.self, forKey: key) }
}

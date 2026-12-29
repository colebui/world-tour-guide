import Foundation

// The backend's answers, turned into candidates. Pure, so they can be tested with samples.

/// `walkNearby` (functions/src/walk.ts): popular places around a spot. Sights have neither a rating nor hours.
nonisolated struct WalkNearbyReply: Decodable, Sendable {
    struct Found: Decodable, Sendable {
        let place_id: String
        let name: String
        let lat: Double
        let lng: Double
        let types: [String]?
        let type_label: String?
        let rating: Double?
        let rating_count: Int?
        let open_now: Bool?
        let opens_at: String?
        let closes_at: String?
        let blurb: String?
        let notify_worthy: Bool?
        let richness: Int?
    }

    let places: [Found]

    var candidates: [WalkCandidate] {
        places.map { place in
            WalkCandidate(placeID: place.place_id, name: place.name, point: GeoPoint(lat: place.lat, lng: place.lng),
                          types: place.types ?? [], kind: .popular, typeLabel: place.type_label, rating: place.rating,
                          ratingCount: place.rating_count, blurb: place.blurb, notifyWorthy: place.notify_worthy, richness: place.richness,
                          hours: place.open_now.map { .init(isOpen: $0, opensAt: moment(place.opens_at), closesAt: moment(place.closes_at)) })
        }
    }
}

/// One line about a place from a guide that has already been written, from `walkHighlights`.
nonisolated struct WalkTeaser: Decodable, Equatable, Sendable {
    var placeID: String
    var blurb: String?
    var notifyWorthy: Bool?
    var richness: Int?

    enum CodingKeys: String, CodingKey {
        case placeID = "place_id"
        case blurb, richness
        case notifyWorthy = "notify_worthy"
    }
}

nonisolated struct WalkTeaserReply: Decodable, Sendable { let highlights: [WalkTeaser] }

/// `nearbyNow` (functions/src/trending/nearby.ts): what's trending, and events on now or starting soon.
nonisolated struct WalkTrendingReply: Decodable, Sendable {
    struct Hot: Decodable, Sendable {
        let place_id: String
        let name: String
        let lat: Double
        let lng: Double
        let category: String
        let level: String
        let reason: String
    }

    struct Event: Decodable, Sendable {
        let title: String
        let category: String
        let place_id: String
        let place_name: String
        let lat: Double
        let lng: Double
        let starts_at: String?
        let ends_at: String?
        let last_date: String?
    }

    let hot: [Hot]
    let events: [Event]
    let looking: Bool

    /// `kind` turns one of our categories of trending places into Google's type and a name for it.
    func trends(kind: (String) -> (type: String, label: String)?) -> WalkTrends {
        WalkTrends(
            // "Warming up" isn't worth an interruption; the app's own screens still show it.
            hot: hot.filter { $0.level != "warming_up" }.map { place in
                let kind = kind(place.category)
                return WalkCandidate(placeID: place.place_id, name: place.name, point: GeoPoint(lat: place.lat, lng: place.lng),
                                     types: kind.map { [$0.type] } ?? [], kind: .hot, typeLabel: kind?.label, reason: place.reason)
            },
            // Without a time there's no telling whether it's on.
            events: events.compactMap { event in
                moment(event.starts_at).map { starts in
                    WalkCandidate(placeID: event.place_id, name: event.place_name, point: GeoPoint(lat: event.lat, lng: event.lng), kind: .event,
                                  event: .init(name: Self.names[event.category] ?? event.title, title: Self.title(of: event), startsAt: starts,
                                               endsAt: moment(event.ends_at), isLongRunning: event.last_date != nil))
                }
            },
            isLooking: looking)
    }

    /// "Live music" doesn't say who plays, so its title goes along. "Karaoke Night" says no more than "Karaoke".
    private static func title(of event: Event) -> String? {
        guard let name = names[event.category] else { return nil }
        func words(_ text: String) -> Set<Substring> { Set(text.lowercased().split(separator: " ")) }
        let more = words(event.title).subtracting(words(name)).subtracting(["night", "nights", "nightly", "weekly", "pub"])
        return more.isEmpty ? nil : event.title
    }

    /// What kind of night it is, which stays the same while its title may change from week to week.
    /// The backend uses the same words (`EVENT_WORD` in trending/nearby.ts).
    private static let names = [
        "karaoke": "Karaoke", "trivia": "Trivia", "live_music": "Live music", "open_mic": "Open mic", "comedy": "Comedy",
        "dj": "DJ set", "dancing": "Dancing", "happy_hour": "Happy hour",
    ]
}

/// "2026-12-24T20:00:00-06:00", with or without fractions of a second.
private nonisolated func moment(_ text: String?) -> Date? {
    guard let text else { return nil }
    return (try? Date(text, strategy: .iso8601)) ?? (try? Date(text, strategy: Date.ISO8601FormatStyle(includingFractionalSeconds: true)))
}

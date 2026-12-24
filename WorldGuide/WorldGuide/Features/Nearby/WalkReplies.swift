import Foundation

// The backend's answers, turned into candidates. Pure, so they can be tested with samples.

/// `walkNearby` (functions/src/walk.ts): popular places around a spot.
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
        let blurb: String?
        let notify_worthy: Bool?
        let richness: Int?
    }

    let places: [Found]

    var candidates: [WalkCandidate] {
        places.map {
            WalkCandidate(placeID: $0.place_id, name: $0.name, point: GeoPoint(lat: $0.lat, lng: $0.lng),
                          types: $0.types ?? [], kind: .popular, typeLabel: $0.type_label, rating: $0.rating,
                          ratingCount: $0.rating_count, blurb: $0.blurb, notifyWorthy: $0.notify_worthy, richness: $0.richness)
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
        let id: String
        let place_id: String
        let place_name: String
        let lat: Double
        let lng: Double
        let starts_at: String
        let ends_at: String?
        let last_date: String?
        let reason: String
    }

    let hot: [Hot]
    let events: [Event]
    let looking: Bool

    var trends: WalkTrends {
        WalkTrends(
            // "Warming up" isn't worth an interruption; the app's own screens still show it.
            hot: hot.filter { $0.level != "warming_up" }.map {
                WalkCandidate(placeID: $0.place_id, name: $0.name, point: GeoPoint(lat: $0.lat, lng: $0.lng), kind: .hot,
                              typeLabel: $0.category.prefix(1).uppercased() + $0.category.dropFirst(), reason: $0.reason)
            },
            events: events.compactMap { event in
                guard let starts = Self.date(event.starts_at) else { return nil }
                return WalkCandidate(placeID: event.place_id, name: event.place_name, point: GeoPoint(lat: event.lat, lng: event.lng),
                                     kind: .event, reason: event.reason, eventID: event.id, startsAt: starts,
                                     endsAt: event.ends_at.flatMap(Self.date), isLongRunning: event.last_date != nil)
            },
            isLooking: looking)
    }

    private static func date(_ text: String) -> Date? { try? Date(text, strategy: .iso8601) }
}

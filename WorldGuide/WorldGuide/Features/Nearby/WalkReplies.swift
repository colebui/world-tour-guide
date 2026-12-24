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
            WalkCandidate(id: $0.place_id, placeID: $0.place_id, name: $0.name, point: GeoPoint(lat: $0.lat, lng: $0.lng),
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

/// `nearbyNow`: what's trending, and events on now or starting soon.
nonisolated struct WalkTrendingReply: Decodable, Sendable {
    struct Hot: Decodable, Sendable {
        let id: String
        let place_id: String?
        let name: String
        let lat: Double
        let lng: Double
        let category: String?
        let level: String?
        let reason: String?
    }

    struct Event: Decodable, Sendable {
        let id: String
        let title: String?
        let category: String?
        let place_id: String?
        let place_name: String?
        let lat: Double
        let lng: Double
        let starts_at: String
        let ends_at: String?
        let reason: String?
    }

    let hot: [Hot]?
    let events: [Event]?

    var candidates: (hot: [WalkCandidate], events: [WalkCandidate]) {
        // "Warming up" isn't worth an interruption; the app's own screens still show it.
        let hot = (hot ?? []).filter { $0.level != "warming_up" }.map {
            WalkCandidate(id: $0.place_id ?? $0.id, placeID: $0.place_id, name: $0.name,
                          point: GeoPoint(lat: $0.lat, lng: $0.lng), kind: .hot,
                          typeLabel: $0.category.map(Self.readable), reason: $0.reason)
        }
        let events = (events ?? []).compactMap { event -> WalkCandidate? in
            guard let starts = Self.date(event.starts_at), let name = event.place_name ?? event.title else { return nil }
            return WalkCandidate(id: event.id, placeID: event.place_id, name: name,
                                 point: GeoPoint(lat: event.lat, lng: event.lng), kind: .event,
                                 typeLabel: event.category.map(Self.readable), reason: event.reason ?? event.title,
                                 eventID: event.id, startsAt: starts, endsAt: event.ends_at.flatMap(Self.date))
        }
        return (hot, events)
    }

    /// "live_music" → "Live music".
    static func readable(_ category: String) -> String {
        let words = category.replacingOccurrences(of: "_", with: " ")
        return words.prefix(1).uppercased() + words.dropFirst()
    }

    /// ISO 8601 with an offset, with or without fractions of a second.
    static func date(_ text: String) -> Date? {
        (try? Date(text, strategy: .iso8601)) ?? (try? Date(text, strategy: Date.ISO8601FormatStyle(includingFractionalSeconds: true)))
    }
}

import CoreLocation
import Foundation

/// Walk mode's network calls: popular places from Google, and trending places, events and guide
/// teasers from our backend. Every location is rounded before it is sent.
struct WalkFinder {
    enum FinderError: Error { case notAvailable, failed }

    /// Teaser of a guide that has already been written (functions/src/walk.ts).
    struct Highlight: Decodable {
        let placeID: String
        let blurb: String?
        let notifyWorthy: Bool?
        let richness: Int?

        enum CodingKeys: String, CodingKey {
            case placeID = "place_id"
            case blurb, richness
            case notifyWorthy = "notify_worthy"
        }
    }

    private let places = PlacesService()

    /// Well-reviewed places of the chosen interests, best first. One Google call, or two when the
    /// person picked both sights and places to eat, drink or shop, so neither crowds out the other.
    func popular(around point: GeoPoint, interests: [Interest]) async throws -> [WalkCandidate] {
        let center = point.rounded(decimals: 3)
        let groups = [interests.filter(\.isSight), interests.filter { !$0.isSight }].filter { !$0.isEmpty }
        var found: [WalkCandidate] = []
        for group in groups {
            let list = try await places.popular(for: group, latitude: center.lat, longitude: center.lng,
                                                radius: WalkSearchPolicy.radius)
            found += list.map { s in
                WalkCandidate(id: s.place.id, placeID: s.place.id, name: s.place.name,
                              point: GeoPoint(s.place.coordinate), types: s.place.types, kind: .popular,
                              typeLabel: s.kindLabel, rating: s.rating, ratingCount: s.ratingCount)
            }
        }
        return found
    }

    /// Teasers for places that already have a guide. Places without one are simply missing.
    func highlights(for placeIDs: [String]) async throws -> [Highlight] {
        struct Reply: Decodable { let highlights: [Highlight] }
        let body: [String: Any] = ["place_ids": placeIDs, "tz_offset_minutes": BackendAuth.tzOffsetMinutes]
        let data = try await post("walkHighlights", body: JSONSerialization.data(withJSONObject: body))
        return try JSONDecoder().decode(Reply.self, from: data).highlights
    }

    /// Trending places and events on now or starting within two hours.
    func trending(around point: GeoPoint) async throws -> (hot: [WalkCandidate], events: [WalkCandidate]) {
        let center = point.rounded(decimals: 2)
        let body: [String: Any] = ["lat": center.lat, "lng": center.lng, "radius_m": 1_500, "hours_ahead": 2]
        let data = try await post("nearbyNow", body: JSONSerialization.data(withJSONObject: body))
        return try JSONDecoder().decode(WalkTrendingReply.self, from: data).candidates
    }

    /// Sends the anonymous totals for the admin console.
    func report(_ report: WalkReport) async throws {
        _ = try await post("walkReport", body: JSONEncoder().encode(report))
    }

    private func post(_ function: String, body: Data) async throws -> Data {
        guard let url = Self.endpoint(function) else { throw FinderError.notAvailable }
        var request = URLRequest(url: url)
        request.httpMethod = "POST"
        request.timeoutInterval = 20
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        for (key, value) in await BackendAuth.headers() { request.setValue(value, forHTTPHeaderField: key) }
        request.httpBody = body
        let (data, response) = try await URLSession.shared.data(for: request)
        switch (response as? HTTPURLResponse)?.statusCode {
        case 200: return data
        case 404: throw FinderError.notAvailable   // not deployed yet
        default: throw FinderError.failed
        }
    }

    /// The other functions live next to `streamPlaceContent`, so no new URL is needed in Secrets.swift.
    /// Covers both Cloud Functions URL styles, see `ItineraryChatService.endpoint`.
    static func endpoint(_ function: String) -> URL? {
        URL(string: Secrets.backendStreamURL
            .replacingOccurrences(of: "streamPlaceContent", with: function)
            .replacingOccurrences(of: "streamplacecontent", with: function.lowercased()))
    }
}

extension GeoPoint {
    init(_ coordinate: CLLocationCoordinate2D) { self.init(lat: coordinate.latitude, lng: coordinate.longitude) }
    var coordinate: CLLocationCoordinate2D { CLLocationCoordinate2D(latitude: lat, longitude: lng) }
}

extension Interest {
    /// Things to see, as opposed to places to eat, drink or shop.
    var isSight: Bool {
        switch self {
        case .sightseeing, .museums, .outdoors, .activities: return true
        case .food, .drinks, .coffee, .nightlife, .shopping: return false
        }
    }
}

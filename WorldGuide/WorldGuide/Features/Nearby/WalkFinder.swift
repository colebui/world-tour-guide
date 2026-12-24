import CoreLocation
import Foundation

/// Walk mode's calls to our backend (functions/src/walk.ts and the trending route). Locations arrive
/// here already rounded, see `WalkPlaces.refresh`.
struct WalkFinder: WalkSource {
    func popular(around point: GeoPoint, interests: [String]) async throws -> [WalkCandidate] {
        struct Body: Encodable { let lat, lng: Double; let interests: [String]; let tz_offset_minutes: Int }
        return try await post("walkNearby", Body(lat: point.lat, lng: point.lng, interests: interests,
                                                 tz_offset_minutes: BackendAuth.tzOffsetMinutes),
                              as: WalkNearbyReply.self).candidates
    }

    func trending(around point: GeoPoint) async throws -> (hot: [WalkCandidate], events: [WalkCandidate]) {
        struct Body: Encodable { let lat, lng: Double; let radius_m, hours_ahead: Int }
        return try await post("nearbyNow", Body(lat: point.lat, lng: point.lng, radius_m: 1_500, hours_ahead: 2),
                              as: WalkTrendingReply.self).candidates
    }

    func teasers(for placeIDs: [String]) async throws -> [WalkTeaser] {
        struct Body: Encodable { let place_ids: [String]; let tz_offset_minutes: Int }
        return try await post("walkHighlights", Body(place_ids: placeIDs, tz_offset_minutes: BackendAuth.tzOffsetMinutes),
                              as: WalkTeaserReply.self).highlights
    }

    /// Sends the anonymous totals for the admin console.
    func send(_ report: WalkReport) async throws {
        struct Reply: Decodable {}
        _ = try await post("walkReport", report, as: Reply.self)
    }

    private struct CallFailed: Error { let status: Int }

    private func post<Reply: Decodable>(_ route: String, _ body: some Encodable, as reply: Reply.Type) async throws -> Reply {
        guard let url = Self.endpoint(route) else { throw WalkSourceMissing() }
        var request = URLRequest(url: url, timeoutInterval: 20)
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        for (key, value) in await BackendAuth.headers() { request.setValue(value, forHTTPHeaderField: key) }
        request.httpBody = try JSONEncoder().encode(body)
        let (data, response) = try await URLSession.shared.data(for: request)
        let status = (response as? HTTPURLResponse)?.statusCode ?? 0
        if status == 404 { throw WalkSourceMissing() }
        guard status == 200 else { throw CallFailed(status: status) }
        return try JSONDecoder().decode(reply, from: data)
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

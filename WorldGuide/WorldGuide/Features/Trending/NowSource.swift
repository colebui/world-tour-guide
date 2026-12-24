import CoreLocation
import Foundation

/// Where hot places and events come from: our backend, or made-up ones in demo mode and tests.
protocol NowSource {
    /// What's hot around a point, and what's on there in the next seven days.
    func around(_ center: CLLocationCoordinate2D) async throws -> NowReply
    /// The same for one place, looking two weeks ahead.
    func at(_ place: Place) async throws -> NowReply
    /// Looks up what's on at a place while we wait. Takes up to two and a half minutes.
    func findEvents(at placeID: String) async throws -> [LocalEvent]
}

/// The backend's trending routes. The phone never asks Wikipedia, a venue or a search engine itself.
struct NowService: NowSource {
    func around(_ center: CLLocationCoordinate2D) async throws -> NowReply {
        try await Backend.post("nearbyNow", NearbyRequest(around: center))
    }

    func at(_ place: Place) async throws -> NowReply {
        try await Backend.post("nearbyNow", NearbyRequest(at: place))
    }

    func findEvents(at placeID: String) async throws -> [LocalEvent] {
        do {
            return try await lookUp(placeID)
        } catch let error as URLError where [.networkConnectionLost, .timedOut].contains(error.code) {
            // iOS cuts the line soon after the phone locks or another app is opened, and says so when
            // someone comes back. The backend went on meanwhile, so asking again gets what it found.
            return try await lookUp(placeID)
        }
    }

    private func lookUp(_ placeID: String) async throws -> [LocalEvent] {
        struct Reply: Decodable { let events: [Readable<LocalEvent>] }
        let reply: Reply = try await Backend.post("placeEvents", VenueRequest(place_id: placeID), timeout: 185)
        return reply.events.compactMap(\.row)
    }
}

/// The body of a `nearbyNow` request (functions/src/trending/nearby.ts).
struct NearbyRequest: Encodable {
    let lat, lng: Double
    let radius_m, hours_ahead: Int
    let place_ids: [String]?
    let include_untimed = true
    let tz_offset_minutes = BackendAuth.tzOffsetMinutes

    /// How far an area's answer reaches, in meters.
    static let reach = 8_000.0
    /// The most hot places the backend sends for one.
    static let mostHot = 20

    /// This week around a point. It's rounded to about a kilometer: plenty for a whole city, and it
    /// doesn't say where anyone is.
    init(around center: CLLocationCoordinate2D) {
        lat = (center.latitude * 100).rounded() / 100
        lng = (center.longitude * 100).rounded() / 100
        radius_m = Int(Self.reach)
        hours_ahead = 7 * 24
        place_ids = nil
    }

    /// The next two weeks at one place.
    init(at place: Place) {
        lat = place.latitude
        lng = place.longitude
        radius_m = 500
        hours_ahead = 14 * 24
        place_ids = [place.id]
    }
}

/// The body of a `placeEvents` request (functions/src/trending/placeEvents.ts).
struct VenueRequest: Encodable {
    let place_id: String
    let tz_offset_minutes = BackendAuth.tzOffsetMinutes
}

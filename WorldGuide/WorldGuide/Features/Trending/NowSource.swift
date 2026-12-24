import CoreLocation
import Foundation

/// Where hot places and events come from: our backend, or made-up ones in demo mode and tests.
protocol NowSource {
    /// What's hot around a point, and what's on there in the next seven days.
    func around(_ center: CLLocationCoordinate2D) async throws -> NowReply
    /// The same for one place, looking two weeks ahead.
    func at(_ place: Place) async throws -> NowReply
    /// Looks up what's on at a place while we wait. Takes up to a minute and a half.
    func findEvents(at placeID: String) async throws -> [LocalEvent]
}

/// The backend's trending routes. The phone never asks Wikipedia, a venue or a search engine itself.
struct NowService: NowSource {
    func around(_ center: CLLocationCoordinate2D) async throws -> NowReply {
        // Rounded to about a kilometer: plenty for a whole city, and it doesn't say where anyone is.
        let rounded = CLLocationCoordinate2D(latitude: (center.latitude * 100).rounded() / 100,
                                             longitude: (center.longitude * 100).rounded() / 100)
        return try await Backend.post("nearbyNow", Nearby(center: rounded, radius: 8_000, days: 7))
    }

    func at(_ place: Place) async throws -> NowReply {
        try await Backend.post("nearbyNow", Nearby(center: place.coordinate, radius: 500, days: 14, placeIDs: [place.id]))
    }

    func findEvents(at placeID: String) async throws -> [LocalEvent] {
        struct Reply: Decodable { let events: [Readable<LocalEvent>] }
        let reply: Reply = try await Backend.post("placeEvents", Venue(place_id: placeID), timeout: 125)
        return reply.events.compactMap(\.row)
    }

    private struct Venue: Encodable {
        let place_id: String
        var tz_offset_minutes = BackendAuth.tzOffsetMinutes
    }

    private struct Nearby: Encodable {
        let lat, lng: Double
        let radius_m, hours_ahead: Int
        let place_ids: [String]?
        let include_untimed = true
        let tz_offset_minutes: Int

        init(center: CLLocationCoordinate2D, radius: Int, days: Int, placeIDs: [String]? = nil) {
            lat = center.latitude
            lng = center.longitude
            radius_m = radius
            hours_ahead = days * 24
            place_ids = placeIDs
            tz_offset_minutes = BackendAuth.tzOffsetMinutes
        }
    }
}

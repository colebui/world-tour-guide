import CoreLocation
import Foundation
import OSLog

/// Walk mode's calls to our backend: functions/src/walk.ts and functions/src/trending/nearby.ts.
/// Locations arrive here already rounded, see `WalkPlaces.refresh`.
struct WalkFinder: WalkSource {
    func popular(around point: GeoPoint, interests: [String]) async throws -> [WalkCandidate] {
        struct Body: Encodable { let lat, lng: Double; let interests: [String] }
        let reply: WalkNearbyReply = try await post("walkNearby", Body(lat: point.lat, lng: point.lng, interests: interests))
        return reply.candidates
    }

    func trending(around point: GeoPoint) async throws -> WalkTrends {
        struct Body: Encodable { let lat, lng: Double; let radius_m, hours_ahead, tz_offset_minutes: Int }
        let reply: WalkTrendingReply = try await post("nearbyNow", Body(lat: point.lat, lng: point.lng, radius_m: 1_500, hours_ahead: 2,
                                                                        tz_offset_minutes: BackendAuth.tzOffsetMinutes))
        return reply.trends { category in
            Interest(rawValue: category).map { ($0.typicalType, PlaceCategory(types: [$0.typicalType]).label) }
        }
    }

    func teasers(for placeIDs: [String]) async throws -> [WalkTeaser] {
        struct Body: Encodable { let place_ids: [String]; let tz_offset_minutes: Int }
        let reply: WalkTeaserReply = try await post("walkHighlights", Body(place_ids: placeIDs, tz_offset_minutes: BackendAuth.tzOffsetMinutes))
        return reply.highlights
    }

    /// Sends the anonymous totals for the admin console.
    func send(_ report: WalkReport) async throws {
        struct Reply: Decodable {}
        let _: Reply = try await post("walkReport", report)
    }

    /// Logs what goes wrong, because on a walk nobody is looking.
    private func post<Reply: Decodable>(_ route: String, _ body: some Encodable) async throws -> Reply {
        do {
            return try await Backend.post(route, body)
        } catch BackendFailure.notThere {
            throw WalkSourceMissing()
        } catch {
            Logger.network.error("\(route, privacy: .public): \(String(describing: error), privacy: .public)")
            throw error
        }
    }
}

nonisolated extension GeoPoint {
    init(_ coordinate: CLLocationCoordinate2D) { self.init(lat: coordinate.latitude, lng: coordinate.longitude) }
    var coordinate: CLLocationCoordinate2D { CLLocationCoordinate2D(latitude: lat, longitude: lng) }
}

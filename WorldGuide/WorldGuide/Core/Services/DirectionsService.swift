import CoreLocation
import Foundation
import MapKit

/// One way of getting somewhere.
struct TravelOption: Identifiable {
    let mode: TransportMode
    let polyline: MKPolyline
    let minutes: Int
    /// "0.4 mi" for walking and driving, "Bus 42, Metro 6" for transit.
    let detail: String

    var id: TransportMode { mode }

    var time: String {
        Duration.seconds(minutes * 60).formatted(.units(allowed: [.hours, .minutes], width: .abbreviated))
    }
}

/// Where routes come from. The app asks Apple and our backend; demo mode and tests make them up.
protocol DirectionsSource {
    func route(from: CLLocationCoordinate2D, to: CLLocationCoordinate2D, mode: TransportMode) async throws -> TravelOption
}

/// Walking and driving come from Apple and are free. Transit comes from Google through our backend
/// (functions/src/places.ts), because Apple doesn't let other apps draw transit routes.
struct DirectionsService: DirectionsSource {
    enum DirectionsError: Error { case noRoute }

    func route(from: CLLocationCoordinate2D, to: CLLocationCoordinate2D, mode: TransportMode) async throws -> TravelOption {
        mode == .transit ? try await transit(from: from, to: to) : try await apple(from: from, to: to, mode: mode)
    }

    private func apple(from: CLLocationCoordinate2D, to: CLLocationCoordinate2D, mode: TransportMode) async throws -> TravelOption {
        let request = MKDirections.Request()
        request.source = MKMapItem(location: CLLocation(latitude: from.latitude, longitude: from.longitude), address: nil)
        request.destination = MKMapItem(location: CLLocation(latitude: to.latitude, longitude: to.longitude), address: nil)
        request.transportType = mode.appleTransportType
        guard let route = try await MKDirections(request: request).calculate().routes.first else { throw DirectionsError.noRoute }
        return TravelOption(mode: mode, polyline: route.polyline,
                            minutes: max(1, Int((route.expectedTravelTime / 60).rounded())), detail: DistanceText.short(route.distance))
    }

    /// Needs both exact spots: a route that starts 100 meters away is a different one.
    private func transit(from: CLLocationCoordinate2D, to: CLLocationCoordinate2D) async throws -> TravelOption {
        struct Question: Encodable { let from, to: GeoPoint }
        struct Reply: Decodable { let minutes: Int; let polyline: String; let lines: [String] }
        let route: Reply
        do { route = try await Backend.post("transitRoute", Question(from: GeoPoint(from), to: GeoPoint(to)), timeout: 15) }
        catch BackendFailure.refused(404, code: "no_route") { throw DirectionsError.noRoute }
        guard !route.lines.isEmpty else { throw DirectionsError.noRoute }   // Google would walk the whole way, for example at night
        let coordinates = Self.decodePolyline(route.polyline)
        return TravelOption(mode: .transit, polyline: MKPolyline(coordinates: coordinates, count: coordinates.count),
                            minutes: route.minutes, detail: route.lines.joined(separator: ", "))
    }

    /// Google's compressed polyline format: each number is zigzag-encoded in 5-bit chunks.
    nonisolated static func decodePolyline(_ encoded: String) -> [CLLocationCoordinate2D] {
        let bytes = Array(encoded.utf8)
        var coordinates: [CLLocationCoordinate2D] = []
        var index = 0, latitude = 0, longitude = 0

        func next() -> Int? {
            var result = 0, shift = 0
            while index < bytes.count {
                let byte = Int(bytes[index]) - 63
                index += 1
                result |= (byte & 0x1F) << shift
                shift += 5
                if byte < 0x20 { return (result & 1) != 0 ? ~(result >> 1) : result >> 1 }
            }
            return nil
        }

        while let dLatitude = next(), let dLongitude = next() {
            latitude += dLatitude
            longitude += dLongitude
            coordinates.append(.init(latitude: Double(latitude) / 1e5, longitude: Double(longitude) / 1e5))
        }
        return coordinates
    }
}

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

/// Where routes come from. The app asks Apple and Google; demo mode and tests make them up.
protocol DirectionsSource {
    func route(from: CLLocationCoordinate2D, to: CLLocationCoordinate2D, mode: TransportMode) async throws -> TravelOption
}

/// Walking and driving come from Apple and are free. Transit comes from Google's Routes API, because
/// Apple doesn't let other apps draw transit routes.
struct DirectionsService: DirectionsSource {
    enum DirectionsError: Error { case badResponse, noRoute }

    func route(from: CLLocationCoordinate2D, to: CLLocationCoordinate2D, mode: TransportMode) async throws -> TravelOption {
        mode == .transit ? try await transit(from: from, to: to) : try await apple(from: from, to: to, mode: mode)
    }

    private func apple(from: CLLocationCoordinate2D, to: CLLocationCoordinate2D, mode: TransportMode) async throws -> TravelOption {
        let request = MKDirections.Request()
        request.source = MKMapItem(location: CLLocation(latitude: from.latitude, longitude: from.longitude), address: nil)
        request.destination = MKMapItem(location: CLLocation(latitude: to.latitude, longitude: to.longitude), address: nil)
        request.transportType = mode.appleTransportType
        guard let route = try await MKDirections(request: request).calculate().routes.first else { throw DirectionsError.noRoute }
        let distance = Measurement(value: route.distance, unit: UnitLength.meters)
            .formatted(.measurement(width: .abbreviated, usage: .road))
        return TravelOption(mode: mode, polyline: route.polyline,
                            minutes: max(1, Int((route.expectedTravelTime / 60).rounded())), detail: distance)
    }

    private func transit(from: CLLocationCoordinate2D, to: CLLocationCoordinate2D) async throws -> TravelOption {
        var request = URLRequest(url: URL(string: "https://routes.googleapis.com/directions/v2:computeRoutes")!)
        request.httpMethod = "POST"
        request.timeoutInterval = 15
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.setValue(Secrets.googlePlacesKey, forHTTPHeaderField: "X-Goog-Api-Key")
        request.setValue("routes.duration,routes.polyline.encodedPolyline,routes.legs.steps.transitDetails",
                         forHTTPHeaderField: "X-Goog-FieldMask")
        if let bundleID = Bundle.main.bundleIdentifier {
            request.setValue(bundleID, forHTTPHeaderField: "X-Ios-Bundle-Identifier")
        }
        request.httpBody = try JSONSerialization.data(withJSONObject: [
            "origin": ["location": ["latLng": ["latitude": from.latitude, "longitude": from.longitude]]],
            "destination": ["location": ["latLng": ["latitude": to.latitude, "longitude": to.longitude]]],
            "travelMode": "TRANSIT",
        ])

        let (data, response) = try await Backend.notOnADeadLine { try await URLSession.shared.data(for: request) }
        guard (response as? HTTPURLResponse)?.statusCode == 200 else { throw DirectionsError.badResponse }
        guard let route = try JSONDecoder().decode(Reply.self, from: data).routes?.first else { throw DirectionsError.noRoute }

        let coordinates = Self.decodePolyline(route.polyline.encodedPolyline)
        let lines = (route.legs ?? []).flatMap { $0.steps ?? [] }
            .compactMap { $0.transitDetails?.transitLine.nameShort ?? $0.transitDetails?.transitLine.name }
        let seconds = Double(route.duration?.dropLast() ?? "") ?? 0
        return TravelOption(mode: .transit,
                            polyline: MKPolyline(coordinates: coordinates, count: coordinates.count),
                            minutes: max(1, Int((seconds / 60).rounded())),
                            detail: lines.isEmpty ? "Walk" : lines.joined(separator: ", "))
    }

    // MARK: - Google's reply

    private nonisolated struct Reply: Decodable {
        struct Route: Decodable { let duration: String?; let polyline: Line; let legs: [Leg]? }
        struct Line: Decodable { let encodedPolyline: String }
        struct Leg: Decodable { let steps: [Step]? }
        struct Step: Decodable { let transitDetails: Transit? }
        struct Transit: Decodable { let transitLine: TransitLine }
        struct TransitLine: Decodable { let name: String?; let nameShort: String? }
        let routes: [Route]?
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

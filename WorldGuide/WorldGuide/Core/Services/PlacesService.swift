import CoreLocation
import Foundation

/// Where places come from. The app uses Google; demo mode and tests use made-up places.
protocol PlacesSource {
    /// Pins for the map: up to 20 places of the given types.
    func nearby(types: [String], around center: CLLocationCoordinate2D, radius: Double) async throws -> [Place]
    /// The best-known places for one interest, best first, with ratings.
    func popular(for interest: Interest, around center: CLLocationCoordinate2D) async throws -> [Place]
    /// Cities or places matching what someone typed, the ones near `center` first.
    func search(_ query: String, near center: CLLocationCoordinate2D?) async throws -> [Place]
}

/// Google Places API (New).
nonisolated struct PlacesService: PlacesSource {
    enum PlacesError: Error { case badResponse, rejected }

    /// Google never returns more places than this at a time.
    static let mostPins = 20

    /// What the map shows when no filter is on: places worth a guide, rather than every shop.
    static let sightTypes = [
        "tourist_attraction", "museum", "art_gallery", "historical_landmark", "monument",
        "cultural_landmark", "historical_place", "park", "national_park", "zoo", "aquarium",
        "amusement_park", "church", "mosque", "synagogue", "hindu_temple",
    ]

    func nearby(types: [String], around center: CLLocationCoordinate2D, radius: Double) async throws -> [Place] {
        try await call("searchNearby",
                       fields: ["id", "displayName", "location", "types"],
                       body: ["maxResultCount": Self.mostPins, "includedTypes": types,
                              "locationRestriction": Self.circle(center, radius: radius)])
    }

    /// Asking for ratings bills this at Google's Enterprise rate, so callers keep the results.
    func popular(for interest: Interest, around center: CLLocationCoordinate2D) async throws -> [Place] {
        func load(_ types: [String]) async throws -> [Place] {
            try await call("searchNearby",
                           fields: ["id", "displayName", "location", "types", "rating", "userRatingCount",
                                    "primaryTypeDisplayName"],
                           body: ["maxResultCount": Self.mostPins, "includedTypes": types, "rankPreference": "POPULARITY",
                                  "locationRestriction": Self.circle(center, radius: 4_000)])
        }
        let found: [Place]
        do {
            found = try await load(interest.placeTypes)
        } catch PlacesError.rejected {
            // Google renames types now and then. The long-standing ones keep the row filled.
            found = try await load(interest.fallbackTypes)
        }
        return Array(found.sorted { $0.score > $1.score }.prefix(12))
    }

    func search(_ query: String, near center: CLLocationCoordinate2D?) async throws -> [Place] {
        var body: [String: Any] = ["textQuery": query]
        if let center { body["locationBias"] = Self.circle(center, radius: 20_000) }
        return try await call("searchText", fields: ["id", "displayName", "location", "types", "formattedAddress"], body: body)
    }

    // MARK: - Request

    private func call(_ method: String, fields: [String], body: [String: Any]) async throws -> [Place] {
        var request = URLRequest(url: URL(string: "https://places.googleapis.com/v1/places:\(method)")!)
        request.httpMethod = "POST"
        request.timeoutInterval = 15
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.setValue(await Secrets.googlePlacesKey, forHTTPHeaderField: "X-Goog-Api-Key")
        request.setValue(fields.map { "places.\($0)" }.joined(separator: ","), forHTTPHeaderField: "X-Goog-FieldMask")
        if let bundleID = Bundle.main.bundleIdentifier {
            request.setValue(bundleID, forHTTPHeaderField: "X-Ios-Bundle-Identifier")
        }
        request.httpBody = try JSONSerialization.data(withJSONObject: body)

        let (data, response) = try await Backend.notOnADeadLine { try await URLSession.shared.data(for: request) }
        guard let http = response as? HTTPURLResponse else { throw PlacesError.badResponse }
        if http.statusCode == 400 { throw PlacesError.rejected }
        guard http.statusCode == 200 else { throw PlacesError.badResponse }
        return try JSONDecoder().decode(Reply.self, from: data).places?.compactMap(\.place) ?? []
    }

    /// The center is rounded to about 100 meters: plenty for a search this wide, and it means we
    /// never send anyone the exact spot a person is standing on.
    private static func circle(_ center: CLLocationCoordinate2D, radius: Double) -> [String: Any] {
        ["circle": ["center": ["latitude": (center.latitude * 1_000).rounded() / 1_000,
                               "longitude": (center.longitude * 1_000).rounded() / 1_000],
                    "radius": min(max(radius, 200), 50_000)]]
    }

    // MARK: - Reply

    private struct Reply: Decodable { let places: [Item]? }

    private struct Item: Decodable {
        struct Label: Decodable { let text: String }
        struct Point: Decodable { let latitude: Double; let longitude: Double }

        let id: String
        let displayName: Label?
        let location: Point?
        let types: [String]?
        let formattedAddress: String?
        let rating: Double?
        let userRatingCount: Int?
        let primaryTypeDisplayName: Label?

        var place: Place? {
            guard let displayName, let location else { return nil }
            return Place(id: id, name: displayName.text,
                         coordinate: .init(latitude: location.latitude, longitude: location.longitude),
                         types: types ?? [], address: formattedAddress, kind: primaryTypeDisplayName?.text,
                         rating: rating, ratingCount: userRatingCount)
        }
    }
}

import Foundation
import CoreLocation

/// Fetches nearby POIs from the Google Places API (Nearby Search, v1).
/// Uses the bundle-restricted key in Secrets — this is the one Google call we make
/// directly from the app; everything else goes through our backend.
struct PlacesService {
    enum PlacesError: Error { case badResponse, rejected }

    /// Tour-worthy place types, so the map favors landmarks/museums/parks over cafés & shops.
    /// (Validated against Places API — all accepted.)
    private static let tourTypes = [
        "tourist_attraction", "museum", "art_gallery", "historical_landmark", "monument",
        "cultural_landmark", "historical_place", "park", "national_park", "zoo", "aquarium",
        "amusement_park", "church", "mosque", "synagogue", "hindu_temple"
    ]

    func nearby(latitude: Double, longitude: Double, radius: Double = 500) async throws -> [Place] {
        let url = URL(string: "https://places.googleapis.com/v1/places:searchNearby")!
        var request = URLRequest(url: url)
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.setValue(Secrets.googlePlacesKey, forHTTPHeaderField: "X-Goog-Api-Key")
        request.setValue(
            "places.id,places.displayName,places.location,places.types",
            forHTTPHeaderField: "X-Goog-FieldMask"
        )
        // Lets you restrict the API key to this app's iOS bundle ID in Google Cloud.
        if let bundleID = Bundle.main.bundleIdentifier {
            request.setValue(bundleID, forHTTPHeaderField: "X-Ios-Bundle-Identifier")
        }

        let body: [String: Any] = [
            "maxResultCount": 20,
            "includedTypes": Self.tourTypes,
            "locationRestriction": [
                "circle": [
                    "center": ["latitude": latitude, "longitude": longitude],
                    "radius": radius
                ]
            ]
        ]
        request.httpBody = try JSONSerialization.data(withJSONObject: body)

        let (data, response) = try await URLSession.shared.data(for: request)
        guard let http = response as? HTTPURLResponse, http.statusCode == 200 else {
            throw PlacesError.badResponse
        }

        let decoded = try JSONDecoder().decode(NearbyResponse.self, from: data)
        return decoded.places?.compactMap { $0.toPlace() } ?? []
    }

    /// Popular places for one interest around a city center, best first (Explore suggestions).
    /// Asks Google to rank by popularity, then re-ranks by a review-weighted rating. Requesting
    /// `rating`/`userRatingCount` bills this call as Nearby Search Enterprise, so callers cache it.
    func suggestions(for interest: Interest, latitude: Double, longitude: Double,
                     radius: Double = 4_000, limit: Int = 10) async throws -> [Suggestion] {
        do {
            return try await rankedNearby(types: interest.placeTypes, latitude: latitude,
                                          longitude: longitude, radius: radius, limit: limit)
        } catch PlacesError.rejected where interest.placeTypes != interest.fallbackTypes {
            // Google rejected a place type (they occasionally rename them): retry with the
            // long-standing ones so the row still fills.
            return try await rankedNearby(types: interest.fallbackTypes, latitude: latitude,
                                          longitude: longitude, radius: radius, limit: limit)
        }
    }

    private func rankedNearby(types: [String], latitude: Double, longitude: Double,
                              radius: Double, limit: Int) async throws -> [Suggestion] {
        let url = URL(string: "https://places.googleapis.com/v1/places:searchNearby")!
        var request = URLRequest(url: url)
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.setValue(Secrets.googlePlacesKey, forHTTPHeaderField: "X-Goog-Api-Key")
        request.setValue(
            "places.id,places.displayName,places.location,places.types,places.rating,places.userRatingCount,places.primaryTypeDisplayName",
            forHTTPHeaderField: "X-Goog-FieldMask"
        )
        if let bundleID = Bundle.main.bundleIdentifier {
            request.setValue(bundleID, forHTTPHeaderField: "X-Ios-Bundle-Identifier")
        }
        let body: [String: Any] = [
            "maxResultCount": 20,
            "includedTypes": types,
            "rankPreference": "POPULARITY",
            "locationRestriction": [
                "circle": [
                    "center": ["latitude": latitude, "longitude": longitude],
                    "radius": min(radius, 50_000)
                ]
            ]
        ]
        request.httpBody = try JSONSerialization.data(withJSONObject: body)

        let (data, response) = try await URLSession.shared.data(for: request)
        guard let http = response as? HTTPURLResponse else { throw PlacesError.badResponse }
        if http.statusCode == 400 { throw PlacesError.rejected }
        guard http.statusCode == 200 else { throw PlacesError.badResponse }

        let decoded = try JSONDecoder().decode(NearbyResponse.self, from: data)
        let suggestions = decoded.places?.compactMap { dto -> Suggestion? in
            guard let place = dto.toPlace() else { return nil }
            return Suggestion(place: place, rating: dto.rating, ratingCount: dto.userRatingCount,
                              kindLabel: dto.primaryTypeDisplayName?.text)
        } ?? []
        return Array(suggestions.sorted { $0.score > $1.score }.prefix(limit))
    }

    /// Text search for cities or specific places (e.g. "Rome", "Colosseum").
    func searchText(_ query: String) async throws -> [Place] {
        let url = URL(string: "https://places.googleapis.com/v1/places:searchText")!
        var request = URLRequest(url: url)
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.setValue(Secrets.googlePlacesKey, forHTTPHeaderField: "X-Goog-Api-Key")
        request.setValue(
            "places.id,places.displayName,places.location,places.types,places.formattedAddress",
            forHTTPHeaderField: "X-Goog-FieldMask"
        )
        if let bundleID = Bundle.main.bundleIdentifier {
            request.setValue(bundleID, forHTTPHeaderField: "X-Ios-Bundle-Identifier")
        }
        request.httpBody = try JSONSerialization.data(withJSONObject: ["textQuery": query])

        let (data, response) = try await URLSession.shared.data(for: request)
        guard let http = response as? HTTPURLResponse, http.statusCode == 200 else {
            throw PlacesError.badResponse
        }
        let decoded = try JSONDecoder().decode(NearbyResponse.self, from: data)
        return decoded.places?.compactMap { $0.toPlace() } ?? []
    }

    // MARK: - Google Places DTOs

    private struct NearbyResponse: Decodable {
        let places: [PlaceDTO]?
    }

    private struct PlaceDTO: Decodable {
        let id: String
        let displayName: DisplayName?
        let location: LatLng?
        let types: [String]?
        let formattedAddress: String?
        let rating: Double?
        let userRatingCount: Int?
        let primaryTypeDisplayName: DisplayName?

        struct DisplayName: Decodable { let text: String }
        struct LatLng: Decodable { let latitude: Double; let longitude: Double }

        func toPlace() -> Place? {
            guard let name = displayName?.text, let loc = location else { return nil }
            return Place(
                id: id,
                name: name,
                coordinate: CLLocationCoordinate2D(latitude: loc.latitude, longitude: loc.longitude),
                types: types ?? [],
                address: formattedAddress
            )
        }
    }
}
